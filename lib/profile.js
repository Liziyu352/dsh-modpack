/**
 * Reading a profile — the packer's only source of truth about "this machine's
 * environment".
 *
 * Everything here is read-only by design: the packer never edits the profile it
 * exports from, so a failed export cannot damage the environment it describes.
 * The installer's writes live in `profile-writer.js`, which imports this module
 * but nothing here imports back (docs/v1-09 §3).
 */
import { dirname, join, resolve } from 'node:path'
import { isDirectory, isFile, readJsonMaybe, readTextMaybe } from './fsx.js'

/**
 * Packages DSH itself provides to every profile.
 *
 * A modpack lists what the USER added. These arrive with DSH and are already on
 * the user's disk, so exporting them would pin a modpack to one DSH release and
 * duplicate work the installer does not need to do (docs/v1-06 §2.1).
 */
export const DSH_PROVIDED_PREFIX = '@deepseek-ai/'

/** Bundles DSH always composes into a profile, regardless of the profile manifest. */
export const DSH_BASE_BUNDLES = new Set([
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
])

/** True when a package is supplied by the DSH installation rather than the user. */
export function isDshProvided(name) {
  return name.startsWith(DSH_PROVIDED_PREFIX) || DSH_BASE_BUNDLES.has(name)
}

/**
 * The profile manifest, or `null` when the directory carries no `package.json`.
 * @returns `{ raw, dependencies, bundles }` with `dependencies` as a
 * `Map<string, string>` of name → spec, preserving file order.
 */
export function readProfileManifest(dir) {
  const manifest = readJsonMaybe(join(dir, 'package.json'))
  if (manifest === null) return null
  const dependencies = new Map()
  for (const [name, spec] of Object.entries(manifest.dependencies ?? {})) {
    if (typeof spec === 'string') dependencies.set(name, spec)
  }
  const bundles = Array.isArray(manifest.dsh?.profile?.bundles)
    ? manifest.dsh.profile.bundles.filter((name) => typeof name === 'string')
    : []
  return { raw: manifest, dependencies, bundles }
}

/** Where a profile keeps its layer file. */
export function patchPathOf(dir) {
  return join(dir, 'cordis.patch.yml')
}

/** The profile's patch text, or `''` when it has none. */
export function readProfilePatch(dir) {
  return readTextMaybe(patchPathOf(dir)) ?? ''
}

/**
 * Whether a directory looks like a loadable DSH profile: it has a
 * `package.json` and that manifest names the profile's bundles.
 */
export function isProfileDirectory(dir) {
  if (!isDirectory(dir)) return false
  const manifest = readJsonMaybe(join(dir, 'package.json'))
  if (manifest === null) return false
  return Array.isArray(manifest.dsh?.profile?.bundles)
}

/**
 * Classify one dependency spec the way a modpack must.
 *
 * npm normalizes several forms; the packer needs to know which of them it can
 * carry as text (`registry`, `git`, `tarball`, `url`) and which point at the
 * machine it is exported from (`link`, `file`).
 *
 * @returns `{ kind, target? }` where `target` is the part after the protocol for
 * git/path specs.
 */
