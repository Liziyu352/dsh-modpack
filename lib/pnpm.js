/**
 * Installing packages into a profile that is NOT the one this process runs in.
 *
 * `ctx.pluginManager` cannot do this job, and the reason is structural rather
 * than a missing method: the service is constructed with exactly one
 * `profileContext` (`packages/boot/plugin-manager/src/index.ts:325` — the
 * constructor copies `ctx.profileContext` into `this.profile`) and every pnpm
 * run happens with `cwd = this.profile.dir`. There is no `--profile` argument on
 * any of its methods. So "install into a fresh profile" — which is the whole
 * point of an isolated replay (docs/v1-07 §4.2) — has to spawn pnpm itself.
 *
 * This is deliberately the ONLY place in the plugin that runs a child process.
 * It mirrors what `runProfilePnpm` does for the parts that matter to correctness:
 *
 *   - `cwd` is the target profile, so pnpm reads that profile's `package.json`
 *     and `pnpm-workspace.yaml` (hoisted linker — out-of-tree plugins need it);
 *   - the environment is scrubbed of `DSH_*` so the child cannot think it is a
 *     nested DSH operation;
 *   - `--config.registry` is passed explicitly, because `~/.npmrc` here points at
 *     a mirror (and, on this machine, at a local proxy) and a pack that silently
 *     installed from a different registry would be a different pack;
 *   - output is bounded, so a chatty install cannot exhaust the tool result.
 *
 * Deliberate difference from `dsh plugin`: activation of a NEW bundle is applied
 * by us afterwards (`addBundle` in profile-writer), not by pnpm, because pnpm
 * knows nothing about `dsh.profile.bundles`.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

import { ensureDir, readJsonMaybe, toPosix } from './fsx.js'

/** Environment keys that must not leak into a child pnpm run. */
const SCRUBBED = [
  'DSH_PROFILE',
  'DSH_HOME',
  'DSH_TELEMETRY_DISABLED',
  'DSH_INSTALL_ANCHOR',
  'npm_config_prefix',
  'npm_config_registry',
]

/** How much of pnpm's output to keep. */
const OUTPUT_BYTES = 16384

/**
 * The pnpm executable to use.
 *
 * `profileContext.packageManager` wins: a packaged Desktop build ships its own
 * runtime and a PATH `pnpm` may not exist at all. Falling back to `pnpm` on PATH
 * is what `dsh plugin` itself does.
 *
 * @param options.packageManager - `{ command, args, env }` from `ProfileContext`.
 * @returns `{ command, args }` ready for spawn.
 */
export function pnpmInvocation(options) {
  const manager = options?.packageManager
  if (manager !== undefined && manager !== null && typeof manager.command === 'string' && manager.command !== '') {
    return {
      command: manager.command,
      args: Array.isArray(manager.args) ? [...manager.args] : [],
      env: manager.env === undefined || manager.env === null ? {} : { ...manager.env },
    }
  }
  return { command: 'pnpm', args: [], env: {} }
}

/**
 * Run one pnpm command in a profile directory.
 *
 * @param profileDir - absolute profile directory (created if missing).
 * @param args - pnpm arguments, e.g. `['add', 'x@^1.2.0', '--config.registry=...']`.
 * @param options.registry - registry to use, or null for pnpm's default.
 * @param options.packageManager - `profileContext.packageManager`, when present.
 * @param options.signal - abort signal.
 * @param options.timeoutMs - hard limit for the whole run.
 * @param options.onOutput - called with `(text, stream)` as pnpm writes.
 * @returns `{ exitCode, output, timedOut }`.
 */
export function runPnpmIn(profileDir, args, options) {
  const dir = resolve(profileDir)
  ensureDir(dir)
  const invocation = pnpmInvocation(options)
  const env = { ...process.env, ...invocation.env }
  for (const key of SCRUBBED) delete env[key]
  // pnpm reads the registry from the child's config, so pointing it at a mirror
  // here would be invisible in the result. Passed per-command instead.
  env.CI = env.CI ?? '1'
  env.npm_config_update_notifier = 'false'

  const argv = [...invocation.args, ...args]
  if (typeof options?.registry === 'string' && options.registry !== '') {
    argv.push(`--config.registry=${options.registry}`)
  }

  return new Promise((settle) => {
    let child
    try {
      child = spawn(invocation.command, argv, { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      settle({ exitCode: 127, output: `failed to start ${invocation.command}: ${error?.message ?? error}`, timedOut: false })
      return
    }

    let output = ''
    let bytes = 0
    const append = (chunk) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      bytes += text.length
      output = `${output}${text}`
      // Keep the TAIL: pnpm prints the actionable line last.
      if (output.length > OUTPUT_BYTES) output = output.slice(output.length - OUTPUT_BYTES)
      options?.onOutput?.(text, 'stdout')
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)

    let timedOut = false
    const timer = typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
      ? setTimeout(() => {
        timedOut = true
        child.kill('SIGTERM')
        // A pnpm that ignores SIGTERM (it traps it while writing) must still end.
        setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            /* already gone */
          }
        }, 10_000).unref?.()
      }, options.timeoutMs)
      : null
    timer?.unref?.()

    const onAbort = () => {
      try {
        child.kill('SIGTERM')
      } catch {
        /* already gone */
      }
    }
    options?.signal?.addEventListener?.('abort', onAbort, { once: true })

    child.on('error', (error) => {
      if (timer !== null) clearTimeout(timer)
      options?.signal?.removeEventListener?.('abort', onAbort)
      settle({ exitCode: 127, output: `${output}\n${error?.message ?? error}`, timedOut })
    })
    child.on('close', (code) => {
      if (timer !== null) clearTimeout(timer)
      options?.signal?.removeEventListener?.('abort', onAbort)
      settle({ exitCode: typeof code === 'number' ? code : timedOut ? null : 1, output, timedOut, truncated: bytes > OUTPUT_BYTES })
    })
  })
}

