/**
 * Reading the EFFECTIVE configuration of a plugin.
 *
 * A plugin's config has three layers, applied in this order:
 *
 *   1. the bundle's own `cordis.patch.yml` (`insert: [{ id, config }]`)
 *   2. the profile's `cordis.patch.yml` (`- id: <id>` + `config`)
 *   3. the profile's `cordis.patch.yml` again, at a later position
 *
 * DSH replaces the whole `config` object at each layer — it does NOT deep-merge
 * (`vendor/include/src/patch.ts`: "the config replaces the previous one"). So
 * layer 2 having only `{ tools: false }` means every other default is GONE, not
 * "unchanged".
 *
 * The packer must therefore export the profile's own fragment verbatim (which is
 * what a human wrote and what reproduces the behaviour). But a user asking "what
 * is actually in effect?" needs the merge, so this module computes it READ-ONLY
 * for display purposes only — decision D5, docs/v1-03 §4.
 */
import { isFile, readJsonMaybe, readTextMaybe } from './fsx.js'
import { join } from 'node:path'
import { parse as parseYaml } from './yaml.js'

/**
 * Every patch file a bundle declares, in load order.
 *
 * `dsh.bundle.patch` is a string or a LIST (dsh-web-app declares five: the shell
 * plus one per agent preset). Reading only the first loses the preset layers,
 * which is where an entry like `ui-theme` is actually declared.
 */
function readBundlePatches(bundleDir) {
  const manifest = readJsonMaybe(join(bundleDir, 'package.json'))
  if (manifest === null) return []
  const declared = manifest.dsh?.bundle?.patch
  const list = Array.isArray(declared) ? declared : typeof declared === 'string' ? [declared] : []
  const patches = []
  for (const relative of list) {
    if (typeof relative !== 'string' || relative === '') continue
    const path = join(bundleDir, relative)
    if (!isFile(path)) continue
    patches.push({
      path, text: readTextMaybe(path) ?? '', packageName: manifest.name, version: manifest.version,
    })
  }
  return patches
}

/** The first patch file a bundle declares, or null. */
function readBundlePatch(bundleDir) {
  return readBundlePatches(bundleDir)[0] ?? null
}

/**
 * Every entry a patch file declares, flattened.
 *
 * Handles both of Cordis' shapes: `- id: x` (an override of an existing entry)
 * and `- insert: [{ id: x }]` (a new entry). Each returned row carries the
 * `source` so the caller can say which layer it came from.
 *
 * @returns `{ id, name?, config?, disabled?, source }[]`
 */
export function entriesOfPatchText(text, source) {
  if (typeof text !== 'string' || text.trim() === '') return []
  let parsed
  try {
    parsed = parseYaml(text)
  } catch (error) {
    throw new Error(`${source}: ${error?.message ?? error}`)
  }
  const rows = []
  for (const entry of Array.isArray(parsed) ? parsed : []) {
    if (entry === null || typeof entry !== 'object') continue
    if (Array.isArray(entry.insert)) {
      for (const child of entry.insert) pushEntryRow(rows, child, source, true)
      continue
    }
    pushEntryRow(rows, entry, source, false)
  }
  return rows
}

/**
 * Append one entry (and, for a group, its declared children) to `rows`.
 *
 * A `group: true` entry lists its children in `config:` — that is not a config
 * object but a list of entries (dsh-mnemon does this for its whole subtree). The
 * children are separate entries with their own ids, so they must be visible to
 * attribution; keeping them hidden left every `mnemon-*` override homeless.
 *
 * @param rows - the accumulator.
 * @param entry - the parsed entry.
 * @param source - which patch file/layer this came from.
 * @param nested - whether this entry sits inside an `insert` list.
 */
function pushEntryRow(rows, entry, source, nested) {
  if (entry === null || typeof entry !== 'object') return
  if (typeof entry.id === 'string') {
    rows.push({
      id: entry.id,
      name: typeof entry.name === 'string' ? entry.name : undefined,
      config: Array.isArray(entry.config) ? undefined : entry.config,
      disabled: entry.disabled,
      source,
    })
  }
  if (!Array.isArray(entry.config)) return
  for (const child of entry.config) pushEntryRow(rows, child, source, true)
}

/**
 * Every patch layer that applies to a profile, in application order.
 *
 * Order is what makes "the last one wins" meaningful: bundle patches first
 * (in `dsh.profile.bundles` order), then the profile's own patch file.
 *
 * @param options.bundleDirs - `Map<packageName, absoluteDir>` for every bundle
 * the profile composes.
 * @returns `{ layers, warnings }`.
 */
