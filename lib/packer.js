/**
 * Turning a live profile into a modpack repository.
 *
 * The packer is READ-ONLY against the profile it reads (docs/v1-06 §1): it
 * inspects `package.json`, `cordis.patch.yml` and the installed packages, and
 * writes only inside the modpack root it was given. Everything it decides is
 * recorded as a value, so a caller (a tool, a session-mode agent, or a test) can
 * inspect the plan before any file is written.
 *
 * Vocabulary: a "plugin" here is a BUNDLE — a package declaring `dsh.bundle`
 * that the profile composes. `dependencies` alone is not enough, because a
 * bundle may be provided by the DSH installation instead of the profile.
 */
import { basename, join, resolve } from 'node:path'
import { chmodSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import {
  copyInto, ensureDir, isDirectory, isFile, listFiles, nowIso, readJsonMaybe,
  readTextMaybe, resolveLink, safeFileName, sha256, writeAtomic, writeJsonAtomic,
} from './fsx.js'
import {
  DSH_BASE_BUNDLES, classifyDependency, installedVersion,
  readBundleOf, readProfileManifest,
} from './profile.js'
import { packageNameOf, parseLine as parsePluginLine, serialize as serializePlugins } from './plugins-txt.js'
import { parse as parseYamlText, serialize as serializeYaml } from './yaml.js'
import { looksSecretInText, redactValue } from './redact.js'
import { createTar } from './tar.js'
import { isValid, rangeFromVersions, satisfies } from './semver.js'

/**
 * Bundles the packer never exports.
 *
 * Only the two the user named: the base layer every profile has, and the web
 * shell itself. Everything else under `@deepseek-ai/` — including the
 * experimental bundles — belongs in the modpack, because a profile that has the
 * terminal bundle switched on would not be reproduced without it
 * (docs/v1-06 §3.1).
 */
export const EXCLUDED_BUNDLES = new Set([
  ...DSH_BASE_BUNDLES,
  '@deepseek-ai/dsh-web-app',
])

/** Directories never copied into a vendored tarball. */
export const VENDOR_SKIP = ['.git', 'node_modules', '.dsh-modpack-tmp', '.DS_Store']

/** Files never copied into a vendored tarball, by suffix. */
export const VENDOR_SKIP_SUFFIX = ['.log', '.tgz', '.tar.gz']

/**
 * Files whose CONTENTS are credentials, matched on the file name.
 *
 * Vendoring is a blacklist, npm publishing is a whitelist (`files`), and that
 * asymmetry is the whole problem (docs/v1-10 §3.1): a `link:` dependency points
 * at the author's development directory, which routinely holds `.env`, a
 * generated launcher URL with a session token, or a local secrets file. None of
 * those belong in a pack, and redaction does not cover them — `redactValue` only
 * touches values inside `cordis.patch.yml`.
 *
 * A hit is SKIPPED AND WARNED, never silently dropped: a pack that quietly lost
 * a file looks complete and is not (docs/v1-10 §5.3, Q8).
 */
export const SENSITIVE_NAME = [
  /^\.env(\..+)?$/i,
  /^\.npmrc$/i,
  /^\.yarnrc(\.yml)?$/i,
  /^\.pnpmfile\.cjs$/i,
  /^\.(git-credentials|netrc)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)$/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
  // A launcher URL carries a `?token=` that is a login credential
  // (`@liziyu352/dsh-desktop-web` writes exactly this file).
  /\.url$/i,
  /^secrets?\.(ya?ml|json|toml)$/i,
  /^credentials?(\.|$)/i,
]

/** True when a path's file name looks like it holds a credential. */
export function isSensitivePath(path) {
  const name = String(path).split('/').pop() ?? ''
  return SENSITIVE_NAME.some((pattern) => pattern.test(name))
}

/**
 * The mtime every vendored tar member carries.
 *
 * `499162500` is 1985-07-01T00:00:00Z, the constant npm itself uses. Without it
 * each member is stamped with the packing moment, so the same source packs to
 * different bytes on every run — a binary diff in git that cannot be reviewed,
 * and no way to use the tarball's sha256 as an identity (docs/v1-10 §3.6).
 */
export const FIXED_MTIME = 499162500

/**
 * The platform vocabulary modpacks use (decision D14).
 *
 * DSH's own `assertBundlePlatform` speaks `process.platform` values with no
 * architecture, so it cannot express "linux-x64 only". A modpack needs the
 * architecture because vendored tarballs and post-install scripts are
 * arch-specific. Hence a separate vocabulary: `<os>-<arch>`.
 */
export function platformOf(platform = process.platform, arch = process.arch) {
  const os = platform === 'win32' ? 'windows' : platform
  return `${os}-${arch}`
}

/** The arch names the vocabulary accepts. */
export const PLATFORM_ARCHES = ['x64', 'arm64', 'arm', 'ia32']

/** Whether a string is a modpack platform identifier. */
export function isPlatformId(text) {
  if (typeof text !== 'string') return false
  const dash = text.lastIndexOf('-')
  if (dash <= 0) return false
  return PLATFORM_ARCHES.includes(text.slice(dash + 1))
}

/**
 * Decide what each bundle of a profile should become in the modpack.
 *
 * @param profileDir - absolute profile directory.
 * @param options.anchor - path to the dsh app package's `package.json`, from
 * `profileContext.installAnchor`. Installation-provided bundles are resolved
 * from here first, exactly as DSH itself resolves them.
 * @param options.q1ThirdPartyOnly - when true (the default) only bundles that
 * the profile itself depends on are exported; a bundle the DSH installation
 * provides is skipped because the reader's installation already carries it.
 * When false, installation-provided bundles are exported by exact version,
 * which is what makes a modpack reproduce a specific build.
 * @param options.patchNames - bundle names referenced by the profile patch.
 * @returns `{ entries, skipped, warnings }` where each entry carries the
 * dependency spec, the installed version, and the shape it will be exported as.
 */