export function classifyDependency(spec) {
  const text = String(spec ?? '').trim()
  if (text === '') return { kind: 'invalid' }
  if (text.startsWith('link:') || text.startsWith('portal:')) {
    return { kind: 'link', target: text.slice(text.indexOf(':') + 1) }
  }
  if (text.startsWith('file:')) {
    const target = text.slice(5)
    return { kind: 'file', target }
  }
  if (/^git\+|^github:|^gitlab:|^bitbucket:|^gist:/.test(text)) {
    const hasFragment = text.includes('#')
    return { kind: 'git', target: text, commit: hasFragment ? text.slice(text.lastIndexOf('#') + 1) : undefined }
  }
  if (/^(https?|ssh):\/\//.test(text)) {
    // A URL dependency is a tarball unless it ends in a git-ish suffix.
    if (/\.(tgz|tar\.gz|tar)(#.*)?$/i.test(text)) return { kind: 'tarball', target: text }
    return { kind: 'url', target: text }
  }
  if (/^git@[^:]+:/.test(text)) {
    const index = text.lastIndexOf('#')
    return { kind: 'git', target: text, commit: index === -1 ? undefined : text.slice(index + 1) }
  }
  if (/^workspace:/.test(text)) return { kind: 'workspace', target: text.slice(10) }
  if (/^(\.{0,2}\/|\/|[A-Za-z]:[\\/])/.test(text)) return { kind: 'path', target: text }
  return { kind: 'registry', target: text }
}

/**
 * Every user-installed package of a profile, in manifest order.
 *
 * `bundles` names what to compose; `dependencies` names what to install. A
 * package present in `bundles` but absent from `dependencies` is DSH-provided
 * and is skipped. A dependency that is not a bundle is still exported — the
 * user installed it deliberately and a plugin may import it — but it is
 * reported separately so the modpack README can say so.
 *
 * @returns `{ plugins, nonBundles, builtinBundles }`.
 */
export function listUserPackages(dir) {
  const manifest = readProfileManifest(dir)
  if (manifest === null) throw new Error(`not a profile: ${dir} has no package.json`)
  const bundleSet = new Set(manifest.bundles)
  const plugins = []
  const nonBundles = []
  const builtinBundles = []

  for (const [name, spec] of manifest.dependencies) {
    const classified = classifyDependency(spec)
    const row = { name, spec, ...classified, isBundle: bundleSet.has(name) }
    if (isDshProvided(name)) {
      builtinBundles.push({ name, spec, ...classified })
      continue
    }
    if (row.isBundle) plugins.push(row)
    else nonBundles.push(row)
  }

  // A bundle the profile composes but has no dependency entry for is DSH-provided
  // (the base bundles); record it for the report rather than inventing a version.
  for (const name of manifest.bundles) {
    if (manifest.dependencies.has(name)) continue
    if (!builtinBundles.some((row) => row.name === name)) builtinBundles.push({ name, spec: undefined, kind: 'installation' })
  }

  return { plugins, nonBundles, builtinBundles, manifest }
}

/** Where a profile's installed copy of `name` lives. */
export function installedPackageDir(dir, name) {
  return join(dir, 'node_modules', ...name.split('/'))
}

/** Read one installed package's manifest, or `null`. */
export function readInstalledManifest(dir, name) {
  const path = join(installedPackageDir(dir, name), 'package.json')
  if (!isFile(path)) return null
  return readJsonMaybe(path)
}

/**
 * The exact installed version of a package.
 *
 * `package.json` records the RANGE; the version actually on disk is the one a
 * modpack must pin, so this reads the installed manifest when it can and falls
 * back to the profile manifest's own spec only when the package is not on disk.
 */
export function installedVersion(dir, name, spec) {
  const manifest = readInstalledManifest(dir, name)
  if (manifest !== null && typeof manifest.version === 'string') return manifest.version
  // `file:`/`link:` specs store the version verbatim; a registry range does not.
  const plain = /^\d+\.\d+\.\d+(?:[-+].*)?$/.exec(String(spec ?? '').trim())
  return plain === null ? null : plain[0]
}

/** Which DSH version a profile was built against, from its recorded anchor. */
export function dshVersionOf(dir) {
  // The profile's own resolution of @deepseek-ai/dsh-app-boot names the DSH
  // release the profile runs, and it is the same file getDshRuntimeVersion()
  // reads inside the Host process.
  const manifest = readJsonMaybe(join(dir, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'package.json'))
  if (manifest !== null && typeof manifest.version === 'string') return manifest.version
  return null
}

/**
 * Resolve a package the profile does NOT depend on, by walking up from a
 * starting directory looking for `node_modules/<name>/package.json`.
 *
 * This is how the packer finds a bundle the DSH installation provides (the
 * profile has no dependency entry for `@deepseek-ai/dsh-experimental-…`), and
 * how it finds the DSH release a profile runs even when the profile itself
 * carries no copy of app-boot. Walking up rather than importing keeps this
 * module free of DSH runtime imports (decision D1).
 *
 * @param startDir - absolute directory to search from.
 * @param name - package name.
 * @param options.stopAt - stop after this directory (inclusive); default `/`.
 * @returns the package's absolute directory, or null.
 */
export function resolveFromAncestors(startDir, name, options) {
  const stopAt = options?.stopAt ?? null
  let current = resolve(startDir)
  for (;;) {
    const candidate = join(current, 'node_modules', ...name.split('/'))
    if (isFile(join(candidate, 'package.json'))) return candidate
    if (stopAt !== null && current === resolve(stopAt)) return null
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/**
 * The DSH version, preferring the Profile's own resolution and falling back to
 * whatever the process itself is running.
 *
 * @param profileDir - the profile being read.
 * @param runtimeVersion - the Host's own version, when it has one.
 */
export function detectDshVersion(profileDir, runtimeVersion, options) {
  const own = dshVersionOf(profileDir)
  if (own !== null) return own
  if (typeof runtimeVersion === 'string' && runtimeVersion.trim() !== '') return runtimeVersion.trim()
  // The installation anchor is the ONLY way to find the version in a source
  // checkout: the running `dsh` lives in `apps/cli/`, whose node_modules holds
  // `@deepseek-ai/dsh-app-boot`, and that directory is not an ancestor of the
  // profile (measured: ancestor walk from the profile returns null).
  const anchor = options?.anchor
  if (typeof anchor === 'string' && anchor !== '') {
    const found = packageDirFor(profileDir, '@deepseek-ai/dsh-app-boot', { anchor })
    const manifest = found === null ? null : readJsonMaybe(join(found, 'package.json'))
    if (typeof manifest?.version === 'string') return manifest.version
  }
  const found = resolveFromAncestors(profileDir, '@deepseek-ai/dsh-app-boot')
  if (found === null) return null
  const manifest = readJsonMaybe(join(found, 'package.json'))
  return typeof manifest?.version === 'string' ? manifest.version : null
}

/**
 * The installed copy of a package for reading its bundle declaration, without
 * requiring it to be a profile dependency.
 *
 * Mirrors DSH's own `resolveBundleDir` order — installation anchor FIRST, then
 * the profile — because that order is the contract that an in-box bundle always
 * comes from the same installation as the running dsh, never from a
 * profile-local copy.
 *
 * @param profileDir - absolute profile directory.
 * @param name - package name.
 * @param options.anchor - absolute path of a file inside the dsh app package
 * (its `package.json`), as `profileContext.installAnchor` supplies.
 * @returns the package directory, or null.
 */
export function packageDirFor(profileDir, name, options) {
  const anchor = options?.anchor
  if (typeof anchor === 'string' && anchor !== '') {
    // `node_modules` is a sibling of the app package inside the installation;
    // walking up from the anchor is what DSH's packageDirFromAnchor does.
    const fromAnchor = resolveFromAncestors(dirname(anchor), name)
    if (fromAnchor !== null) return fromAnchor
  }
  const own = installedPackageDir(profileDir, name)
  if (isFile(join(own, 'package.json'))) return own
  return resolveFromAncestors(profileDir, name)
}

/**
 * The bundle declaration of a package, read from wherever it resolves.
 *
 * @returns `{ dir, manifest, bundle }` or null when the package is not found.
 */
export function readBundleOf(profileDir, name, options) {
  const dir = packageDirFor(profileDir, name, options)
  if (dir === null) return null
  const manifest = readJsonMaybe(join(dir, 'package.json'))
  if (manifest === null) return null
  return { dir, manifest, bundle: manifest.dsh?.bundle }
}