export function patchLayers(profileDir, bundleDirs) {
  const layers = []
  const warnings = []
  for (const [packageName, dir] of bundleDirs ?? []) {
    for (const patch of readBundlePatches(dir)) {
      try {
        layers.push({
          source: `${packageName}@${patch.version ?? '?'}`,
          entries: entriesOfPatchText(patch.text, packageName),
        })
      } catch (error) {
        warnings.push(String(error?.message ?? error))
      }
    }
  }
  const profileText = readTextMaybe(join(profileDir, 'cordis.patch.yml')) ?? ''
  if (profileText.trim() !== '') {
    try {
      layers.push({ source: 'profile', entries: entriesOfPatchText(profileText, 'profile') })
    } catch (error) {
      warnings.push(String(error?.message ?? error))
    }
  }
  return { layers, warnings }
}

/**
 * Which bundle DECLARES each entry id, for config-file attribution.
 *
 * A profile's patch overrides entries it did not define: `ui-theme` lives in
 * the dsh-web-app patch, `dsh-ops/shell` lives in the dsh-ops patch. Looking the
 * id up among the profile's own `bundles` list therefore finds nothing, and the
 * override would be filed under `_profile.yml` where a reader would never look
 * for it. This index answers the real question: who declares this entry?
 *
 * Bundle order is the profile's own load order, so a later patch that also
 * declares the id wins — the same rule DSH applies at runtime.
 *
 * @param profileDir - absolute profile directory, for its own bundle list.
 * @param bundleDirs - `Map<packageName, absoluteDir>` for resolvable bundles.
 * @param options.anchor - DSH installation path, so installation-provided
 *   bundles can be resolved too.
 * @returns `Map<entryId, packageName>`.
 */
export function bundleEntryOwners(profileDir, bundleDirs, options) {
  const owners = new Map()
  const dirs = new Map(bundleDirs ?? [])
  const manifest = readProfileManifestSafe(profileDir)
  for (const name of manifest === null ? [] : manifest.bundles) {
    if (dirs.has(name)) continue
    const resolved = resolveBundleOf(profileDir, name, options?.anchor)
    if (resolved !== null) dirs.set(name, resolved)
  }
  for (const [packageName, dir] of dirs) {
    for (const patch of readBundlePatches(dir)) {
      let entries
      try {
        entries = entriesOfPatchText(patch.text, packageName)
      } catch {
        // An unreadable bundle patch cannot contribute ownership; the profile's
        // own copy is still exported, just under the fallback file.
        continue
      }
      for (const entry of entries) owners.set(entry.id, packageName)
    }
  }
  return owners
}

/**
 * The effective entries of a profile, last write winning per id.
 *
 * A later layer's `config` REPLACES an earlier one's entirely; a later layer
 * that omits `config` leaves the earlier config in place (that is how a
 * `disabled: true` override works without repeating the config).
 *
 * @returns `Map<id, { id, name?, config?, disabled?, sources: string[] }>`
 */
export function effectiveEntries(layers) {
  const state = new Map()
  for (const layer of layers) {
    for (const entry of layer.entries) {
      const previous = state.get(entry.id)
      const next = previous ?? { id: entry.id, sources: [] }
      if (entry.name !== undefined) next.name = entry.name
      if (entry.config !== undefined) next.config = entry.config
      if (entry.disabled !== undefined) next.disabled = entry.disabled
      next.sources = [...new Set([...(previous?.sources ?? []), layer.source])]
      state.set(entry.id, next)
    }
  }
  return state
}

/**
 * A deep merge used ONLY for display: shows what the config would look like if
 * each layer merged instead of replacing.
 *
 * This exists because a user reading "effective config" wants to see defaults
 * filled in, while the exporter must NOT use it. Keeping the two paths separate
 * is the point of decision D5 — if this function ever leaks into the packer,
 * modpacks stop reproducing the environment they were taken from.
 */
export function deepMergeForDisplay(base, override) {
  if (override === undefined) return base
  if (base === null || override === null) return override
  if (typeof base !== 'object' || typeof override !== 'object') return override
  if (Array.isArray(base) || Array.isArray(override)) return override
  const out = { ...base }
  for (const [key, value] of Object.entries(override)) {
    out[key] = key in base ? deepMergeForDisplay(base[key], value) : value
  }
  return out
}