export function planPlugins(profileDir, options) {
  const thirdPartyOnly = options?.q1ThirdPartyOnly !== false
  const manifest = readProfileManifest(profileDir)
  if (manifest === null) throw new Error(`not a profile: ${profileDir}`)

  const patchNames = options?.patchNames instanceof Set ? options.patchNames : new Set()
  const entries = []
  const skipped = []
  const warnings = []

  for (const bundleName of manifest.bundles) {
    if (EXCLUDED_BUNDLES.has(bundleName)) {
      skipped.push({ name: bundleName, reason: 'provided by every DSH installation' })
      continue
    }
    const dependency = manifest.dependencies.get(bundleName)
    const shape0 = dependency === undefined ? null : classifyDependency(dependency)
    const resolved = resolveBundle(profileDir, bundleName, shape0, options)
    if (resolved === null) {
      skipped.push({ name: bundleName, reason: 'listed in dsh.profile.bundles but not resolvable' })
      warnings.push(`${bundleName} is listed as a bundle but cannot be resolved from the installation or the profile; skipping it`)
      continue
    }
    if (dependency === undefined && resolved.bundle === undefined) {
      skipped.push({ name: bundleName, reason: 'resolved package declares no dsh.bundle' })
      warnings.push(`${bundleName} declares no dsh.bundle; DSH would refuse to load it`)
      continue
    }
    // A bundle with no dependency entry is provided by the installation. That
    // is what `isDshProvided` names, and it is why the read above had to look
    // beyond the profile's own node_modules.
    const provided = dependency === undefined
    if (provided && thirdPartyOnly) {
      skipped.push({ name: bundleName, reason: 'provided by the DSH installation; not a third-party plugin' })
      continue
    }

    const shape = dependency === undefined ? { kind: 'installation' } : classifyDependency(dependency)
    // A relative `link:./local-thing` means "relative to the profile", which is
    // where the package manager ran. Resolving it here (once) keeps that rule in
    // one place instead of leaving every consumer to guess the base directory.
    const localKind = shape.kind === 'link' || shape.kind === 'file' || shape.kind === 'path' || shape.kind === 'portal'
    const targetDir = !localKind || typeof shape.target !== 'string' ? undefined : resolve(profileDir, shape.target)
    // For a local directory the archived bytes and the version pin must come from
    // the same manifest: the tarball is built from `targetDir`, so its version is
    // the one in there. Reading `node_modules` first would pin one version while
    // writing a tarball named for another.
    const version = (localKind
      ? resolved.manifest.version
      : installedVersion(profileDir, bundleName, dependency ?? '') ?? resolved.manifest.version) ?? null
    entries.push({
      name: bundleName,
      dependency: dependency ?? null,
      shape: shape.kind,
      target: shape.target,
      targetDir,
      // The resolved install directory (the node_modules copy). vendorGit
      // needs it: a git entry has no local targetDir, and its archived bytes
      // must be the exact tree the pin describes.
      dir: resolved.dir,
      commit: shape.commit,
      version,
      description: resolved.manifest.description,
      // Whether the profile's patch file actually configures this bundle.
      configured: patchNames.has(bundleName),
    })
  }

  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  // Every bundle the profile loads, including the ones DSH provides and this
  // pack therefore does not ship. Attribution needs the full list: a config
  // fragment for `@deepseek-ai/dsh-client-ui-theme` belongs in that bundle's
  // file, not in `_profile.yml`, even though the modpack never installs it.
  const bundleNames = [...manifest.bundles]
  return { entries, skipped, warnings, bundleNames }
}

/**
 * The registry ask each entry needs before a range can be computed.
 *
 * Only registry dependencies need one; everything else is decided locally
 * (decision D5: git keeps its URL, a local directory becomes a tarball).
 */
export function registryCandidates(entries) {
  return entries.filter((entry) => entry.shape === 'registry').map((entry) => entry.name)
}

/**
 * The local-directory entries whose registry equivalent has to be probed.
 *
 * A `link:` (or `file:`/`path:`/`portal:`) dependency names a directory on this
 * machine. Whether it can become a registry spec is decided by `link-resolve`,
 * which needs git state and the registry's answer — not by this module, which
 * only says WHICH entries to ask about (docs/v1-10 §5.1).
 *
 * @param entries - `planPlugins` rows.
 * @returns the rows that point at a directory.
 */
export function localCandidates(entries) {
  return entries.filter((entry) => entry.targetDir !== undefined
    && (entry.shape === 'link' || entry.shape === 'file' || entry.shape === 'path' || entry.shape === 'portal'))
}

/**
 * Compute the spec and pin for one entry, given what the registry said.
 *
 * @param entry - a row from `planPlugins`.
 * @param options.fetched - `{ versions, engines }` for the package, or null when
 * the registry could not be asked. `versions` is every published version and
 * `engines` maps version → `engines.dsh` (a string range or undefined).
 * @param options.link - the `link-resolve` verdict for a local directory: when
 * `decision === 'registry'` the reader is pointed at the published package
 * instead of receiving this machine's working tree (docs/v1-10 §5.2).
 * @param options.dshVersion - the DSH version the modpack targets.
 * @param options.warn - collects human-readable degradations.
 * @returns `{ spec, pin, shape }` ready to render into `plugins.txt`.
 */
export function resolvePluginSpec(entry, options) {
  const warn = options?.warn ?? (() => {})
  const exact = entry.version ?? ''
  const registryRange = (fallback) => {
    if (options?.fetched === undefined || options.fetched === null) {
      warn(`${entry.name}: registry unavailable, falling back to ^${fallback}`)
      return fallback === '' ? '' : `^${fallback}`
    }
    const versions = (options.fetched.versions ?? []).filter((candidate) => isValid(candidate))
    const engines = options.fetched.engines ?? {}
    if (versions.length === 0) {
      warn(`${entry.name}: registry listed no usable version, falling back to ^${fallback}`)
      return fallback === '' ? '' : `^${fallback}`
    }
    const compatible = versions.filter((candidate) => {
      const range = engines[candidate]
      if (typeof range !== 'string' || range.trim() === '') return true
      return satisfies(options?.dshVersion ?? '', range, { includePrerelease: true })
    })
    if (compatible.length === 0) {
      warn(`${entry.name}: no published version declares DSH ${options?.dshVersion ?? '?'}; pinning the installed version`)
      return exact === '' ? '' : exact
    }
    // `rangeFromVersions` takes a predicate, and `compatible` is already the
    // filtered list — passing `true` here threw `isCompatible is not a function`
    // the moment a real index arrived, which never happened while
    // `fetchVersionIndex` was returning an empty Map (docs/v1-10 §3.2).
    // The filter is a no-op on purpose: compatibility was decided above, where
    // the `engines` map is available.
    const range = rangeFromVersions(compatible, () => true)
    return range === null || range === '' ? exact : range
  }

  switch (entry.shape) {
    case 'registry': {
      const range = registryRange(exact)
      // A spec with no range means "latest", which is correct when the author
      // shipped no range and the registry gave nothing to narrow.
      return { spec: range === '' ? entry.name : `${entry.name}@${range}`, pin: exact, shape: 'registry' }
    }
    case 'installation': {
      // Provided by the DSH installation: the modpack pins the exact version so
      // the reader's installation is asked for that same build.
      return { spec: exact === '' ? entry.name : `${entry.name}@${exact}`, pin: exact, shape: 'installation' }
    }
    case 'path':
    case 'file':
    case 'link':
    case 'portal': {
      // A local directory can be expressed two ways (docs/v1-10 §4.4). The
      // default is to archive it, because a modpack's job is to reproduce THIS
      // machine's environment and a wrong registry guess silently ships a
      // different one. It is expressed as a registry spec only when
      // `link-resolve` could prove the local copy IS the published release:
      // same git commit, clean worktree, and the registry answers with a
      // `gitHead` to compare against.
      const link = options?.link
      if (link !== undefined && link !== null && link.decision === 'registry') {
        const published = link.remoteVersion ?? ''
        // The pin is the PUBLISHED version, not the local one. They are equal by
        // definition whenever the decision is `registry`, and using the remote
        // value keeps `modpack_inspect`'s identity check honest.
        const range = published === '' ? '' : `^${published}`
        return {
          spec: range === '' ? entry.name : `${entry.name}@${range}`,
          pin: published === '' ? exact : published,
          shape: 'registry',
          source: entry.target,
        }
      }
      // Otherwise archive it, with the file name kept deterministic so a re-pack
      // produces the same plugins.txt. `link:` and `file:` differ only in how
      // the package manager links the result; both name a directory on the
      // packing machine, which the reader cannot reach.
      const file = `./vendor/${safeFileName(entry.name)}-${exact === '' ? '0.0.0' : exact}.tar.gz`
      return { spec: file, pin: exact, shape: 'vendor', source: entry.target }
    }
    case 'git': {
      // Decision D5 (docs/v1-06 §4.2): default keeps the URL — auditable and
      // small. `vendorGit` flips it: archive the installed tree instead, so
      // the pack still reproduces its environment when the upstream repo
      // disappears or the reader cannot reach it. The archived bytes come
      // from `entry.dir` (the profile's installed copy), never from a fresh
      // clone, so the tarball and the pin always describe the same build.
      const commit = typeof entry.commit === 'string' ? entry.commit : ''
      const spec = entry.dependency ?? entry.name
      const pinned = /^[0-9a-f]{40}$/i.test(commit)
      if (!pinned && commit !== '') warn(`${entry.name}: git spec is anchored to "${commit}", not a 40-character commit`)
      if (options?.vendorGit === true) {
        const file = `./vendor/${safeFileName(entry.name)}-${exact === '' ? '0.0.0' : exact}.tar.gz`
        return { spec: file, pin: exact, shape: 'vendor', source: spec, vendoredGit: true }
      }
      return { spec, pin: exact, shape: 'git', pinned }
    }
    case 'tarball': {
      // A remote tarball URL is already self-contained; keep it as written.
      return { spec: entry.dependency ?? entry.name, pin: exact, shape: 'tarball' }
    }
    default: {
      warn(`${entry.name}: unrecognized dependency shape "${entry.shape}", keeping it verbatim`)
      return { spec: entry.dependency ?? entry.name, pin: exact, shape: 'unknown' }
    }
  }
}

