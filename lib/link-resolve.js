/**
 * Deciding whether a `link:` dependency can be expressed as a registry package.
 *
 * A `link:` dependency names a directory on the packing machine. The reader
 * cannot reach that directory, so the packer has two ways to express it: archive
 * the bytes into `vendor/`, or point at the published package when the local
 * copy is provably the same thing. Archiving is always correct, but it ships a
 * developer's working tree — including whatever credentials happen to live in
 * it — and it loses the provenance a registry spec carries.
 *
 * docs/v1-10 §4.4 is the rule this module implements: **the default is vendor**,
 * and a registry spec is used only when content equivalence can be PROVEN.
 *
 *   local has .git and the worktree is clean
 *     → HEAD == the published gitHead          → registry
 *     → otherwise                              → vendor
 *   local has no .git, or the worktree is dirty
 *     → v1 does not compare contents (docs/v1-10 Q7) → vendor
 *   the registry says there is no such package
 *     → vendor, and that is normal, not a problem
 *
 * "Which version is bigger" is deliberately NOT a criterion: a `link:` means
 * "the code the author has right now", which may be ahead of or behind the
 * published release, and neither ordering is expressible that way.
 *
 * This module is one of the two places in the plugin that runs a child process
 * (the other is `pnpm.js`). It shells out to `git` because reading a commit hash
 * without git would mean parsing `.git` internals by hand — more code, more
 * ways to be wrong, for a value git already answers exactly.
 */
import { spawn } from 'node:child_process'

import { runPnpmIn } from './pnpm.js'

/** How long one registry question may take, in milliseconds. */
const PROBE_TIMEOUT_MS = 15_000

/** How long one `git` command may take, in milliseconds. */
const GIT_TIMEOUT_MS = 5_000

/**
 * The newest published version's facts, or why there are none.
 *
 * @typedef {object} Remote
 * @property {'published'|'absent'|'unknown'} status
 * @property {string|null} version    the `latest` version, when published
 * @property {string|null} gitHead    the commit that version was built from
 * @property {string[]} versions      every published version
 * @property {string|null} registry   the registry actually asked
 * @property {string} why             one sentence, safe to show a user
 * @property {number} elapsedMs
 */

/**
 * Read the git state of a directory.
 *
 * @param {string} dir - absolute path to the package directory.
 * @returns {Promise<{isRepo: boolean, head: string|null, dirty: boolean, dirtyFiles: string[], why: string}>}
 */
export async function gitState(dir) {
  const inside = await runGit(dir, ['rev-parse', '--is-inside-work-tree'])
  if (inside.exitCode !== 0 || inside.output.trim() !== 'true') {
    return { isRepo: false, head: null, dirty: false, dirtyFiles: [], why: 'not a git working tree' }
  }
  const head = await runGit(dir, ['rev-parse', 'HEAD'])
  const status = await runGit(dir, ['status', '--porcelain'])
  const dirtyFiles = status.output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  return {
    isRepo: true,
    head: head.exitCode === 0 && /^[0-9a-f]{40}$/i.test(head.output.trim()) ? head.output.trim() : null,
    dirty: dirtyFiles.length > 0,
    dirtyFiles,
    why: dirtyFiles.length === 0 ? 'the worktree is clean' : `${dirtyFiles.length} path(s) modified`,
  }
}

/**
 * Ask the registry what it publishes under a name.
 *
 * `listVersions` cannot answer this: it is defined as "versions newer than the
 * one installed here", and a `link:` install has no installed registry version,
 * so the Host refuses before asking anything (docs/v1-10 §3.3). Asking pnpm
 * directly is the documented workaround.
 *
 * Two details are load-bearing:
 *
 *   - `--config.fetch-retries=0` — without it pnpm treats "no such package" as
 *     a retryable failure and backs off until the timeout. With it the answer
 *     arrives in a couple of seconds, and the error code tells a missing package
 *     apart from an unreachable registry.
 *   - a timeout is NOT an error: it means "cannot tell", which is a reason to
 *     vendor, not a reason to fail the pack.
 *
 * @param {string} dir - a directory to run pnpm in (the profile, so its config applies).
 * @param {string} name - the package name.
 * @param {object} [options]
 * @param {string} [options.registry] - the registry to ask; omitted means pnpm's own default.
 * @param {number} [options.timeoutMs]
 * @param {Function} [options.warn]
 * @returns {Promise<Remote>}
 */