/**
 * Resolve `${VAR}` placeholders left by the packer (docs/v1-05 §5.1).
 *
 * Only the `config` tree is substituted: entry ids and names must stay literal,
 * because substituting them would change which entry a patch targets.
 *
 * @param value - any JSON-like value.
 * @param variables - name → value. A missing name is an ERROR, not an empty
 * string: silently installing an empty API key produces a plugin that looks
 * configured and fails at request time.
 * @returns `{ value, missing: string[] }`
 */
export function substituteVariables(value, variables) {
  const missing = new Set()
  const walk = (node) => {
    if (typeof node === 'string') {
      return node.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name) => {
        if (!(name in (variables ?? {}))) {
          missing.add(name)
          return whole
        }
        return String(variables[name])
      })
    }
    if (Array.isArray(node)) return node.map(walk)
    if (node === null || typeof node !== 'object') return node
    const out = {}
    for (const [key, child] of Object.entries(node)) out[key] = walk(child)
    return out
  }
  return { value: walk(value), missing: [...missing] }
}

/** Names appearing as `${VAR}` anywhere in a value tree. */
export function variablesIn(value) {
  const found = new Set()
  const walk = (node) => {
    if (typeof node === 'string') {
      for (const match of node.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) found.add(match[1])
      return
    }
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (node === null || typeof node !== 'object') return
    Object.values(node).forEach(walk)
  }
  walk(value)
  return [...found]
}

/**
 * The configuration a profile actually runs with, for one entry.
 *
 * This is the read-only answer to "what is this plugin really configured to
 * do?", assembling every layer in application order and materialising the
 * bundle's defaults underneath. It exists so a model can answer that question
 * without reading a 27 KB patch file into its context — and, crucially, without
 * ever using the result to EXPORT anything (decision D5).
 *
 * @param profileDir - absolute profile directory.
 * @param options.entry - the entry id to resolve.
 * @param options.installAnchor - DSH installation path, so bundles the
 *   installation provides can still be found.
 * @param options.full - keep the bundle's own defaults in the result.
 * @returns `{ entry, found, config, sources }`.
 */
export function effectiveConfigOf(profileDir, options) {
  const entry = options?.entry
  if (typeof entry !== 'string' || entry === '') {
    throw new Error('entry is required')
  }
  const bundleDirs = new Map()
  const manifest = readProfileManifestSafe(profileDir)
  for (const name of manifest === null ? [] : manifest.bundles) {
    const resolved = resolveBundleOf(profileDir, name, options?.installAnchor)
    if (resolved !== null) bundleDirs.set(name, resolved)
  }
  const { layers, warnings } = patchLayers(profileDir, bundleDirs)
  const effective = effectiveEntries(layers)
  const found = effective.get(entry)

  if (found === undefined) {
    return { entry, found: false, config: {}, sources: [], warnings }
  }
  // The bundle's own default is only visible when the bundling package is
  // resolvable; without it the answer would silently lose a whole layer. It is
  // only computed when asked for: the export path must never see a merged view.
  const defaults = found.name === undefined || options?.full !== true
    ? undefined
    : (() => {
      const dir = resolveBundleOf(profileDir, found.name, options?.installAnchor)
      if (dir === null) return undefined
      const patch = readBundlePatch(dir)
      if (patch === null) return undefined
      try {
        return effectiveEntries(patchLayers('', new Map([[found.name, dir]]))).get(found.name)?.config
      } catch {
        return undefined
      }
    })()

  const config = options?.full === true
    ? deepMergeForDisplay(defaults ?? {}, found.config ?? {})
    : (found.config ?? {})

  return { entry, found: true, config, sources: found.sources, ...(found.disabled === true ? { disabled: true } : {}), warnings }
}

/** `readProfileManifest`, tolerating a missing profile. */
function readProfileManifestSafe(profileDir) {
  const raw = readJsonMaybe(join(profileDir, 'package.json'))
  if (raw === null) return null
  return { bundles: Array.isArray(raw?.dsh?.profile?.bundles) ? raw.dsh.profile.bundles : [] }
}

/**
 * Find the directory a bundle lives in: the profile's own `node_modules` first,
 * then the DSH installation's, mirroring `resolveBundleDir`'s own order.
 */
function resolveBundleOf(profileDir, name, installAnchor) {
  const candidates = [join(profileDir, 'node_modules', name)]
  if (typeof installAnchor === 'string' && installAnchor !== '') {
    let dir = installAnchor
    for (let depth = 0; depth < 6; depth += 1) {
      candidates.push(join(dir, 'node_modules', name))
      const parent = join(dir, '..')
      if (parent === dir) break
      dir = parent
    }
  }
  for (const candidate of candidates) {
    if (isFile(join(candidate, 'package.json'))) return candidate
  }
  return null
}