/**
 * The spec a reader should see for one planned entry.
 *
 * A `registry` dependency in `package.json` is a bare version (`"0.4.22"`) — pnpm
 * writes the range there and the key carries the name. Anything that reports a
 * spec must therefore build it from the name, not copy the dependency value: the
 * value has no package name in it, and printing it alone produces a row that
 * says `0.4.22 → 0.4.22`, which no reader can act on.
 *
 * Git, tarball, `file:` and `link:` dependencies ARE self-describing, so those
 * are passed through unchanged.
 *
 * @param entry - a `planPlugins` row.
 * @returns the spec text for display or for `plugins.txt`.
 */
export function specForDisplay(entry) {
  if (entry.shape === 'registry' || entry.shape === 'installation') return entry.name
  return entry.dependency ?? entry.name
}

/**
 * Order entries for `plugins.txt` (docs/v1-02 §3.5).
 *
 * Registry packages first (alphabetical), then vendored directories, then git
 * sources, then anything else. The order is the install order, and pnpm's own
 * dependency resolution makes vendor-last safe.
 *
 * @param rows - `{ spec, pin, shape }` rows.
 * @returns a new array in install order.
 */
export function orderPluginRows(rows) {
  const rank = { registry: 0, installation: 0, vendor: 1, git: 2, tarball: 2, unknown: 3 }
  return [...rows].sort((left, right) => {
    const order = (rank[left.shape] ?? 9) - (rank[right.shape] ?? 9)
    if (order !== 0) return order
    return left.spec < right.spec ? -1 : left.spec > right.spec ? 1 : 0
  })
}

/**
 * Build the `plugins.txt` text for a set of resolved rows.
 *
 * @param rows - `{ spec, pin }` in install order.
 * @param options.modpack - the modpack name, used in the header.
 * @param options.dshVersion - the DSH version the pack targets.
 */
export function renderPluginsTxt(rows, options) {
  const header = [
    '# dsh-modpack plugin manifest',
    '# <spec>  # <exact version installed when this pack was built>',
    '# The spec uses SemVer; the comment is the version to install by default.',
    ...(options?.modpack === undefined ? [] : [`# modpack: ${options.modpack}`]),
    ...(options?.dshVersion === undefined ? [] : [`# built against DSH ${options.dshVersion}`]),
  ]
  return serializePlugins(
    rows.map((row) => ({ spec: row.spec, pin: row.pin })),
    { header },
  )
}

/**
 * Export the profile's patch file into `cordis-patch/` fragments.
 *
 * One file per owning bundle (decision D6): `<packageName>.yml` for an entry
 * whose id names a bundle, `_profile.yml` for everything else (entries DSH
 * itself owns, or ids that name no installed package).
 *
 * Only entries the profile ACTUALLY overrides are exported — the bundle's own
 * defaults are not merged in (decision D7). Writing the profile's own fragment
 * verbatim is what makes the modpack reproduce the environment; merging in
 * defaults would ship settings the user never chose.
 *
 * @param profileDir - absolute profile directory.
 * @param options.owners - `Map<entryId, packageName>` from `bundleEntryOwners`.
 * @param options.redactSecrets - blank secret-looking values (default true).
 * @param options.modpack - the modpack name, for the header comment.
 * @returns `{ files, redacted, entries, warnings }`.
 */