export async function probePublished(dir, name, options) {
  const started = Date.now()
  const run = await runPnpmIn(
    dir,
    ['view', name, 'version', 'gitHead', 'versions', '--json', '--config.fetch-retries=0'],
    { registry: options?.registry, timeoutMs: options?.timeoutMs ?? PROBE_TIMEOUT_MS },
  )
  const elapsedMs = Date.now() - started
  const registry = typeof options?.registry === 'string' && options.registry !== '' ? options.registry : null

  if (run.timedOut === true) {
    return {
      status: 'unknown', version: null, gitHead: null, versions: [], registry, elapsedMs,
      why: `the registry did not answer within ${options?.timeoutMs ?? PROBE_TIMEOUT_MS}ms`,
    }
  }
  const facts = parsedJson(run.output)
  if (run.exitCode === 0 && facts !== null) {
    const versions = Array.isArray(facts.versions) ? facts.versions.filter((row) => typeof row === 'string') : []
    const version = typeof facts.version === 'string' ? facts.version : null
    const gitHead = typeof facts.gitHead === 'string' && /^[0-9a-f]{40}$/i.test(facts.gitHead) ? facts.gitHead : null
    if (version === null && versions.length === 0) {
      return { status: 'absent', version: null, gitHead: null, versions, registry, elapsedMs, why: 'the registry lists no version' }
    }
    return {
      status: 'published',
      version: version ?? versions[versions.length - 1] ?? null,
      gitHead,
      versions,
      registry,
      elapsedMs,
      why: version === null ? 'published' : `the registry publishes ${version}`,
    }
  }

  const code = typeof facts?.error?.code === 'string' ? facts.error.code : ''
  const message = typeof facts?.error?.message === 'string' ? facts.error.message : run.output.trim()
  if (code === 'ERR_PNPM_PACKAGE_NOT_FOUND' || /\bE404\b|\b404 Not Found\b/i.test(message)) {
    return { status: 'absent', version: null, gitHead: null, versions: [], registry, elapsedMs, why: 'not published on the registry' }
  }
  return {
    status: 'unknown',
    version: null,
    gitHead: null,
    versions: [],
    registry,
    elapsedMs,
    why: code === '' ? 'the registry could not be asked' : `the registry answered ${code}`,
  }
}

/**
 * Is a published version fit to replace a bundle?
 *
 * npm's staged-publishing placeholder (`0.0.0-stage`) is a real version in the
 * registry that contains almost nothing: two files, no `gitHead`, no code
 * (docs/v1-10 §6). Treating it as "the package is published" would hand the
 * reader an empty shell, so it is excluded here rather than at each call site.
 *
 * @param {Remote} remote
 * @returns {boolean}
 */
export function usableRemote(remote) {
  if (remote === null || remote === undefined || remote.status !== 'published') return false
  if (remote.version === null) return false
  if (remote.version.startsWith('0.0.0-')) return false
  return true
}

/**
 * Decide what one local dependency should become in the pack.
 *
 * @param {object} input
 * @param {string} input.name - the package name.
 * @param {string|null} input.localVersion - the version in the local manifest.
 * @param {Remote|null} input.remote - what the registry said.
 * @param {{isRepo: boolean, head: string|null, dirty: boolean, dirtyFiles: string[], why: string}} input.git
 * @returns {{decision: 'registry'|'vendor', why: string, localVersion: string|null, remoteVersion: string|null}}
 */
