/**
 * The installer: modpack directory → profile.
 *
 * Three phases, and only the third writes (docs/v1-07 §1):
 *
 *   inspect  read the modpack, validate it, describe it        (no writes)
 *   plan     compare it with the target profile               (no writes)
 *   apply    snapshot, install, merge configs, verify          (WRITES)
 *
 * `apply` re-runs `plan` first, because a plan the user approved five minutes
 * ago may describe a profile that no longer exists in that shape.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import {
  copyInto, ensureDir, isDirectory, isFile, listFiles, readJsonMaybe, readTextMaybe, removeTree,
  writeAtomic, writeJsonAtomic,
} from './fsx.js'
import { readInstalledManifest, readProfileManifest } from './profile.js'
import { classifySpec, packageNameOf, parse as parsePluginsTxt } from './plugins-txt.js'
import {
  addBundle, keepFilledSecrets, mergeIntoProfilePatch, readPatchEntries, renderPatchEntry, restoreSnapshot,
  setDependency, takeSnapshot, writeProfileManifest,
} from './profile-writer.js'
import { gunzipSync } from 'node:zlib'
import { addDependency, installFromManifest, removeDependency } from './pnpm.js'
import { installSpec, inspectSpec, removeSpec } from './registry.js'
import { isValid, satisfies, unsupportedRange } from './semver.js'
import { readTar } from './tar.js'
import { isPlatformId, matchPostInstall, platformOf, postInstallName } from './packer.js'
import { entriesOfPatchText, substituteVariables } from './config-merge.js'

/** The maximum size of a patch fragment the inspector will read to count entries. */
const FRAGMENT_PREVIEW_BYTES = 64 * 1024

/**
 * The patch template DSH writes into a fresh profile.
 *
 * Mirrors `PROFILE_PATCH_TEMPLATE` in `packages/boot/app-boot/src/profile.ts:174`
 * byte for byte. Duplicated rather than imported because dsh-modpack does not
 * depend on the DSH runtime (decision D1); the comment text is part of how DSH
 * documents the layer to its users, so reproducing it exactly matters.
 */
export const PROFILE_PATCH_TEMPLATE = `# Your patch layer for this dsh profile, applied after every bundle layer:
# a top-level YAML array of loader patch entries (id-targeted config
# overrides, disables, and insert lists; \`!!js\` expressions allowed).
[]
`

/**
 * The pnpm settings DSH writes into a fresh profile.
 *
 * Mirrors `PROFILE_PNPM_WORKSPACE` in `packages/boot/app-boot/src/profile.ts:184`.
 * The hoisted linker is not a preference — out-of-tree plugins rely on a flat
 * node_modules whose missing peers resolve to the installation's cordis.
 */
export const PROFILE_PNPM_WORKSPACE = `packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false
`

/**
 * Create a profile directory the way DSH's `initProfile` would.
 *
 * DSH's `initProfile` is internal and not exposed on any service, so the
 * installer reproduces it (docs/v1-07 §9.1). Field order, indentation and the
 * patch/workpace templates all match, because pnpm and the loader read these
 * files and a cosmetic difference is not worth the risk of a behavioural one.
 *
 * @param dir - absolute profile directory.
 * @param bundles - the initial `dsh.profile.bundles` list.
 * @param options.overwrite - replace an existing profile directory's three
 * config files. The caller is responsible for having asked the user.
 * @returns `{ created, files }` — `created` is false when the profile already
 * existed and nothing was written.
 */
export function initProfileDirectory(dir, bundles, options) {
  const existed = isFile(join(dir, 'package.json'))
  if (existed && options?.overwrite !== true) return { created: false, files: [] }

  ensureDir(dir)
  const files = []
  const manifest = {
    name: `dsh-profile-${basename(dir)}`,
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: [...bundles] } },
  }
  writeJsonAtomic(join(dir, 'package.json'), manifest)
  files.push('package.json')
  writeAtomic(join(dir, 'cordis.patch.yml'), PROFILE_PATCH_TEMPLATE)
  files.push('cordis.patch.yml')
  writeAtomic(join(dir, 'pnpm-workspace.yaml'), PROFILE_PNPM_WORKSPACE)
  files.push('pnpm-workspace.yaml')
  return { created: true, files }
}

/**
 * Read a modpack without writing anything (docs/v1-07 §2).
 *
 * Config fragments are summarised from their `id` / `name` / header comment
 * only. The whole point of this phase is to answer "what does this pack want"
 * in a few hundred tokens; reading 27 KB of YAML to do that would defeat it.
 *
 * @param root - absolute modpack directory.
 * @param options.platform - platform id to match post-install scripts against.
 * @returns `{ ok, metadata, plugins, configs, postInstall, vendor, errors, warnings }`.
 */