export function exportPatchFragments(profileDir, options) {
  const text = readTextMaybe(join(profileDir, 'cordis.patch.yml')) ?? ''
  const warnings = []
  if (text.trim() === '') return { files: new Map(), redacted: [], entries: 0, warnings }

  let parsed
  try {
    parsed = parseYamlText(text)
  } catch (error) {
    return { files: new Map(), redacted: [], entries: 0, warnings: [`cordis.patch.yml: ${error?.message ?? error}`] }
  }

  const owners = options?.owners instanceof Map ? options.owners : new Map()
  const bundleNames = new Set(options?.bundleNames ?? [])
  const byFile = new Map()
  const redactedAll = []
  let entryCount = 0

  for (const entry of Array.isArray(parsed) ? parsed : []) {
    if (entry === null || typeof entry !== 'object') continue
    // Normalize both shapes into the list of (id, name) the entry declares.
    const declarations = Array.isArray(entry.insert)
      ? entry.insert.filter((child) => child !== null && typeof child === 'object' && typeof child.id === 'string')
      : typeof entry.id === 'string' ? [entry] : []
    if (declarations.length === 0) {
      warnings.push('an entry in cordis.patch.yml has neither id nor insert[].id; it was skipped')
      continue
    }

    for (const declaration of declarations) {
      entryCount++
      // Attribution answers "which bundle declares this entry", not "is the id
      // shaped like a package name". `ui-theme` is declared by the dsh-web-app
      // patch and `dsh-ops/shell` by the dsh-ops patch; neither id is a package,
      // and filing their overrides under `_profile.yml` would hide them.
      //
      // Two fallbacks remain, for entries a bundle mounts without a patch entry
      // of its own: a profile row named `dsh-better-sidebar` belongs to that
      // bundle even if no patch declares the id, and an id that IS a bundle name
      // is its own owner.
      // `dsh-ops/shell` is the legacy component-row id: the bundle that mounts it
      // renamed the row to `dsh-ops`, so the exact id no longer appears anywhere
      // while the prefix still names the owner. Fall back to the longest
      // remaining package-name prefix, which cannot match on its own (`dsh` is not
      // a bundle) because the lookup still requires a bundle to exist.
      const declaredBy = owners.get(declaration.id) ?? ancestorOwner(owners, declaration.id)
      const owner = typeof declaredBy === 'string'
        ? declaredBy
        : typeof declaration.name === 'string' && bundleNames.has(declaration.name)
          ? declaration.name
          : bundleNames.has(declaration.id) ? declaration.id : null
      const file = owner === null ? '_profile.yml' : `${safeFileName(owner)}.yml`
      const out = byFile.get(file) ?? { entries: [], redacted: [], names: new Set() }
      out.entries.push(declaration)
      if (typeof declaration.name === 'string') out.names.add(declaration.name)
      byFile.set(file, out)
    }
  }

  // Redact AFTER attribution, so a blanked value cannot change which file an
  // entry lands in. Redaction walks the config tree only: ids and names are
  // never secret, and blanking them would break the patch.
  const files = new Map()
  for (const [file, bucket] of byFile) {
    const rows = []
    const redacted = []
    for (const declaration of bucket.entries) {
      const clone = { ...declaration }
      if (clone.config !== undefined) {
        const result = redactValue(clone.config, {
          redactSecrets: options?.redactSecrets !== false,
          expandKeys: options?.expandKeys === true,
        })
        clone.config = result.value
        for (const path of result.redacted) redacted.push(path)
      }
      rows.push(clone)
    }
    redactedAll.push(...redacted.map((path) => ({ file, path })))
    const header = [
      `# ${options?.modpack ?? 'modpack'} — exported from profile "${basename(profileDir)}"`,
      '# These entries REPLACE the ones in the reader\'s profile with the same id.',
      ...(redacted.length === 0 ? [] : [`# redacted keys: ${redacted.join(', ')}`]),
    ]
    files.set(file, `${header.join('\n')}\n${serializeYaml(rows)}`)
  }

  return { files, redacted: redactedAll, entries: entryCount, warnings }
}

/**
 * A human-readable summary of exported configs, without their contents.
 *
 * Session-mode agents are told to look here first (docs/v1-06 §2.3): knowing
 * that eleven files exist and two had secrets stripped is usually enough to
 * decide whether any of them need reading.
 */