export function decideLink(input) {
  const localVersion = input.localVersion ?? null
  const remote = input.remote ?? null
  const git = input.git

  if (!usableRemote(remote)) {
    const why = remote === null
      ? 'the registry was not asked'
      : remote.status === 'absent'
        ? 'not published on the registry'
        : remote.status === 'unknown'
          ? `${remote.why}, so the local copy is kept`
          : `the published ${remote.version} is a publishing placeholder with no content`
    return { decision: 'vendor', why, localVersion, remoteVersion: null }
  }
  const remoteVersion = remote.version

  // A dirty worktree is the case a version number cannot express: the author has
  // code that is in no published release at all.
  if (!git.isRepo) {
    return {
      decision: 'vendor',
      why: `the local copy is not a git worktree, so it cannot be proven identical to ${remoteVersion}`,
      localVersion,
      remoteVersion,
    }
  }
  if (git.dirty) {
    return {
      decision: 'vendor',
      why: `the local worktree has uncommitted changes (${git.why}), so it is not ${remoteVersion}`,
      localVersion,
      remoteVersion,
    }
  }
  if (remote.gitHead === null) {
    return {
      decision: 'vendor',
      why: `the registry publishes no gitHead for ${remoteVersion}, so equivalence cannot be proven`,
      localVersion,
      remoteVersion,
    }
  }
  if (git.head === null) {
    return { decision: 'vendor', why: 'the local repository has no commit to compare', localVersion, remoteVersion }
  }
  if (git.head.toLowerCase() === remote.gitHead.toLowerCase()) {
    return {
      decision: 'registry',
      why: `git HEAD ${git.head.slice(0, 7)} is the commit ${remoteVersion} was published from, and the worktree is clean`,
      localVersion,
      remoteVersion,
    }
  }
  return {
    decision: 'vendor',
    why: `git HEAD ${git.head.slice(0, 7)} is not the commit ${remoteVersion} was published from (${remote.gitHead.slice(0, 7)})`,
    localVersion,
    remoteVersion,
  }
}

/**
 * Resolve every local-directory dependency in one pass.
 *
 * @param {object} input
 * @param {Array} input.entries - `planPlugins` rows, already carrying `targetDir`.
 * @param {string} [input.profileDir] - where to run pnpm (so its config applies).
 * @param {string} [input.registry]
 * @param {Function} [input.warn]
 * @returns {Promise<Map<string, {decision: string, why: string, localVersion: string|null, remoteVersion: string|null}>>}
 */
export async function resolveLinks(input) {
  const decided = new Map()
  const dir = input.profileDir ?? process.cwd()
  for (const entry of input.entries) {
    const target = entry.targetDir
    if (typeof target !== 'string') continue
    const remote = await probePublished(dir, entry.name, { registry: input.registry, warn: input.warn })
    const git = await gitState(target)
    decided.set(entry.name, decideLink({
      name: entry.name,
      localVersion: entry.version,
      remote,
      git,
    }))
    // The elapsed time and the registry asked are facts a reader needs to judge
    // the decision; they are reported, not inferred later from logs.
    Object.assign(decided.get(entry.name), { registry: remote.registry, elapsedMs: remote.elapsedMs, status: remote.status })
  }
  return decided
}

/** Run one git command, bounded, never throwing. */
function runGit(dir, args) {
  return new Promise((settle) => {
    let child
    try {
      child = spawn('git', ['-C', dir, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      settle({ exitCode: 127, output: String(error?.message ?? error) })
      return
    }
    let output = ''
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { output += chunk })
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* already gone */
      }
    }, GIT_TIMEOUT_MS)
    timer.unref?.()
    child.on('error', (error) => {
      clearTimeout(timer)
      settle({ exitCode: 127, output: String(error?.message ?? error) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      settle({ exitCode: typeof code === 'number' ? code : 1, output })
    })
  })
}

/** Parse the JSON object pnpm printed, ignoring any warning lines around it. */
function parsedJson(text) {
  const source = String(text ?? '')
  const start = source.indexOf('{')
  const end = source.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  try {
    return JSON.parse(source.slice(start, end + 1))
  } catch {
    return null
  }
}