export function inspectModpack(root, options) {
  const errors = []
  const warnings = []
  const absolute = resolve(root)

  if (!isDirectory(absolute)) {
    return {
      ok: false, metadata: null, plugins: [], configs: [], postInstall: [], vendor: [],
      errors: [{ code: 'missing-root', path: absolute, reason: 'modpack directory does not exist' }],
      warnings,
    }
  }

  // --- metadata.json (V1–V4) ------------------------------------------------
  const metadata = readJsonMaybe(join(absolute, 'metadata.json'))
  if (metadata === null) {
    errors.push({ code: 'missing-metadata', path: 'metadata.json' })
  } else {
    if (metadata.schemaVersion !== 1) {
      errors.push({
        code: 'unsupported-schema', path: 'metadata.json',
        reason: `schemaVersion is ${JSON.stringify(metadata.schemaVersion)}; this build reads version 1`,
      })
    }
    if (typeof metadata.name !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(metadata.name)) {
      errors.push({ code: 'bad-name', path: 'metadata.json', reason: 'name must match /^[a-z0-9][a-z0-9._-]{0,63}$/' })
    }
    if (typeof metadata.version !== 'string' || !isValid(metadata.version)) {
      errors.push({ code: 'bad-version', path: 'metadata.json', reason: 'version is not valid SemVer' })
    }
    if (typeof metadata.description !== 'string' || metadata.description.trim() === '') {
      errors.push({ code: 'missing-description', path: 'metadata.json' })
    }
    if (typeof metadata['dsh']?.version !== 'string' || metadata['dsh'].version.trim() === '') {
      errors.push({ code: 'bad-dsh-range', path: 'metadata.json', reason: 'dsh.version is missing' })
    }
    if (!Array.isArray(metadata.platforms) || metadata.platforms.length === 0) {
      errors.push({ code: 'bad-platforms', path: 'metadata.json', reason: 'platforms must be a non-empty array' })
    } else {
      for (const value of metadata.platforms) {
        if (!isPlatformId(value)) {
          errors.push({ code: 'bad-platforms', path: 'metadata.json', reason: `${JSON.stringify(value)} is not <os>-<arch>` })
        }
      }
    }
  }

  // --- plugins.txt (V5, V6) -------------------------------------------------
  const pluginsText = readTextMaybe(join(absolute, 'plugins.txt'))
  const plugins = []
  if (pluginsText === null) {
    errors.push({ code: 'missing-plugins-txt', path: 'plugins.txt' })
  } else {
    const parsed = parsePluginsTxt(pluginsText)
    for (const entry of parsed.plugins) {
      // A vendored tarball's spec is a FILE NAME, and a file name is not a
      // package name: `packageNameOf('./vendor/x-1.0.0.tar.gz')` is null by
      // construction. The name lives inside the archive, so read it from there
      // instead of inventing one — installing under a made-up name produces a
      // dependency key nothing can ever look up again.
      let name = packageNameOf(entry.spec)
      let nameFrom = 'spec'
      if (name === null && entry.spec.startsWith('./vendor/')) {
        const found = packageNameFromTarball(join(absolute, entry.spec.replace(/^\.\//, '')))
        if (found !== null) {
          name = found
          nameFrom = 'tarball'
        } else {
          errors.push({
            code: 'bad-vendor-tarball',
            path: entry.spec,
            reason: 'cannot read package/package.json from the tarball, so its package name is unknown',
          })
        }
      }
      plugins.push({
        name,
        nameFrom,
        spec: entry.spec,
        pin: entry.pin ?? '',
        kind: entry.kind,
      })
    }
    for (const problem of parsed.errors) {
      errors.push({ code: 'bad-plugin-line', path: 'plugins.txt', line: problem.line, reason: problem.message })
    }
    for (const note of parsed.warnings) warnings.push(`plugins.txt: ${note}`)
  }

  // V6: every vendored tarball a line points at must be on disk.
  const vendor = []
  for (const entry of plugins) {
    if (!entry.spec.startsWith('./vendor/')) continue
    const relative = entry.spec.replace(/^\.\//, '')
    const path = join(absolute, relative)
    const present = isFile(path)
    vendor.push({ file: relative, exists: present, bytes: present ? fileSize(path) : 0 })
    if (!present) {
      errors.push({ code: 'missing-vendor', path: relative, reason: `${entry.name} points at a tarball that is not in the pack` })
    }
  }

  // --- cordis-patch/ (V7) ---------------------------------------------------
  const configs = []
  const patchDir = join(absolute, 'cordis-patch')
  if (isDirectory(patchDir)) {
    for (const fragment of listFiles(patchDir)) {
      if (!/\.ya?ml$/.test(fragment.path)) {
        warnings.push(`cordis-patch/${fragment.path} is not a .yml file and was ignored`)
        continue
      }
      const text = readTextMaybe(fragment.absolute) ?? ''
      const redacted = /^# redacted keys: (.*)$/m.exec(text)?.[1]
        ?.split(',').map((part) => part.trim()).filter((part) => part !== '') ?? []
      if (text.length > FRAGMENT_PREVIEW_BYTES) {
        warnings.push(`cordis-patch/${fragment.path} is ${text.length} bytes; only its entry ids were read`)
      }
      let rows = []
      try {
        rows = entriesOfPatchText(text, `cordis-patch/${fragment.path}`)
      } catch (error) {
        errors.push({
          code: 'bad-patch-yaml', path: `cordis-patch/${fragment.path}`,
          reason: String(error?.message ?? error),
        })
        continue
      }
      for (const row of rows) {
        configs.push({
          file: `cordis-patch/${fragment.path}`,
          entryId: row.id,
          bundle: row.name ?? null,
          redacted,
          hasConfig: row.config !== undefined,
          disabled: row.disabled === true,
        })
      }
      // A fragment with no entries is a mistake that is silent at load time.
      if (rows.length === 0) {
        warnings.push(`cordis-patch/${fragment.path} declares no entries`)
      }
    }
  }

  // --- post-install/ (V8) ---------------------------------------------------
  const postInstall = []
  const postDir = join(absolute, 'post-install')
  if (isDirectory(postDir)) {
    const wanted = options?.platform ?? platformOf()
    const files = listFiles(postDir)
    // docs/v1-04 §3: the ladder, not the exact file name — a pack that ships
    // only install-linux.sh still installs on linux-arm64.
    const match = matchPostInstall(files.map((file) => file.path), wanted)
    for (const file of files) {
      postInstall.push({
        file: `post-install/${file.path}`,
        platform: platformOfFromName(file.path),
        matched: match !== null && file.path === match.file,
      })
    }
    if (postInstall.length > 0 && match === null) {
      warnings.push(`this pack has post-install scripts but none for ${wanted}; they will not be offered`)
    } else if (match?.ambiguity === true) {
      warnings.push(`post-install: both the ${wanted} script and a broader one match; using post-install/${match.file} (docs/v1-04 §3)`)
    }
  }

  return { ok: errors.length === 0, metadata, plugins, configs, postInstall, vendor, errors, warnings }
}

/** The size of a file in bytes, or 0 when it cannot be read. @internal */
function fileSize(path) {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

/** Turn `install-linux-x64.sh` into `linux-x64`; `null` when it does not parse. */
function platformOfFromName(file) {
  const match = /^install-(.+)\.(sh|ps1)$/.exec(file)
  return match === null ? null : match[1]
}

/**
 * Compare a modpack with a profile, without writing (docs/v1-07 §3).
 *
 * @param root - absolute modpack directory.
 * @param profileDir - absolute profile directory.
 * @param options.dshVersion - the running DSH version, for the version check.
 * @param options.platform - platform id, for the platform check.
 * @param options.force - skip the compatibility refusals.
 * @returns an `InstallPlan`.
 */
export function planInstall(root, profileDir, options) {
  const inspection = inspectModpack(root, { platform: options?.platform })
  const actions = []
  const conflicts = []
  const warnings = [...inspection.warnings]
  const errors = [...inspection.errors]

  if (inspection.metadata !== null && options?.force !== true) {
    const range = inspection.metadata['dsh']?.version
    if (typeof range === 'string' && range.trim() !== '') {
      const version = options?.dshVersion
      if (typeof version !== 'string' || version.trim() === '') {
        warnings.push('the running DSH version is unknown, so the pack\'s dsh.version range was not checked')
      } else if (unsupportedRange(range)) {
        warnings.push(`dsh.version ${JSON.stringify(range)} is a range this build cannot evaluate; install was allowed unchecked`)
      } else if (!satisfies(version, range, { includePrerelease: true })) {
        errors.push({
          code: 'dsh-version-mismatch', path: 'metadata.json',
          reason: `the pack targets DSH ${range}, this installation is ${version}; pass force to install anyway`,
        })
      }
    }
    const platforms = inspection.metadata.platforms
    if (Array.isArray(platforms) && platforms.length > 0) {
      const here = options?.platform ?? platformOf()
      if (!platforms.includes(here)) {
        errors.push({
          code: 'platform-mismatch', path: 'metadata.json',
          reason: `the pack supports ${platforms.join(', ')}, this machine is ${here}; pass force to install anyway`,
        })
      }
    }
  }

  // A profile that does not exist yet is not an error: it is the isolated-install
  // case (docs/v1-07 §4.2), and every plugin is simply "to install". The caller
  // creates the directory (it owns the template choice); planning against an
  // empty manifest is what lets it ask "what would happen?" first.
  const manifest = readProfileManifest(profileDir)
  if (manifest === null) {
    const creating = isDirectory(profileDir) || !existsSync(profileDir)
    if (!creating) {
      return {
        ok: false, inspection, conflicts, actions, configPlan: [], postInstall: null,
        targetProfile: basename(profileDir), errors: [...errors, {
          code: 'missing-profile', path: profileDir, reason: 'not a profile directory (no package.json)',
        }], warnings,
      }
    }
    warnings.push(`${profileDir} is not a profile yet; installing will create it`)
    const freshActions = inspection.plugins.map((entry) => ({
      kind: 'install', name: entry.name, spec: entry.spec, pin: entry.pin, source: entry.kind,
    }))
    return {
      ok: errors.length === 0,
      inspection,
      conflicts,
      actions: freshActions,
      configPlan: inspection.configs.map((row) => ({ file: row.file, entryId: row.entryId, action: 'append' })),
      // The row that actually matches this machine — never just the first
      // file in the directory (docs/v1-04 §3).
      postInstall: inspection.postInstall.find((row) => row.matched === true) ?? null,
      targetProfile: basename(profileDir),
      createsProfile: true,
      errors,
      warnings,
    }
  }

  for (const entry of inspection.plugins) {
    const key = dependencyKeyFor(manifest, entry.name, entry.spec)
    const installedSpec = manifest.dependencies.get(key)
    if (installedSpec === undefined) {
      actions.push({ kind: 'install', name: entry.name, spec: entry.spec, pin: entry.pin, source: entry.kind })
      continue
    }
    const installedVersion = installedVersionAt(profileDir, key, installedSpec)
    if (entry.pin === '') {
      // No pinned target: the pack says "whatever works". An installed copy is
      // as good as any, and replacing it would be a change nobody asked for.
      actions.push({ kind: 'keep', name: key, version: installedVersion ?? '', reason: 'unknown-target' })
      warnings.push(`${entry.name}: the pack pins no version, keeping the installed ${installedVersion ?? 'copy'}`)
      continue
    }
    if (installedVersion === null) {
      // Installed but its version cannot be read. Reinstalling is the only way
      // to know, and it is a change, so it is reported as a conflict.
      conflicts.push({
        name: key, installedSpec, installedVersion: '', requiredSpec: entry.spec,
        requiredRange: rangeOfSpec(entry.spec), targetVersion: entry.pin, reason: 'unknown-installed',
      })
      continue
    }
    if (versionsAgree(installedVersion, entry.spec)) {
      actions.push({ kind: 'keep', name: key, version: installedVersion })
      continue
    }
    conflicts.push({
      name: key, installedSpec, installedVersion, requiredSpec: entry.spec,
      requiredRange: rangeOfSpec(entry.spec), targetVersion: entry.pin, reason: 'out-of-range',
    })
  }

  // Packages the pack does not mention are left alone; saying so is the point
  // of a plan, because "it will keep my 40 other plugins" is the user's real
  // question.
  const packNames = new Set(inspection.plugins.map((entry) => entry.name))
  const untouched = manifest.bundles.filter((name) => !packNames.has(name))

  const configPlan = inspection.configs.map((row) => ({
    file: row.file,
    entryId: row.entryId,
    bundle: row.bundle,
    action: profileHasEntry(profileDir, row.entryId) ? 'replace' : 'append',
  }))

  const matched = inspection.postInstall.find((row) => row.matched) ?? null

  return {
    ok: errors.length === 0 && conflicts.length === 0,
    inspection,
    conflicts,
    actions,
    configPlan,
    postInstall: matched,
    targetProfile: basename(profileDir),
    untouchedBundles: untouched.length,
    errors,
    warnings,
  }
}

/** The installed version of a package, from disk or from a literal spec. */
function installedVersionAt(profileDir, name, spec) {
  const manifest = readInstalledManifest(profileDir, name)
  if (manifest !== null && typeof manifest.version === 'string') return manifest.version
  const literal = /^\d+\.\d+\.\d+(?:[-+].*)?$/.exec(String(spec ?? '').trim())
  return literal === null ? null : literal[0]
}

/** The range part of a plugin spec, for reporting. */
function rangeOfSpec(spec) {
  const at = spec.lastIndexOf('@')
  if (at <= 0) return ''
  return spec.slice(at + 1)
}

/**
 * Whether an installed version is acceptable for a pack's spec.
 *
 * The spec's RANGE decides, not the pinned exact version. The pin records which
 * version the pack was built against and which one to install on a fresh
 * profile; it is not a claim that a newer patch release is wrong. Treating the
 * pin as the criterion made every plugin a conflict on a machine that had picked
 * up a newer patch, and the install then rolled itself back with most of the
 * plugins already correctly installed.
 *
 * Comparison follows npm: a prerelease only satisfies a range that itself names
 * one, which is exactly what pnpm would install.
 */
function versionsAgree(installed, spec) {
  const version = String(installed).trim()
  const range = rangeOfSpec(spec)
  if (range === '' || range === '*') return true
  if (!isValid(version)) return false
  // A range this module cannot parse is not evidence of conflict, but it is not
  // evidence of agreement either, and the caller reports it as a conflict.
  if (unsupportedRange(range) !== null) return false
  return satisfies(version, range)
}

/** Whether a profile's patch file already declares an entry id. */
function profileHasEntry(profileDir, id) {
  const { byId } = readPatchEntries(profileDir)
  return byId.has(id)
}

/**
 * Apply a modpack to a profile. THE ONLY WRITING ENTRY POINT.
 *
 * @param root - absolute modpack directory.
 * @param ctx - the Cordis context, for `pluginManager`.
 * @param options.profileDir - absolute target profile directory.
 * @param options.dshVersion - the running DSH version.
 * @param options.platform - platform id.
 * @param options.resolution - `'backup'` when the user let conflicting
 * plugins be changed. Conflicts without a resolution abort BEFORE writing.
 * @param options.force - skip compatibility refusals.
 * @param options.snapshotRoot - where snapshots go; defaults to
 * `<profile>/.dsh-modpack-snapshots`.
 * @param options.dryRun - stop after the plan.
 * @param options.registry - registry override for `installBundle`.
 * @param options.log - progress callback, `(step, detail) => void`.
 * @returns an `InstallResult` (docs/v1-07 §10).
 */
export async function applyModpack(root, ctx, options) {
  const log = options?.log ?? (() => {})
  const profileDir = resolve(options.profileDir)
  const snapshotRoot = options?.snapshotRoot ?? join(profileDir, '.dsh-modpack-snapshots')

  const plan = planInstall(root, profileDir, options)
  const result = {
    ok: false,
    applied: false,
    mode: options?.mode ?? 'in-place',
    profile: basename(profileDir),
    profileDir,
    root: resolve(root),
    installed: [],
    kept: [],
    replaced: [],
    configs: [],
    redacted: [],
    postInstall: null,
    snapshot: null,
    warnings: [...plan.warnings],
    errors: [...plan.errors],
    nextSteps: [],
    cancelled: false,
    needsResolution: false,
    conflicts: plan.conflicts,
  }

  if (options?.dryRun === true) {
    return { ...result, ok: plan.ok, plan }
  }

  // A conflict is a decision. Writing anything before the user has made it
  // would make the three options in docs/v1-07 §4 a lie.
  if (plan.conflicts.length > 0 && options?.resolution !== 'backup') {
    return {
      ...result,
      ok: false,
      needsResolution: true,
      nextSteps: [
        'Nothing was changed. Resolve the conflicts and call again with a resolution:',
        '  resolution: "backup"  — change the listed plugins to the versions this pack wants',
        `  or install into its own profile: set profile to ${JSON.stringify(plan.inspection.metadata?.name ?? 'a new name')}`,
      ],
    }
  }
  if (plan.errors.length > 0) {
    return {
      ...result,
      ok: false,
      nextSteps: ['Nothing was changed. Fix the errors above (or pass force to skip compatibility checks).'],
    }
  }

  // --- snapshot -------------------------------------------------------------
  log('snapshot', profileDir)
  let snapshot
  try {
    snapshot = takeSnapshot(profileDir, snapshotRoot, `before-${plan.inspection.metadata?.name ?? 'modpack'}`)
  } catch (error) {
    return { ...result, ok: false, errors: [...result.errors, { code: 'snapshot-failed', reason: String(error?.message ?? error) }] }
  }
  result.snapshot = snapshot.snapshotDir

  // Installing into another profile cannot go through `pluginManager`: the
  // service is bound to THIS process's profile (its constructor copies
  // `ctx.profileContext` and every pnpm run uses that `dir`), and none of its
  // methods takes a target profile. The isolated-replay path therefore drives
  // pnpm directly (lib/pnpm.js), which is the command `dsh plugin` runs.
  const foreign = resolve(ctx?.profileContext?.dir ?? profileDir) !== profileDir

  const rollback = async (reason) => {
    const restored = restoreSnapshot(snapshot.snapshotDir, profileDir)
    // Restoring package.json and the lockfile is not the same thing as restoring
    // node_modules: on a foreign profile pnpm has already fetched packages, and
    // a profile whose dependency tree disagrees with its manifest will fail to
    // start. Re-running install from the restored lockfile is what makes the
    // rollback real. Failure here is reported, never hidden.
    let reinstalled = null
    if (foreign) {
      const settle = await installFromManifest(profileDir, {
        registry: options?.registry,
        packageManager: ctx?.profileContext?.packageManager,
        timeoutMs: options?.installTimeoutMs ?? 900_000,
      })
      reinstalled = settle.exitCode === 0 ? 'ok' : tailOf(settle.output)
    }
    return {
      ...result,
      ok: false,
      applied: false,
      rolledBack: true,
      errors: [...result.errors, reason],
      warnings: [...result.warnings, `rolled back ${restored.restored.length} file(s)${restored.removed.length === 0 ? '' : `, removed ${restored.removed.join(', ')}`}`],
      reinstalled,
      nextSteps: reinstalled === 'ok' || reinstalled === null
        ? [`The profile was restored from ${snapshot.snapshotDir}.`]
        : [`Files were restored from ${snapshot.snapshotDir}, but rebuilding node_modules failed: ${reinstalled}`, 'Run `pnpm install` in the profile to finish the rollback.'],
    }
  }

  // --- install --------------------------------------------------------------
  // Conflicts resolved with 'backup': the pack's pin wins for exactly the
  // plugins in the conflict list, and nothing else is touched.
  const toInstall = plan.actions.filter((action) => action.kind === 'install')
  const toReplace = plan.conflicts.map((conflict) => {
    const entry = plan.inspection.plugins.find((plugin) => plugin.name === conflict.name)
    return { name: conflict.name, spec: entry?.spec ?? conflict.requiredSpec, pin: conflict.targetVersion, from: conflict.installedVersion }
  })

  const installOne = async (name, spec, pin) => {
    const target = resolveSpecForInstall(root, spec, pin, name)
    if (foreign) {
      // A vendor tarball lives in the modpack, not in the profile. Copying it in
      // keeps the profile self-contained: a `file:` dependency that points into
      // someone's /tmp breaks the moment the modpack directory moves.
      let installSpec = target.absolute
      if (target.kind === 'vendor') {
        const embedded = embedVendorTarball(profileDir, root, spec, name)
        if (embedded !== undefined) {
          // The alias must be the REAL package name. Without one pnpm keys the
          // dependency by the tarball's file name, and no later lookup of the
          // package — by DSH, by `listPlugins`, by an uninstall — finds it.
          const alias = typeof name === 'string' && name !== '' ? name : embedded.package
          installSpec = alias === null || alias === undefined
            ? `file:./${embedded.directory}/${embedded.file}`
            : `${alias}@file:./${embedded.directory}/${embedded.file}`
        }
      }
      const added = await addDependency(profileDir, installSpec, {
        registry: options?.registry,
        // `--save-exact` for vendored/foreign installs too (audit #35 ①).
        exact: options?.saveExact === true,
        packageManager: ctx?.profileContext?.packageManager,
        signal: options?.signal,
        timeoutMs: options?.installTimeoutMs ?? 900_000,
        onOutput: options?.onOutput,
      })
      if (added.ok) return { ok: true, name: added.name ?? name, version: added.version ?? pin, needsRestart: true }
      return { ok: false, name, error: { code: 'install-failed', reason: added.error, output: tailOf(added.output) } }
    }
    const inspected = await inspectSpec(ctx, target.absolute, { registry: options?.registry })
    if (inspected !== null && inspected.status === 'refused') {
      return { ok: false, name, error: { code: 'inspect-refused', reason: inspected.reason, problem: inspected.problem } }
    }
    const change = await installSpec(ctx, target.absolute, {
      enabled: true,
      // Default is the pack's range, not a pinned exact (docs/v1-07 §6.1):
      // a pin would make `dsh plugin update` refuse to move. `saveExact`
      // opts out deliberately — audit #35 ①: the setting existed but was
      // never consulted.
      exact: options?.saveExact === true,
      registry: options?.registry,
    })
    if (change.ok) return { ok: true, name, version: change.version, needsRestart: change.needsRestart }
    // A race with HMR reports `already-installed`; the package is then already
    // there and the plan simply had a stale view.
    if (String(change.reasons?.join(' ') ?? '').includes('already-installed')) {
      return { ok: true, name, version: pin, note: 'already installed' }
    }
    return { ok: false, name, error: { code: 'install-failed', reason: change.reasons?.join('; ') ?? 'install failed' } }
  }

  for (const action of toInstall) {
    if (options?.signal?.aborted === true) return rollback({ code: 'cancelled', reason: 'cancelled by the caller' })
    log('install', action.name)
    const outcome = await installOne(action.name, action.spec, action.pin)
    if (!outcome.ok) return rollback({ code: 'install-failed', path: action.name, ...outcome.error })
    result.installed.push({ name: action.name, spec: action.spec, version: outcome.version ?? action.pin })
  }
  for (const conflict of toReplace) {
    if (options?.signal?.aborted === true) return rollback({ code: 'cancelled', reason: 'cancelled by the caller' })
    log('replace', conflict.name)
    const outcome = await installOne(conflict.name, conflict.spec, conflict.pin)
    if (!outcome.ok) return rollback({ code: 'install-failed', path: conflict.name, ...outcome.error })
    result.replaced.push({ name: conflict.name, from: conflict.from, to: conflict.pin })
    result.warnings.push(`${conflict.name} changed from ${conflict.from} to ${conflict.pin}; plugins that depend on it may be affected`)
  }
  for (const action of plan.actions.filter((row) => row.kind === 'keep')) {
    result.kept.push({ name: action.name, version: action.version })
  }

  // --- configs --------------------------------------------------------------
  // Bundles the pack configures but that were not dependency entries (the
  // installation provides them) still have to be composed into the profile, or
  // the loader never sees the entry's owner.
  const manifest = readProfileManifest(profileDir)
  if (manifest === null) return rollback({ code: 'missing-profile', reason: 'the profile vanished mid-install' })
  let manifestChanged = false
  for (const plugin of plan.inspection.plugins) {
    if (!isProfileBundleManaged(plugin.name, plan)) continue
    // `manifest` is the Map-backed reading record; the object that gets written
    // is `manifest.raw`. Mutating the record would build a new `dependencies`
    // map on it and drop every real dependency.
    //
    // The key is whatever the package manager wrote, not the name the spec
    // implies: a git URL's repository name can differ from the published package
    // name, and a `dsh.profile.bundles` entry that does not match an installed
    // package is silently skipped by the loader.
    const key = dependencyKeyFor(manifest, plugin.name, plugin.spec)
    if (!manifest.dependencies.has(key)) {
      setDependency(manifest.raw, key, plugin.spec)
      manifest.dependencies.set(key, plugin.spec)
      manifestChanged = true
    }
    if (addBundle(manifest.raw, key)) manifestChanged = true
  }
  if (manifestChanged) writeProfileManifest(profileDir, manifest)

  const variables = plan.inspection.metadata?.variables ?? {}
  // The profile's own config, read once: a redacted key must not overwrite a
  // value the reader already filled in (see `keepFilledSecrets`).
  const existingEntries = readPatchEntries(profileDir).byId
  const rendered = []
  for (const file of new Set(plan.inspection.configs.map((row) => row.file))) {
    const text = readTextMaybe(join(resolve(root), file))
    if (text === null) continue
    let rows
    try {
      rows = entriesOfPatchText(text, file)
    } catch (error) {
      return rollback({ code: 'bad-patch-yaml', path: file, reason: String(error?.message ?? error) })
    }
    for (const row of rows) {
      const entry = row.name === undefined ? { id: row.id } : { id: row.id, name: row.name }
      const payload = { ...entry }
      if (row.config !== undefined) {
        const substituted = substituteVariables(row.config, variables)
        if (substituted.missing.length > 0) {
          result.warnings.push(`${file}: ${row.id} uses ${substituted.missing.join(', ')}, which the pack does not define; left as written`)
        }
        const redacted = plan.inspection.configs
          .find((candidate) => candidate.entryId === row.id)?.redacted ?? []
        const carried = keepFilledSecrets(existingEntries.get(row.id)?.config, substituted.value, redacted)
        payload.config = carried.config
        if (carried.kept.length > 0) {
          result.warnings.push(`${row.id}: kept the value already in this profile for ${carried.kept.join(', ')} (the pack ships it blank)`)
        }
      }
      if (row.disabled === true) payload.disabled = true
      const redacted = plan.inspection.configs
        .find((candidate) => candidate.entryId === row.id)?.redacted ?? []
      rendered.push({
        ids: [row.id, ...nestedIds(row)],
        yaml: renderPatchEntry(payload, {
          modpack: plan.inspection.metadata?.name ?? 'modpack',
          source: file,
          redacted,
        }),
      })
      if (redacted.length > 0) {
        for (const key of redacted) result.redacted.push({ plugin: row.name ?? row.id, key, file })
      }
    }
  }

  if (rendered.length > 0) {
    log('configs', `${rendered.length} entries`)
    let merge
    try {
      merge = mergeIntoProfilePatch(profileDir, rendered)
    } catch (error) {
      return rollback({ code: 'config-merge-failed', reason: String(error?.message ?? error) })
    }
    for (const id of merge.replaced) {
      const row = plan.inspection.configs.find((candidate) => candidate.entryId === id)
      result.configs.push({ file: row?.file ?? '', entryId: id, action: 'replace' })
    }
    for (const id of merge.appended) {
      const row = plan.inspection.configs.find((candidate) => candidate.entryId === id)
      result.configs.push({ file: row?.file ?? '', entryId: id, action: 'append' })
    }
    for (const warning of merge.warnings) result.warnings.push(warning)
  }

  // --- verify ---------------------------------------------------------------
  // Re-planning proves the writes landed, rather than trusting the in-memory
  // plan that produced them (docs/v1-07 §6 step 8).
  log('verify', profileDir)
  const after = planInstall(root, profileDir, options)
  if (after.conflicts.length > 0) {
    return rollback({
      code: 'verify-failed',
      reason: `${after.conflicts.length} plugin(s) still disagree with the pack after install`,
      conflicts: after.conflicts,
    })
  }

  // --- post-install ---------------------------------------------------------
  if (plan.postInstall !== null) {
    result.postInstall = { file: plan.postInstall.file, executed: false }
  }

  result.ok = true
  result.applied = true
  result.nextSteps = buildNextSteps(result, plan)
  return result
}

/**
 * Copy a modpack's vendor tarball into the profile.
 *
 * A profile that depends on `file:../../somewhere/vendor/x.tar.gz` is only valid
 * until that directory moves, and a modpack under /tmp moves when the machine
 * reboots. Copying costs one file and makes the profile replayable on its own.
 * The dependency spec stays relative (`file:./.modpack-vendor/x.tar.gz`) so the
 * profile directory itself can still be relocated.
 */
function embedVendorTarball(profileDir, root, spec, name) {
  const source = resolve(resolve(root), spec)
  if (!isFile(source)) return
  const directory = join(profileDir, '.modpack-vendor')
  ensureDir(directory)
  copyInto(source, join(directory, basename(source)))
  const fallback = typeof name === 'string' && name !== '' ? name : packageNameFromTarball(source)
  return { directory: '.modpack-vendor', file: basename(source), package: fallback ?? null }
}


/**
 * The key a profile's `dependencies` actually uses for a pack entry.
 *
 * A git spec names its repository, and the repository basename is not always the
 * package name — `github.com/lhh010/dsh-file-trace` publishes itself as
 * `@dsh-external/dsh-file-trace`. Deriving the name from the URL therefore
 * produces a key that does not exist, and the installer would add a second,
 * phantom entry beside the real one. The spec string is what the package manager
 * wrote verbatim, so matching on it is the authority.
 *
 * @returns the dependency key, or the derived name when nothing matches yet.
 */
function dependencyKeyFor(manifest, name, spec) {
  if (typeof name === 'string' && manifest.dependencies.has(name)) return name
  for (const [key, value] of manifest.dependencies) {
    if (value === spec) return key
  }
  return name
}

/** The last few lines of a command's output, which is where pnpm says why. */
function tailOf(output, lines = 12) {
  if (typeof output !== 'string' || output.trim() === '') return undefined
  return output.trimEnd().split('\n').slice(-lines).join('\n')
}

/**
 * Whether the pack manages a bundle's manifest entry.
 *
 * A bundle the pack lists but which the installation provides is NOT added to
 * the profile's dependencies: doing so would pin the user's installation to
 * one release of an in-box bundle and break on the next DSH upgrade. It only
 * needs its entry in `dsh.profile.bundles`, which the caller handles.
 */
function isProfileBundleManaged(name, plan) {
  const entry = plan.inspection.plugins.find((plugin) => plugin.name === name)
  if (entry === undefined) return false
  return entry.kind !== 'installation'
}

/** Nested `insert[].id` values, which a fragment replacement also owns. */
function nestedIds(row) {
  return Array.isArray(row.insert)
    ? row.insert.filter((child) => child !== null && typeof child === 'object' && typeof child.id === 'string').map((child) => child.id)
    : []
}

/**
 * Turn a `plugins.txt` spec into something `installBundle` accepts.
 *
 * A vendored tarball is stored relative to the modpack, but DSH resolves a
 * relative path against the PROFILE, so it must be made absolute here
 * (docs/v1-07 §8).
 */
/**
 * Read a package's real name out of a vendored tarball.
 *
 * `plugins.txt` names a vendor entry by file path, and a path carries no package
 * name. The archive does: npm and pnpm both require `package/package.json` at
 * the root. Reading it back is the only authority that cannot disagree with what
 * is actually inside the file.
 *
 * @returns the `name` field, or `null` when the archive cannot be read.
 */
export function packageNameFromTarball(path) {
  let raw
  try {
    raw = readFileSync(path)
  } catch {
    return null
  }
  let buffer
  try {
    buffer = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw
  } catch {
    return null
  }
  let archive
  try {
    archive = readTar(buffer)
  } catch {
    return null
  }
  const member = archive.entries.find((entry) => entry.path === 'package/package.json')
  if (member === undefined || member.content === undefined) return null
  try {
    const manifest = JSON.parse(member.content.toString('utf8'))
    return typeof manifest.name === 'string' && manifest.name !== '' ? manifest.name : null
  } catch {
    return null
  }
}

export function resolveSpecForInstall(root, spec, pin, name) {
  if (spec.startsWith('./') || spec.startsWith('../')) {
    // The profile keeps a relative path so the modpack stays portable, and the
    // package name is given explicitly: pnpm would otherwise key the dependency
    // by the tarball's file name ("scope__thing-1.0.0.tar.gz"), which no later
    // lookup of the real name would ever find.
    const relative = spec.slice(2)
    return {
      absolute: typeof name === 'string' && name !== ''
        ? `${name}@file:./${relative}`
        : `file:./${relative}`,
      kind: 'vendor',
      relative: `file:${relative}`,
    }
  }
  // Only a registry spec takes an `@version` suffix. A git spec already names
  // its content by commit, and a tarball by hash; appending the pin to either
  // produces nonsense (`git+https://…git#abc@2.9.1`) that pnpm reads as a ref
  // named "abc@2.9.1" and fails to resolve. `classifySpec` is the authority on
  // which shape this is, so it decides instead of a substring check — note that
  // a git URL often contains no `@` at all, which made the old check wrong.
  if (classifySpec(spec) !== 'registry') return { absolute: spec, kind: 'registry' }
  // A bare package name carries no version; the pin is the only target it has.
  const hasRange = /@[^@/]+$/.test(spec)
  if (!hasRange && pin !== '') return { absolute: `${spec}@${pin}`, kind: 'registry' }
  return { absolute: spec, kind: 'registry' }
}

/** The four things a user must be told before they call this done. */
function buildNextSteps(result, plan) {
  const steps = []
  if (result.redacted.length > 0) {
    steps.push(`${result.redacted.length} configuration value(s) were blanked while packing and must be filled in: ${result.redacted.map((row) => `${row.plugin}.${row.key}`).join(', ')}`)
  }
  if (plan.postInstall !== null) {
    steps.push(`post-install was NOT run. Read ${plan.postInstall.file}, then run it with modpack_run_post_install if you want it.`)
  }
  if (result.installed.length > 0 || result.replaced.length > 0) {
    steps.push('Restart DSH for the plugin changes to take effect.')
  }
  if (result.snapshot !== null) {
    steps.push(`Snapshot kept at ${result.snapshot}; copy its files back to undo.`)
  }
  return steps
}

/**
 * Remove a modpack's plugins from a profile.
 *
 * The plan is the mirror of install: a package is removed only when the modpack
 * lists it, and configuration entries are removed only when an entry's header
 * comment names the modpack that wrote it — so a hand-written override that
 * happens to share an id survives.
 *
 * @returns `{ ok, removed, kept, warnings, errors }`.
 */
export async function uninstallModpack(root, ctx, options) {
  const profileDir = resolve(options.profileDir)
  const warnings = []
  const errors = []
  const removed = []
  const kept = []

  const inspection = inspectModpack(root, { platform: options?.platform })
  if (inspection.metadata === null) {
    return { ok: false, removed, kept, warnings, errors: [{ code: 'missing-metadata', path: 'metadata.json' }] }
  }
  const manifest = readProfileManifest(profileDir)
  if (manifest === null) {
    return { ok: false, removed, kept, warnings, errors: [{ code: 'missing-profile', path: profileDir }] }
  }

  const name = inspection.metadata.name
  // A dry run must not write anything — including the safety snapshot,
  // which would leave a directory the user never asked for (audit #35 ①).
  const snapshot = options?.dryRun === true
    ? null
    : takeSnapshot(profileDir, options?.snapshotRoot ?? join(profileDir, '.dsh-modpack-snapshots'), `before-remove-${name}`)

  const removable = []
  for (const plugin of inspection.plugins) {
    if (!manifest.dependencies.has(plugin.name)) {
      kept.push({ name: plugin.name, reason: 'not installed in this profile' })
      continue
    }
    removable.push(plugin.name)
  }

  const foreign = resolve(ctx?.profileContext?.dir ?? profileDir) !== profileDir
  for (const target of removable) {
    if (options?.dryRun === true) { removed.push({ name: target, dryRun: true }); continue }
    if (foreign) {
      const run = await removeDependency(profileDir, target, {
        registry: options?.registry,
        packageManager: ctx?.profileContext?.packageManager,
        signal: options?.signal,
        timeoutMs: options?.installTimeoutMs ?? 900_000,
      })
      if (!run.ok) {
        errors.push({ code: 'remove-failed', path: target, reason: run.error, output: tailOf(run.output) })
        continue
      }
      removed.push({ name: target })
      continue
    }
    const change = await removeSpec(ctx, target)
    if (!change.ok) {
      errors.push({ code: 'remove-failed', path: target, reason: change.reasons?.join('; ') ?? 'remove failed' })
      continue
    }
    removed.push({ name: target })
  }

  // Config entries the modpack wrote, identified by its header comment.
  let entriesRemoved = 0
  if (options?.dryRun !== true) {
    const text = readTextMaybe(join(profileDir, 'cordis.patch.yml')) ?? ''
    const marker = `# ${name} (`
    const keptBlocks = []
    const blocks = splitTopLevelBlocks(text)
    for (const block of blocks) {
      const owns = block.text.includes(marker) || block.text.includes(`# ${name}\n`)
      if (owns) { entriesRemoved++; continue }
      keptBlocks.push(block.text)
    }
    if (entriesRemoved > 0) {
      const next = `${keptBlocks.join('\n\n').replace(/^\n+/, '').replace(/\n+$/, '')}\n`
      writeAtomic(join(profileDir, 'cordis.patch.yml'), next === '\n' ? PROFILE_PATCH_TEMPLATE : next)
    }
  }

  return {
    ok: errors.length === 0,
    removed,
    kept,
    entriesRemoved,
    snapshot: snapshot?.snapshotDir ?? null,
    warnings,
    errors,
    // A dry run took no snapshot, so there is nothing to point at — say so
    // instead of fabricating a path.
    nextSteps: snapshot === null
      ? ['Nothing was written: this was a dry run.']
      : ['Restart DSH for the removals to take effect.', `Snapshot kept at ${snapshot.snapshotDir}.`],
  }
}

/**
 * Split a patch file into its top-level `- ` blocks, keeping each block's
 * leading comment lines attached to it.
 * @internal
 */
function splitTopLevelBlocks(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const blocks = []
  let current = null
  for (const line of lines) {
    const startsEntry = /^- /.test(line)
    const isComment = line.trimStart().startsWith('#')
    if (startsEntry) {
      if (current !== null) blocks.push(current)
      current = { text: line }
      continue
    }
    if (current === null) {
      // Leading file header or blank lines belong to no block.
      if (line.trim() !== '') blocks.push({ text: line })
      continue
    }
    if (isComment && current.text.split('\n').every((part) => part.trim() === '' || part.trimStart().startsWith('#'))) {
      // Comment lines directly above an entry, once the block is closed, belong
      // to the NEXT entry; a comment inside a block belongs to that block.
      blocks.push(current)
      current = { text: line, header: true }
      continue
    }
    current.text = `${current.text}\n${line}`
  }
  if (current !== null) blocks.push(current)
  return blocks
}

/**
 * Execute a post-install script.
 *
 * Only ever called from the explicit tool (docs/v1-04 §5): the script is the
 * one thing in a modpack that can do anything to the machine, so it is never
 * run as part of an install.
 *
 * @param root - the modpack directory.
 * @param options.platform - platform id.
 * @param options.timeoutMs - hard limit.
 * @param options.variables - `metadata.variables`, exported to the child.
 * @param options.dryRun - return the command without running it.
 * @returns `{ ok, command, exitCode, stdout, stderr, durationMs }`.
 */
export async function runPostInstall(root, options) {
  const { spawn } = await import('node:child_process')
  const absolute = resolve(root)
  const platform = options?.platform ?? platformOf()
  const postDir = join(absolute, 'post-install')
  const match = isDirectory(postDir)
    ? matchPostInstall(listFiles(postDir).map((file) => file.path), platform)
    : null
  if (match === null) {
    return { ok: false, reason: 'missing-script', path: `post-install/${postInstallName(platform)}` }
  }
  const relative = join('post-install', match.file)
  const path = join(absolute, relative)
  if (!isFile(path)) {
    return { ok: false, reason: 'missing-script', path: relative }
  }
  const shell = platform.startsWith('windows')
    ? { command: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path] }
    : { command: 'bash', args: [path] }
  // docs/v1-04 §5: the script is told where the modpack lives, so it can
  // locate sibling files without guessing from its own path.
  const scriptArgs = [...shell.args, '--modpack-root', absolute]
  if (options?.dryRun === true) {
    return { ok: true, dryRun: true, command: shell.command, args: scriptArgs, path: relative, level: match.level }
  }

  const metadata = readJsonMaybe(join(absolute, 'metadata.json')) ?? {}
  const variables = { ...(options?.variables ?? metadata.variables ?? {}) }
  const env = {
    ...process.env,
    DSHMODPACK_NAME: String(metadata.name ?? ''),
    DSHMODPACK_VERSION: String(metadata.version ?? ''),
    DSHMODPACK_ROOT: absolute,
  }
  for (const [key, value] of Object.entries(variables)) {
    env[key] = typeof value === 'string' ? value : JSON.stringify(value)
  }

  const timeoutMs = options?.timeoutMs ?? 600_000
  const started = Date.now()
  return await new Promise((settle) => {
    // `signal` comes from the tool execution, so a user cancel kills the
    // script instead of leaving it running behind the turn (docs/v1-04 §5.1).
    const child = spawn(shell.command, scriptArgs, {
      cwd: absolute,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: options?.signal,
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (payload) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      settle({ durationMs: Date.now() - started, path: relative, ...payload })
    }
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', (error) => finish({ ok: false, reason: 'spawn-failed', error: String(error?.message ?? error), stdout, stderr }))
    child.on('close', (code, signal) => finish({
      ok: code === 0,
      exitCode: code,
      signal: signal ?? null,
      stdout: clamp(stdout),
      stderr: clamp(stderr),
    }))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish({ ok: false, reason: 'timeout', exitCode: null, stdout: clamp(stdout), stderr: clamp(stderr) })
    }, timeoutMs)
  })
}

/** Keep a child's output bounded; a runaway script must not fill the context. */
function clamp(text, limit = 16_000) {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n… (${text.length - limit} more characters)`
}

/**
 * Delete snapshots older than a cutoff.
 *
 * Never automatic: a user who wants to roll back must still find the snapshot
 * waiting (docs/v1-07 §5.4).
 *
 * @param snapshotRoot - the snapshots directory.
 * @param options.days - remove snapshots older than this many days.
 * @param options.dryRun - report what would go.
 */
export function pruneSnapshots(snapshotRoot, options) {
  const days = Number(options?.days ?? 30)
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000
  const removed = []
  const kept = []
  if (!isDirectory(snapshotRoot)) return { ok: true, removed, kept, snapshotRoot }
  for (const entry of readdirSync(snapshotRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const path = join(snapshotRoot, entry.name)
    const manifest = readJsonMaybe(join(path, 'snapshot.json'))
    const when = Date.parse(manifest?.createdAt ?? '')
    // A snapshot with no readable timestamp is kept: deleting the unknown is
    // worse than keeping a directory.
    if (Number.isNaN(when)) { kept.push({ name: entry.name, reason: 'no timestamp' }); continue }
    if (when > cutoff) { kept.push({ name: entry.name }); continue }
    if (options?.dryRun === true) { removed.push({ name: entry.name, dryRun: true }); continue }
    removeTree(path)
    removed.push({ name: entry.name, createdAt: manifest.createdAt })
  }
  return { ok: true, removed, kept, snapshotRoot, days }
}