export function summarizeFragments(files) {
  const rows = []
  for (const [file, text] of files) {
    let entries = 0
    let keyCount = 0
    const ids = []
    try {
      const parsed = parseYamlText(text)
      for (const entry of Array.isArray(parsed) ? parsed : []) {
        if (entry === null || typeof entry !== 'object') continue
        if (typeof entry.id === 'string') { entries++; ids.push(entry.id) }
        if (Array.isArray(entry.insert)) {
          for (const child of entry.insert) {
            if (child !== null && typeof child === 'object' && typeof child.id === 'string') { entries++; ids.push(child.id) }
          }
        }
        keyCount += countKeys(entry.config)
      }
    } catch {
      // A fragment that does not re-parse is reported as zero entries; the
      // finalizer is where that becomes an error.
    }
    rows.push({
      file,
      lines: text.split('\n').length,
      entries,
      configKeys: keyCount,
      ids,
      redacted: (text.match(/^# redacted keys: (.*)$/m)?.[1] ?? '').split(',').filter((part) => part.trim() !== '').map((part) => part.trim()),
    })
  }
  return rows.sort((left, right) => (left.file < right.file ? -1 : 1))
}

/**
 * The owner of an entry whose id is a legacy sub-row of a bundle.
 *
 * `dsh-ops/shell` names a component row that the dsh-ops bundle mounts under its
 * own entry; the bundle's patch only declares `dsh-ops`, so an exact lookup finds
 * nothing. Walking the id's `-`/`/`-separated prefixes and taking the longest one
 * that names a bundle recovers the owner without inventing one.
 *
 * @param owners - `Map<entryId, packageName>`.
 * @param id - the entry id being attributed.
 * @returns the owning package name, or undefined.
 */
function ancestorOwner(owners, id) {
  const parts = id.split(/[/:-]/)
  for (let cut = parts.length - 1; cut > 0; cut--) {
    const prefix = parts.slice(0, cut).join('-')
    const seen = new Set(owners.values())
    if (seen.has(prefix)) return prefix
    for (const [candidate, owner] of owners) {
      if (candidate === prefix) return owner
      if (candidate.startsWith(`${prefix}-`) && owner === prefix) return owner
    }
  }
  return undefined
}

/** Count leaf keys in a config tree, for the summary. */
function countKeys(value) {
  if (value === null || typeof value !== 'object') return 0
  if (Array.isArray(value)) return value.reduce((total, item) => total + countKeys(item), 0)
  let total = 0
  for (const child of Object.values(value)) total += child !== null && typeof child === 'object' ? countKeys(child) : 1
  return total
}

/**
 * Files whose contents mention something that looks like a credential.
 *
 * Best-effort on purpose: only text formats a pack commonly carries are read,
 * only the first 256 KB of each, and the answer is a warning naming the file —
 * never a redacted copy. The point is that the author can see what is about to
 * be published, because a `link:` dependency is a whole development directory
 * and `files` whitelists only exist for npm.
 *
 * @returns warning lines, one per file.
 */
function scanForSecrets(source, files) {
  const warnings = []
  const readable = /\.(m?[jt]s|json|cjs|ya?ml|toml|ini|conf|txt|md|sh|ps1|cfg|env|properties)$/i
  for (const file of files) {
    if (!readable.test(file.path)) continue
    let text
    try {
      const bytes = readFileSync(file.absolute)
      if (bytes.length > 262_144) continue
      text = bytes.toString('utf8')
    } catch {
      continue
    }
    if (looksSecretInText(text) === null) continue
    warnings.push(
      `${file.path} contains something that looks like a credential and WAS archived; `
      + 'check it before publishing the pack',
    )
  }
  return warnings
}

/**
 * Write a bundled tarball for a local-directory dependency.
 *
 * npm's tarball layout puts everything under a top-level `package/` directory;
 * pnpm relies on that, so it is not optional.
 *
 * @returns `{ path, bytes, sha256, files, warnings }` where `path` is relative
 * to the modpack root and uses `./vendor/` form.
 */
export function vendorDirectory(modpackRoot, entry) {
  const source = entry.targetDir ?? entry.target
  if (typeof source !== 'string' || !isDirectory(source)) {
    throw new Error(`${entry.name}: dependency points at ${JSON.stringify(source)}, which is not a directory`)
  }
  const manifest = readJsonMaybe(join(source, 'package.json'))
  if (manifest === null) throw new Error(`${entry.name}: ${source} has no package.json`)
  const scripts = manifest.scripts ?? {}
  const warnings = []
  for (const hook of ['prepare', 'prepack', 'prepublishOnly']) {
    if (typeof scripts[hook] === 'string' && scripts[hook].trim() !== '') {
      warnings.push(`${entry.name}: ${source} declares a "${hook}" script that was NOT run; the tarball may hold unbuilt sources`)
    }
  }

  const version = typeof manifest.version === 'string' ? manifest.version : '0.0.0'
  // One naming rule, shared with the spec the plugins.txt line carries
  // (resolvePluginSpec uses safeFileName too). Two rules here means the pack
  // references a file it did not write, which `modpack_inspect` reports as
  // missing-vendor on the pack's own output.
  const fileName = `${safeFileName(entry.name)}-${version}.tar.gz`
  const vendorDir = join(modpackRoot, 'vendor')
  ensureDir(vendorDir)

  const files = listFiles(source, { skip: VENDOR_SKIP })
  // Credential names are one thing; a token INSIDE a file with an ordinary name
  // is another, and it is the one that actually ships (`?token=` in a config, a
  // key in a JSON blob). This check WARNS and never edits: rewriting a file
  // would break the plugin it belongs to, and a silently altered file is worse
  // than a reported one (docs/v1-10 §5.3, Q9).
  warnings.push(...scanForSecrets(source, files))
  // No synthetic root entry: a ustar member with an empty name is not a valid
  // path, and GNU tar substitutes "." for it on extraction while `tar -tvf`
  // prints a warning. The `package/` prefix on every real member already
  // creates that directory where it is needed.
  const tarEntries = []
  const used = []
  const seen = new Set()
  for (const file of files) {
    let absolute = file.absolute
    if (file.symlink) {
      // A `link:` dependency is how this package got here, so symlinks inside it
      // are the normal case rather than the exception: flatten the ones that
      // stay inside (the archive then needs nothing from this machine) and
      // refuse the ones that escape (archiving their target would ship a file
      // the author never published).
      const resolved = resolveLink(source, file.absolute)
      if (resolved.action === 'skip') {
        warnings.push(`${entry.name}: ${file.path} is a symlink that ${resolved.reason}; not archived`)
        continue
      }
      absolute = resolved.absolute
    }
    if (VENDOR_SKIP_SUFFIX.some((suffix) => file.path.endsWith(suffix))) {
      warnings.push(`${entry.name}: ${file.path} skipped (build artifact or log)`)
      continue
    }
    // A credential file is not "skipped quietly": the reader has to know the
    // pack is missing something they will have to supply themselves.
    if (isSensitivePath(file.path)) {
      warnings.push(
        `${entry.name}: ${file.path} looks like a credential file and was NOT archived; `
        + 'the reader will need to configure it themselves',
      )
      continue
    }
    // Two paths can name one file once a symlink is flattened into the member
    // that resolves it; the archive keeps the first and reports the duplicate
    // rather than writing the same bytes twice under two names.
    if (seen.has(file.path)) continue
    seen.add(file.path)
    let bytes
    try {
      bytes = readFileSync(absolute)
    } catch (error) {
      warnings.push(`${entry.name}: ${file.path} could not be read (${error?.message ?? error})`)
      continue
    }
    tarEntries.push({ path: `package/${file.path}`, content: bytes, mtime: FIXED_MTIME })
    used.push(file.path)
  }

  const tar = createTar(tarEntries)
  const gzipped = gzipSync(tar)
  const target = join(vendorDir, fileName)
  writeAtomic(target, gzipped)
  return {
    path: `./vendor/${fileName}`,
    absolute: target,
    bytes: gzipped.length,
    sha256: sha256(gzipped),
    files: used.length,
    warnings,
    version,
  }
}

/**
 * Resolve a bundle's directory, preferring a `file:`/`link:` dependency's target.
 *
 * A linked dependency points at a directory on *this* machine, and that is the
 * authority: `node_modules/<name>` is whatever the package manager last put
 * there, which for a `link:` is the same place but for a half-finished
 * `pnpm add` is not. The installed copy is the fallback, not the first answer.
 *
 * @param profileDir - the profile the bundle is listed in.
 * @param name - the bundle's package name.
 * @param shape - `classifyDependency` result, or null when there is no dependency.
 * @param options - `{ anchor }`.
 * @returns `{ dir, manifest, bundle }` or null.
 */
function resolveBundle(profileDir, name, shape, options) {
  if (shape !== null && (shape.kind === 'link' || shape.kind === 'file' || shape.kind === 'path' || shape.kind === 'portal')) {
    const target = typeof shape.target === 'string' ? resolve(profileDir, shape.target) : null
    const manifest = target === null ? null : readJsonMaybe(join(target, 'package.json'))
    if (manifest !== null) {
      return { dir: target, manifest, bundle: manifest.dsh?.bundle ?? undefined }
    }
  }
  return readBundleOf(profileDir, name, { anchor: options?.anchor })
}

/**
 * The modpack's own identity file.
 *
 * @param options.name - machine name; also the profile name an installer creates.
 * @param options.entries - resolved plugin rows, for `counts`.
 * @param options.platforms - modpack platform ids.
 * @param options.counts - `{ plugins, configured, vendored, postInstall }`.
 */
export function buildMetadata(options) {
  const dshVersion = options.dshVersion
  const createdAt = options.createdAt ?? nowIso()
  return {
    schemaVersion: 1,
    name: options.name,
    displayName: options.displayName ?? options.name,
    author: options.author,
    // `authors` mirrors the required `author`; a null here would write a
    // metadata.json that its own validator rejects (docs/v1-05 V2).
    authors: options.authors ?? [options.author],
    ...(options.repo === undefined || options.repo === null ? {} : { repo: options.repo }),
    version: options.version ?? '1.0.0',
    description: options.description,
    ...(options.license === undefined || options.license === null ? {} : { license: options.license }),
    ...(options.icon === undefined || options.icon === null ? {} : { icon: options.icon }),
    dsh: {
      version: dshRangeOf(dshVersion),
      built: options.builtDshVersion ?? dshVersion,
      ...(options.profile === undefined ? {} : { profile: options.profile }),
    },
    platforms: options.platforms,
    publishedFrom: options.publishedFrom ?? platformOf(),
    createdAt,
    updatedAt: options.updatedAt ?? createdAt,
    ...(options.variables === undefined || Object.keys(options.variables).length === 0 ? {} : { variables: options.variables }),
    // Only present when a local directory was resolved: an author reading the
    // pack needs to know whether a plugin arrived as a published release or as
    // a tarball of someone's working tree, and the tarball itself cannot say
    // (docs/v1-10 §5.4). Optional, so a pack with no link dependency is byte
    // identical to what 0.2.0 wrote.
    ...(Array.isArray(options.links) && options.links.length === 0 ? {} : options.links === undefined ? {} : { linkResolutions: options.links }),
    counts: options.counts ?? { plugins: 0, configured: 0, vendored: 0, postInstall: 0 },
  }
}

/**
 * The `dsh.version` range for a DSH release (docs/v1-05 §3.1).
 *
 * A prerelease gets a `-0` lower bound so string-only tools that do not pass
 * `includePrerelease` still accept the version the pack was built on. The upper
 * bound follows the 0.x convention DSH still uses: `0.2.3` → `<0.3.0`, because
 * semver treats every 0.x bump as potentially breaking.
 */
export function dshRangeOf(version) {
  if (typeof version !== 'string' || version.trim() === '') return '>=0.0.0-0 <1.0.0'
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(version.trim())
  if (match === null) return `>=${version} <${Number.MAX_SAFE_INTEGER}.0.0`
  const major = Number(match[1])
  const minor = Number(match[2])
  const prerelease = match[4] !== undefined
  const lower = prerelease ? `${major}.${minor}.${match[3]}-0` : `${major}.${minor}.${match[3]}`
  // 0.x: the next minor is the next breaking line. 1+: the next major is.
  const upper = major === 0 ? `0.${minor + 1}.0` : `${major + 1}.0.0`
  return `>=${lower} <${upper}`
}

/**
 * Infer the platforms a modpack can run on (docs/v1-05 §4.1).
 *
 * A bundle that declares no `platforms` runs anywhere, so the union of all
 * declared platform lists is only meaningful when EVERY bundle declares one.
 * Otherwise the answer is "unknown", and the honest output is the packing
 * machine's platform plus a warning.
 *
 * @returns `{ platforms, inferred, warnings }`.
 */
export function inferPlatforms(profileDir, entries) {
  const warnings = []
  const declared = []
  let unknown = false
  for (const entry of entries) {
    const dir = installedPackageDir(profileDir, entry.name)
    const manifest = dir === null ? null : readJsonMaybe(join(dir, 'package.json'))
    const platforms = manifest?.dsh?.bundle?.platforms
    if (!Array.isArray(platforms) || platforms.length === 0) { unknown = true; continue }
    declared.push(...platforms.map((value) => String(value)))
  }
  const publishedFrom = platformOf()
  if (unknown || declared.length === 0) {
    warnings.push('platform range cannot be inferred from the bundles; declaring only the packing machine\'s platform')
    return { platforms: [publishedFrom], inferred: false, warnings }
  }
  // DSH's platform vocabulary has no arch, so widen each declared OS to the
  // packing machine's arch and note the assumption.
  const widened = new Set(declared.map((value) => (isPlatformId(value) ? value : `${value}-${process.arch}`)))
  widened.add(publishedFrom)
  warnings.push('bundle platforms name an OS only; the packing machine\'s architecture was assumed')
  return { platforms: [...widened].sort(), inferred: true, warnings }
}

/**
 * The post-install skeleton.
 *
 * Generated even when nothing is known, because a skeleton with the right
 * shebang, environment contract and exit convention is what makes an author
 * actually fill it in (docs/v1-06 §8). No steps are invented.
 */
export function postInstallSkeleton(platform, modpackName) {
  const shell = platform.startsWith('windows')
  if (shell) {
    return [
      '# dsh-modpack post-install script',
      `# modpack: ${modpackName}`,
      '# Runs once after the modpack is installed, if the user asks for it.',
      '# It is NEVER executed automatically: dsh-modpack prints this path and stops.',
      '#',
      '# Contract:',
      '#   - exit 0 on success; any other code aborts the install report (files stay).',
      '#   - every entry of metadata.json "variables" is exported as an environment',
      '#     variable, plus DSHMODPACK_NAME / DSHMODPACK_VERSION / DSHMODPACK_ROOT.',
      '#   - it runs with the modpack root as the working directory.',
      '$ErrorActionPreference = \'Stop\'',
      '',
      '# TODO: write the actual steps here.',
      '',
      'exit 0',
      '',
    ].join('\n')
  }
  return [
    '#!/usr/bin/env bash',
    '# dsh-modpack post-install script',
    `# modpack: ${modpackName}`,
    '# Runs once after the modpack is installed, if the user asks for it.',
    '# It is NEVER executed automatically: dsh-modpack prints this path and stops.',
    '#',
    '# Contract:',
    '#   - exit 0 on success; any other code aborts the install report (files stay).',
    '#   - every entry of metadata.json "variables" is exported as an environment',
    '#     variable, plus DSHMODPACK_NAME / DSHMODPACK_VERSION / DSHMODPACK_ROOT.',
    '#   - it runs with the modpack root as the working directory.',
    'set -euo pipefail',
    '',
    '# TODO: write the actual steps here.',
    '',
    'exit 0',
    '',
  ].join('\n')
}

/** The post-install file name for a platform: `<os>-<arch>` (docs/v1-04). */
export function postInstallName(platform) {
  return platform.startsWith('windows') ? `install-${platform}.ps1` : `install-${platform}.sh`
}

/**
 * The first post-install script for a platform, by the docs/v1-04 §3 ladder:
 * `<os>-<arch>`, then `<os>`, then `<arch>`, then `all` — first match only,
 * never stacked. Returns `null` at level 5 (nothing matches: skip silently).
 * @param names - file names found in a pack's `post-install/` directory.
 * @param platform - `<os>-<arch>` of the running machine, e.g. `linux-x64`.
 * @returns `{ file, level, ambiguity }` — `ambiguity` marks the docs' warning
 *   case where both the os-arch and the os-level script exist and only the
 *   first is used.
 */
export function matchPostInstall(names, platform) {
  const list = names instanceof Set ? names : new Set(names)
  const [os, arch = ''] = String(platform).split('-')
  const ext = os === 'windows' ? 'ps1' : 'sh'
  const ladder = [`${os}-${arch}`, os, arch, 'all'].filter((key) => key !== '')
  for (let level = 0; level < ladder.length; level += 1) {
    const file = `install-${ladder[level]}.${ext}`
    if (list.has(file)) {
      const ambiguity = level === 0 && ladder.length > 1 && list.has(`install-${ladder[1]}.${ext}`)
      return { file, level: level + 1, ambiguity }
    }
  }
  return null
}

/** The README an exported modpack ships with (docs/v1-06 §9). */
export function renderReadme(metadata, extras) {
  const plugins = extras?.plugins ?? []
  const redacted = extras?.redacted ?? []
  const postInstall = extras?.postInstall ?? null
  const lines = [
    `# ${metadata.displayName}`,
    '',
    metadata.description,
    '',
    `- **DSH version**: \`${metadata.dsh.version}\` (built on \`${metadata.dsh.built}\`)`,
    `- **Platforms**: ${metadata.platforms.join(', ')}`,
    `- **Plugins**: ${metadata.counts?.plugins ?? plugins.length}`,
    '',
    '## Install',
    '',
    'Through DSH (recommended):',
    '',
    '```text',
    `modpack_install root=<path to this directory>`,
    '```',
    '',
    'Into a throwaway profile:',
    '',
    '```text',
    `modpack_install root=<path> profile=<name>`,
    '```',
    '',
    '## Plugin list',
    '',
    'See `plugins.txt`. Every line is `<spec>  # <version this pack was built with>`.',
    '',
    ...plugins.length === 0 ? [] : [
      '| plugin | version |',
      '| --- | --- |',
      ...plugins.map((row) => `| \`${row.spec}\` | \`${row.pin || 'any'}\` |`),
      '',
    ],
    ...redacted.length === 0 ? [] : [
      '## Configuration you must fill in',
      '',
      'These values were stripped while packing because they looked secret:',
      '',
      ...redacted.map((row) => `- \`${row.file}\` → \`${row.path}\``),
      '',
    ],
    ...(postInstall === null ? [] : [
      '## After installing',
      '',
      'See `post-install/`. The script is never run automatically — read it first, then run it by hand.',
      '',
    ]),
    '## What this pack does not contain',
    '',
    'A modpack is a plugin manifest plus the configuration you changed — never user data. Profile runtime state is not included: memory databases (`~/.mnemon`), session history, connector stores, global todos and similar files all stay on the machine that was packed. Secrets found in config patches are stripped, not archived; the redacted keys are listed above when present.',
    '',
    'To carry user data to another machine, copy it by hand (for example `tar -czf mnemon-data.tar.gz -C ~ .mnemon`) and unpack it there. Do not commit user data into this repository.',
    '',
    '## License',
    '',
    metadata.license === undefined ? 'Not declared.' : metadata.license,
    '',
  ]
  return lines.join('\n')
}

/** The `.gitignore` an exported modpack ships with. */
export function renderGitignore() {
  return [
    '# dsh-modpack work directory: scratch space, backups and session state',
    '.dsh-modpack-tmp/',
    '',
    '# Editor and OS noise',
    '*.swp',
    '.DS_Store',
    'Thumbs.db',
    '',
  ].join('\n')
}

/**
 * Check that a directory is safe to pack into (docs/v1-06 §10).
 *
 * @returns `{ ok, reason, existing }` — `reason` is a stable code the tool
 * reports verbatim.
 */
export function checkTarget(modpackRoot, name) {
  if (!isDirectory(modpackRoot)) {
    return isFile(modpackRoot)
      ? { ok: false, reason: 'not-a-directory' }
      : { ok: true, reason: null, existing: null }
  }
  const entries = listFiles(modpackRoot, { skip: ['.git', '.dsh-modpack-tmp'] })
  const metadata = readJsonMaybe(join(modpackRoot, 'metadata.json'))
  if (metadata === null) {
    if (entries.length === 0) return { ok: true, reason: null, existing: null }
    return { ok: false, reason: 'not-empty' }
  }
  if (typeof metadata.name === 'string' && name !== undefined && metadata.name !== name) {
    return { ok: false, reason: 'name-mismatch', existing: metadata }
  }
  return { ok: true, reason: null, existing: metadata }
}

/**
 * Move an existing modpack aside before overwriting it.
 * @returns the backup directory, relative to the modpack root's parent.
 */
export function backupExisting(modpackRoot) {
  const stamp = nowIso().replace(/[:.]/g, '-')
  const backup = join(modpackRoot, '.dsh-modpack-tmp', `backup-${stamp}`)
  ensureDir(backup)
  for (const name of ['metadata.json', 'plugins.txt', 'README.md', '.gitignore']) {
    const source = join(modpackRoot, name)
    if (isFile(source)) copyInto(source, join(backup, name))
  }
  for (const name of ['cordis-patch', 'post-install', 'vendor']) {
    const source = join(modpackRoot, name)
    if (!isDirectory(source)) continue
    for (const file of listFiles(source)) {
      copyInto(file.absolute, join(backup, name, file.path))
    }
  }
  return { backup, removed: false }
}

/**
 * Write the whole modpack.
 *
 * @param options.root - the modpack directory (created when missing).
 * @param options.name - machine name.
 * @param options.rows - resolved plugin rows, in install order.
 * @param options.files - `Map<filename, text>` for `cordis-patch/`.
 * @param options.metadata - the object from `buildMetadata`.
 * @param options.vendored - results of `vendorDirectory`, for `counts`.
 * @param options.postInstall - `{ platform, content }` or null.
 * @returns `{ written, root, warnings }`.
 */
export function writeModpack(options) {
  const root = options.root
  ensureDir(root)
  const written = []
  const warnings = [...(options.warnings ?? [])]

  writeJsonAtomic(join(root, 'metadata.json'), options.metadata)
  written.push('metadata.json')

  writeAtomic(join(root, 'plugins.txt'), renderPluginsTxt(options.rows, {
    modpack: options.name,
    dshVersion: options.dshVersion,
  }))
  written.push('plugins.txt')

  if (options.files instanceof Map && options.files.size > 0) {
    const dir = join(root, 'cordis-patch')
    ensureDir(dir)
    for (const [file, text] of options.files) {
      writeAtomic(join(dir, file), text)
      written.push(`cordis-patch/${file}`)
    }
  }

  if (options.postInstall !== undefined && options.postInstall !== null) {
    const dir = join(root, 'post-install')
    ensureDir(dir)
    const file = postInstallName(options.postInstall.platform)
    const path = join(dir, file)
    writeAtomic(path, options.postInstall.content)
    // Executable for the shell variant; the PowerShell one needs no mode bit.
    if (!file.endsWith('.ps1')) chmodSync(path, 0o755)
    written.push(`post-install/${file}`)
  }

  writeAtomic(join(root, 'README.md'), renderReadme(options.metadata, {
    plugins: options.rows,
    redacted: options.redacted ?? [],
    // Rendered so the README can tell the truth about post-install: a pack
    // without one must not point readers at a directory that does not exist
    // (a cleanroom reader once read that as "the script is a skeleton").
    postInstall: options.postInstall ?? null,
  }))
  written.push('README.md')

  writeAtomic(join(root, '.gitignore'), renderGitignore())
  written.push('.gitignore')

  // A re-pack reuses the target directory (docs/v1-06 §10): the backup keeps
  // the old pack recoverable, but `vendor/` would keep tarballs the new
  // manifest no longer references — an installer following plugins.txt never
  // touches them, so stale versions only confuse the next reader. Remove
  // what the new rows do not name; non-tarball files are not ours to touch.
  if (isDirectory(join(root, 'vendor')) && Array.isArray(options.rows)) {
    const vendorDir = join(root, 'vendor')
    const referenced = new Set()
    for (const row of options.rows) {
      if (typeof row?.spec === 'string' && row.spec.startsWith('./vendor/')) {
        // file.path from listFiles() is relative to vendor/, so strip the
        // `./vendor/` prefix — comparing the raw spec here would delete
        // every referenced tarball too (caught by the re-pack test).
        referenced.add(row.spec.replace(/^\.\/vendor\//, ''))
      }
    }
    for (const file of listFiles(vendorDir)) {
      if (referenced.has(file.path) || !file.path.endsWith('.tar.gz')) continue
      try {
        rmSync(file.absolute, { force: true })
        warnings.push({ code: 'stale-vendor-removed', path: `vendor/${file.path}` })
      } catch (error) {
        warnings.push({ code: 'stale-vendor-unremovable', path: `vendor/${file.path}`, reason: String(error?.message ?? error) })
      }
    }
  }

  return { written, root, warnings }
}

/**
 * The final self-check (docs/v1-01 §7 V1–V7, docs/v1-06 §11 `finalize`).
 *
 * Runs against what is ON DISK, not against the in-memory plan, so a half-
 * written pack is caught rather than reported as fine.
 *
 * @returns `{ errors, warnings, ok }` with stable codes.
 */
export function finalizeCheck(root) {
  const errors = []
  const warnings = []

  const metadata = readJsonMaybe(join(root, 'metadata.json'))
  if (metadata === null) errors.push({ code: 'missing-metadata', path: 'metadata.json' })
  else {
    if (metadata.schemaVersion !== 1) errors.push({ code: 'unsupported-schema', path: 'metadata.json' })
    if (typeof metadata.name !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(metadata.name)) {
      errors.push({ code: 'bad-name', path: 'metadata.json' })
    }
    if (typeof metadata.version !== 'string' || !isValid(metadata.version)) errors.push({ code: 'bad-version', path: 'metadata.json' })
    if (typeof metadata['dsh']?.version !== 'string' || metadata['dsh'].version.trim() === '') {
      errors.push({ code: 'bad-dsh-range', path: 'metadata.json' })
    }
    if (!Array.isArray(metadata.platforms) || metadata.platforms.length === 0
      || !metadata.platforms.every((value) => isPlatformId(value))) {
      errors.push({ code: 'bad-platforms', path: 'metadata.json' })
    }
  }

  const pluginsText = readTextMaybe(join(root, 'plugins.txt'))
  if (pluginsText === null) errors.push({ code: 'missing-plugins-txt', path: 'plugins.txt' })
  else {
    const seen = new Map()
    for (const [index, raw] of pluginsText.split('\n').entries()) {
      const line = raw.replace(/\r$/, '').trim()
      if (line === '' || line.startsWith('#')) continue
      // Validate through the SHARED parser, not a local regex: the manifest
      // grammar lives in lib/plugins-txt.js (H3 — the pin is the LAST
      // whitespace-preceded '#'), and its registry branch deliberately accepts
      // a range with spaces (`pkg@>=1.0.0 <2.0.0` — npm accepts it, the
      // packer writes it, and DSH's own engines ranges have the same shape).
      // The hand-rolled lazy regex here flagged exactly those lines as
      // spec-has-space while modpack_inspect, which parses through the shared
      // reader, accepted the same file — one manifest, two verdicts.
      let parsed
      try {
        parsed = parsePluginLine(raw, index + 1)
      } catch (error) {
        errors.push({ code: 'bad-plugin-line', path: 'plugins.txt', line: index + 1, reason: error?.message ?? String(error) })
        continue
      }
      const { kind, spec, pin } = parsed
      if (spec === '') { errors.push({ code: 'empty-spec', path: 'plugins.txt', line: index + 1 }); continue }
      // Whitespace is only legitimate inside a registry range. In a path, git
      // or tarball spec it means the line was mis-split rather than written.
      if (/\s/.test(spec) && kind !== 'registry') {
        errors.push({ code: 'spec-has-space', path: 'plugins.txt', line: index + 1, spec })
      }
      if (pin !== undefined && !isValid(pin)) { errors.push({ code: 'bad-version', path: 'plugins.txt', line: index + 1, pin }) }
      // A `./vendor/*.tar.gz` spec names no package: the name lives inside the
      // archive and reading it means ungzipping every tarball in a check that is
      // supposed to be cheap. Dedup therefore keys on the SPEC here, which is
      // still a real invariant — two identical specs really are a duplicate —
      // and package-level uniqueness is covered for every other shape.
      // Keying on `packageNameOf` (null for a vendor row) collapsed all vendor
      // lines onto one key and reported the pack's own output as a duplicate.
      // Registry rows dedup on the package name; git rows on the repo name
      // (packageNameOf's git branch). Path, tarball-URL and vendor rows name a
      // FILE, not a package — packageNameOf honestly answers null for them,
      // and finalize treated every null outside ./vendor/ as unparsable-spec,
      // so a pack could not pass its own check the moment one plugin was
      // installed from a release URL (dsh-cross-workspace). File-shaped specs
      // dedup on the spec itself, same rule as vendor rows.
      const key = kind === 'registry' || kind === 'git' ? packageNameOf(spec) : spec
      if (key === null || key === undefined) {
        errors.push({ code: 'unparsable-spec', path: 'plugins.txt', line: index + 1, spec })
        continue
      }
      if (seen.has(key)) {
        errors.push({ code: 'duplicate-plugin', path: 'plugins.txt', line: index + 1, name: key, also: seen.get(key) })
      } else {
        seen.set(key, index + 1)
      }
      if (spec.startsWith('./vendor/')) {
        const relative = spec.replace(/^\.\//, '')
        if (!isFile(join(root, relative))) {
          errors.push({ code: 'missing-vendor', path: 'plugins.txt', line: index + 1, spec })
        }
      }
    }
  }

  const patchDir = join(root, 'cordis-patch')
  if (isDirectory(patchDir)) {
    const ids = new Map()
    for (const file of listFiles(patchDir)) {
      const text = readTextMaybe(file.absolute) ?? ''
      let parsed
      try {
        parsed = parseYamlText(text)
      } catch (error) {
        errors.push({ code: 'bad-patch-yaml', path: `cordis-patch/${file.path}`, reason: String(error?.message ?? error) })
        continue
      }
      if (!Array.isArray(parsed)) {
        errors.push({ code: 'bad-patch-shape', path: `cordis-patch/${file.path}` })
        continue
      }
      for (const entry of parsed) {
        if (entry === null || typeof entry !== 'object') { errors.push({ code: 'bad-entry', path: `cordis-patch/${file.path}` }); continue }
        const declarations = Array.isArray(entry.insert)
          ? entry.insert.filter((child) => child !== null && typeof child === 'object')
          : [entry]
        for (const declaration of declarations) {
          if (typeof declaration.id !== 'string') {
            errors.push({ code: 'bad-entry', path: `cordis-patch/${file.path}`, reason: 'entry has no id' })
            continue
          }
          if (declaration.name !== undefined && typeof declaration.name !== 'string') {
            errors.push({ code: 'bad-entry', path: `cordis-patch/${file.path}`, reason: `${declaration.id}: name is not a string` })
          }
          const previous = ids.get(declaration.id)
          if (previous !== undefined) {
            errors.push({ code: 'duplicate-entry', path: `cordis-patch/${file.path}`, id: declaration.id, also: previous })
          } else {
            ids.set(declaration.id, `cordis-patch/${file.path}`)
          }
        }
      }
      const declared = /^# redacted keys: (.*)$/m.exec(text)
      if (declared !== null) {
        for (const key of declared[1].split(',').map((part) => part.trim()).filter((part) => part !== '')) {
          if (!text.includes(key.split('.').pop())) {
            warnings.push({ code: 'stale-redaction', path: `cordis-patch/${file.path}`, key })
          }
        }
      }
    }
  }

  const readme = readTextMaybe(join(root, 'README.md'))
  if (readme === null) warnings.push({ code: 'missing-readme', path: 'README.md' })

  return { ok: errors.length === 0, errors, warnings }
}