/**
 * Add one dependency to a profile directory.
 *
 * `saveExact: false` means pnpm records the range it was given (decision Q2 /
 * docs/v1-07 §6.1) — the pack's range is a statement about compatibility, and a
 * pin would make `dsh plugin update` refuse to move past it.
 *
 * @returns `{ ok, name, version, error? }`.
 */
export async function addDependency(profileDir, spec, options) {
  const before = readJsonMaybe(join(profileDir, 'package.json'))?.dependencies ?? {}
  const run = await runPnpmIn(profileDir, ['add', spec], options)
  if (run.exitCode !== 0) {
    return {
      ok: false,
      error: run.timedOut === true ? 'pnpm timed out' : `pnpm exited ${run.exitCode ?? 'without a status'}`,
      output: run.output,
    }
  }
  // What actually landed is read back rather than inferred from the spec, for
  // two reasons: pnpm resolves ranges ("installed 1.4.2 because the range said
  // ^1.4.0" is the fact a report needs), and a tarball spec carries no package
  // name at all — the only place the name exists is the manifest pnpm wrote.
  const after = readJsonMaybe(join(profileDir, 'package.json'))?.dependencies ?? {}
  const added = Object.keys(after).filter((key) => before[key] !== after[key])
  const name = added.length === 1 ? added[0] : (packageNameOfSpec(spec) ?? added[0])
  if (name === undefined || name === null) {
    return { ok: true, name: undefined, version: undefined, output: run.output }
  }
  const version = readInstalledVersion(profileDir, name)
  return { ok: true, name, version, recorded: after[name], output: run.output }
}

/**
 * Remove one dependency from a profile directory.
 *
 * @returns `{ ok, error?, output }`.
 */
export async function removeDependency(profileDir, name, options) {
  const run = await runPnpmIn(profileDir, ['remove', name], options)
  if (run.exitCode !== 0) {
    return { ok: false, error: `pnpm exited ${run.exitCode ?? 'without a status'}`, output: run.output }
  }
  return { ok: true, output: run.output }
}

/**
 * Re-run the install for a profile so `node_modules` matches its manifest.
 *
 * Used after a rollback: the snapshot restores `package.json` and the lockfile,
 * which is not the same thing as restoring the directory tree.
 */
export async function installFromManifest(profileDir, options) {
  return runPnpmIn(profileDir, ['install'], options)
}

/**
 * The package name inside a spec.
 *
 * Handles `@scope/name@^1.2.0`, `name@1.2.0`, `name`, `file:/x/y.tgz`.
 *
 * @returns the name, or null when the spec does not carry one.
 */
export function packageNameOfSpec(spec) {
  const text = String(spec ?? '').trim()
  if (text === '') return null
  if (text.startsWith('file:') || text.startsWith('./') || text.startsWith('../') || text.startsWith('/')) {
    // A tarball or directory carries no name in the string — the file name is a
    // packing artifact (`vendor/x-1.0.0.tar.gz`), not the package name. The
    // caller reads the real one back from the manifest pnpm wrote.
    return null
  }
  if (text.startsWith('@')) {
    const slash = text.indexOf('/')
    if (slash === -1) return null
    const at = text.indexOf('@', slash)
    return at === -1 ? text : text.slice(0, at)
  }
  const at = text.indexOf('@')
  return at === -1 ? text : text.slice(0, at)
}

/** Read the version a profile's `node_modules` holds for a package. */
function readInstalledVersion(profileDir, name) {
  const manifest = readJsonMaybe(join(profileDir, 'node_modules', ...name.split('/'), 'package.json'))
  return typeof manifest?.version === 'string' ? manifest.version : undefined
}

/**
 * True when the profile has this package installed on disk.
 *
 * A `package.json` dependency entry with no `node_modules` copy is a profile that
 * was never `install`ed — pnpm will fetch it, but the bundle cannot be enabled
 * until then.
 */
export function isInstalled(profileDir, name) {
  return existsSync(join(profileDir, 'node_modules', ...name.split('/'), 'package.json'))
}

/** A path as pnpm should see it (forward slashes, absolute). */
export function pnpmPath(path) {
  return toPosix(resolve(path))
}
