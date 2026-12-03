/**
 * The installer's write side.
 *
 * Everything that mutates a profile lives here, so `profile.js` (the packer's
 * read side) can never accidentally write. `installer.js` imports both; nothing
 * imports this module except `installer.js` (docs/v1-09 §3).
 *
 * Ordering rule: a mutation is always SNAPSHOT → APPLY → VERIFY, and a failed
 * apply restores the snapshot. The snapshot is a real directory copy, not a
 * diff, because a modpack can touch `package.json`, `pnpm-lock.yaml`,
 * `cordis.patch.yml` and `node_modules` and a partial restore is worse than no
 * restore at all.
 */
import { join } from 'node:path'
import { readdirSync } from 'node:fs'
import {
  copyInto, ensureDir, isDirectory, isFile, listFiles, readJsonMaybe, readTextMaybe,
  removeTree, writeAtomic, nowIso, slugify,
} from './fsx.js'
import { patchPathOf, readProfileManifest, readProfilePatch, isProfileDirectory } from './profile.js'
import { locateEntries, parse as parseYaml, serialize as serializeYaml } from './yaml.js'

/**
 * Files a snapshot captures. `node_modules` is deliberately NOT copied: it is
 * hundreds of megabytes and is reconstructible from `package.json` +
 * `pnpm-lock.yaml` by the package manager. The manifest and lockfile are the
 * authoritative record, so a snapshot that restores those two is enough to get
 * back to a working profile.
 */
const SNAPSHOT_FILES = ['package.json', 'pnpm-lock.yaml', 'cordis.patch.yml', 'dsh.profile-compatibility.json']

/**
 * Copy the restorable state of a profile into `snapshotDir`.
 * @returns the list of captured files (relative names, only those that existed)
 * and the snapshot directory.
 */
export function takeSnapshot(profileDir, snapshotRoot, label) {
  if (!isProfileDirectory(profileDir)) {
    throw new Error(`not a profile directory (no package.json with dsh.profile.bundles): ${profileDir}`)
  }
  const stamp = nowIso().replace(/[:.]/g, '-')
  const snapshotDir = join(snapshotRoot, `${stamp}-${slugify(label ?? 'snapshot')}`)
  ensureDir(snapshotDir)
  const captured = []
  for (const name of SNAPSHOT_FILES) {
    const source = join(profileDir, name)
    if (!isFile(source)) continue
    copyInto(source, join(snapshotDir, name))
    captured.push(name)
  }
  // The whole patch directory too: DSH keeps overlay fragments in `patches/`
  // for some launchers, and losing them would change composition silently.
  const patchDir = join(profileDir, 'patches')
  if (isDirectory(patchDir)) {
    for (const file of listFiles(patchDir)) {
      copyInto(file.absolute, join(snapshotDir, 'patches', file.path))
      captured.push(`patches/${file.path}`)
    }
  }
  const info = { snapshotDir, captured, label: label ?? 'snapshot', createdAt: nowIso() }
  // The manifest is what `listSnapshots` and `pruneSnapshots` read. Without it a
  // snapshot is still restorable — every file is there — but it cannot be listed
  // or aged, so it would be invisible to the tool that reports it.
  writeAtomic(join(snapshotDir, 'snapshot.json'), `${JSON.stringify(info, null, 2)}\n`)
  return info
}

/**
 * List the snapshots taken for a profile, newest first.
 *
 * A directory without a readable `snapshot.json` is still reported: it holds
 * restorable files, and hiding it from the list would be worse than showing an
 * unnamed entry.
 *
 * @param profileDir - absolute profile directory.
 * @param options.snapshotRoot - override the default `<profile>/.dsh-modpack-snapshots`.
 * @returns an array of `{ id, dir, label, createdAt, captured }`.
 */
export function listSnapshots(profileDir, options) {
  const root = options?.snapshotRoot ?? join(profileDir, '.dsh-modpack-snapshots')
  if (!isDirectory(root)) return []
  const rows = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = join(root, entry.name)
    const info = readJsonMaybe(join(dir, 'snapshot.json'))
    rows.push({
      id: entry.name,
      dir,
      label: typeof info?.label === 'string' ? info.label : undefined,
      createdAt: typeof info?.createdAt === 'string' ? info.createdAt : undefined,
      captured: Array.isArray(info?.captured) ? info.captured : [],
    })
  }
  // Directory names begin with an ISO timestamp, so name order is time order.
  return rows.sort((left, right) => (left.id < right.id ? 1 : left.id > right.id ? -1 : 0))
}

/**
 * Restore a snapshot over a profile.
 *
 * Files that did NOT exist when the snapshot was taken are removed, so a
 * rollback also undoes "the installer created this file".
 *
 * @returns the names restored and removed.
 */
export function restoreSnapshot(snapshotDir, profileDir) {
  const restored = []
  const removed = []
  for (const name of SNAPSHOT_FILES) {
    const saved = join(snapshotDir, name)
    const target = join(profileDir, name)
    if (isFile(saved)) {
      copyInto(saved, target)
      restored.push(name)
      continue
    }
    // Not in the snapshot: the installer created it, so a restore deletes it.
    if (isFile(target)) {
      removeTree(target)
      removed.push(name)
    }
  }
  const savedPatches = join(snapshotDir, 'patches')
  if (isDirectory(savedPatches)) {
    for (const file of listFiles(savedPatches)) {
      copyInto(file.absolute, join(profileDir, 'patches', file.path))
      restored.push(`patches/${file.path}`)
    }
  }
  return { restored, removed }
}

/**
 * Write a profile's `package.json`, keeping the shape DSH reads.
 *
 * Accepts either a `readProfileManifest` result (whose live object is `raw`) or
 * a plain manifest object. Accepting both is not convenience: the installer
 * builds the object by mutating the Map-backed record, so getting this wrong
 * writes `{"raw": {...}}` and silently empties the profile — which is exactly
 * what happened before this check, and it removed all 26 bundles from a profile
 * whose files otherwise looked correct.
 */
export function writeProfileManifest(profileDir, manifest) {
  const plain = manifest !== null && typeof manifest === 'object' && typeof manifest.raw === 'object' && manifest.raw !== null
    ? manifest.raw
    : manifest
  if (plain === null || typeof plain !== 'object') throw new TypeError('writeProfileManifest needs a manifest object')
  writeAtomic(join(profileDir, 'package.json'), `${JSON.stringify(plain, null, 2)}\n`)
}

/** Add a dependency (name → spec) to a manifest object, in place. */
export function setDependency(manifest, name, spec) {
  // `null` is what a spec-shaped-to-a-bare-string name resolves to when the
  // name cannot be derived (a vendor tarball, say). Writing it would put a
  // literal `"null"` key in package.json — an entry nothing reads, that looks
  // like corruption to every later inspection. Refusing is the honest answer.
  if (typeof name !== 'string' || name === '' || name === 'null') {
    throw new TypeError(`setDependency needs a package name; got ${JSON.stringify(name)}`)
  }
  manifest.dependencies = manifest.dependencies ?? {}
  manifest.dependencies[name] = spec
}

/** Add a bundle to `dsh.profile.bundles` when absent; returns whether it was added. */
export function addBundle(manifest, name) {
  if (typeof name !== 'string' || name === '' || name === 'null') return false
  manifest.dsh = manifest.dsh ?? {}
  manifest.dsh.profile = manifest.dsh.profile ?? {}
  const bundles = Array.isArray(manifest.dsh.profile.bundles) ? manifest.dsh.profile.bundles : []
  if (bundles.includes(name)) return false
  bundles.push(name)
  manifest.dsh.profile.bundles = bundles
  return true
}

/** Remove a bundle name; returns whether it was present. */
export function dropBundle(manifest, name) {
  const bundles = manifest.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) return false
  const index = bundles.indexOf(name)
  if (index === -1) return false
  bundles.splice(index, 1)
  return true
}

/**
 * Merge entries into a profile's `cordis.patch.yml`, TEXT-LEVEL.
 *
 * Decision D5 / HACK (H5): this is not `parse → mutate → serialize`. The patch
 * file is hand-written and full of comments (the reference profile's is 884
 * lines and its comments carry real instructions); dumping a parsed tree would
 * delete them, which is data loss the user never agreed to.
 *
 * Instead each incoming entry is rendered to YAML text and spliced over the
 * matching block's line range. An entry whose `id` is absent is appended.
 *
 * @param profileDir - the profile whose patch file is edited.
 * @param entries - rendered entries, each `{ ids: string[], yaml: string }`.
 *   `ids` lists the entry's own id plus any nested `insert` ids, so a fragment
 *   that redefines a nested id replaces the block that owns it.
 * @param options.dryRun - compute the result without writing.
 * @returns `{ replaced, appended, text }`.
 */
export function mergeIntoProfilePatch(profileDir, entries, options) {
  const path = patchPathOf(profileDir)
  const before = readTextMaybe(path) ?? ''
  const result = mergePatchText(before, entries)
  if (options?.dryRun !== true) writeAtomic(path, result.text)
  return { ...result, path }
}

/**
 * Walk upward from a block's first line over the comment lines that belong to
 * it, so a replacement also replaces the header comment the previous write put
 * there.
 *
 * Only a CONTIGUOUS run of comment lines is absorbed, and only when the line
 * directly above the block is a comment (no blank line between). Without this,
 * re-merging the same fragment would stack a new header on top of the old one
 * and the second write would no longer be byte-identical to the first — the
 * idempotence rule in docs/v1-07 §7.4.
 */
function absorbHeader(lines, startLine) {
  let top = startLine
  while (top > 0 && (lines[top - 1] ?? '').trim().startsWith('#')) top--
  return top
}

/**
 * The pure half of `mergeIntoProfilePatch`: no filesystem access.
 *
 * @returns `{ text, replaced, appended, warnings }` — `replaced` and `appended`
 * are the entry ids that were touched.
 */
export function mergePatchText(before, entries) {
  let text = before.replace(/\r\n/g, '\n')
  const replaced = []
  const appended = []
  const warnings = []

  // A fresh profile's patch file is `[]` — an EMPTY ARRAY as a flow scalar, not
  // an empty document. Appending below it produces two root nodes, which is not
  // YAML at all: the parser keeps the last one and silently drops the list the
  // entries were supposed to join. Removing the placeholder on the first append
  // is what makes the file a single sequence.
  const dropEmptyPlaceholder = () => {
    const withoutComments = text.replace(/^[ \t]*#.*$/gm, '').trim()
    if (withoutComments !== '[]') return
    // Keep the comment block; drop only the `[]` line itself.
    text = text
      .split('\n')
      .filter((line) => line.trim() !== '[]')
      .join('\n')
  }

  for (const entry of entries) {
    const located = locateEntries(text)
    const hit = entry.ids
      .map((id) => located.find((candidate) => candidate.id === id))
      .find((found) => found !== undefined)

    if (hit === undefined) {
      dropEmptyPlaceholder()
      // Append. A blank line separates a new entry from whatever preceded it,
      // and never trails the file with more than one newline.
      const body = entry.yaml.replace(/\n+$/, '')
      text = `${text.replace(/\n+$/, '')}\n\n${body}\n`
      if (text.startsWith('\n\n')) text = text.slice(2)
      appended.push(entry.ids[0])
      continue
    }

    const lines = text.split('\n')
    // Replace the block AND the header comment a previous write attached to it.
    const from = absorbHeader(lines, hit.startLine)
    const head = lines.slice(0, from)
    const tail = lines.slice(hit.endLine)
    const body = entry.yaml.replace(/\n+$/, '').split('\n')
    text = [...head, ...body, ...tail].join('\n')
    replaced.push(entry.ids[0])
  }

  // Normalize the tail: exactly one trailing newline, and never a stray blank
  // first line at the top of the file.
  text = `${text.replace(/^\n+/, '').replace(/\n+$/, '')}\n`

  return { text, replaced, appended, warnings }
}

/**
 * Carry a value the reader already filled in across into the entry being written.
 *
 * A pack's redacted keys are blank on purpose: the packer had no value to ship
 * and wrote `""` so the shape survives. Installing such an entry over a profile
 * whose own patch already holds a value would overwrite it with the blank — the
 * reader loses a password they typed, and the file gives no sign it happened.
 * So for a path the pack redacted, an existing non-blank value wins.
 *
 * Only redacted paths get this treatment. Every other key is the pack's opinion
 * and must land exactly, or an install would leave a half-updated config that
 * matches neither the pack nor what was there before.
 *
 * @param existing - the profile's current entry config, or undefined.
 * @param incoming - the pack's config for that entry.
 * @param redacted - dotted paths the pack blanked (from its `# redacted keys:` header).
 * @returns `{ config, kept }` — `kept` names the paths whose existing value survived.
 */
export function keepFilledSecrets(existing, incoming, redacted) {
  if (existing === null || typeof existing !== 'object' || incoming === null || typeof incoming !== 'object') {
    return { config: incoming, kept: [] }
  }
  const config = structuredClone(incoming)
  const kept = []
  for (const path of Array.isArray(redacted) ? redacted : []) {
    const segments = String(path).split('.').filter((part) => part !== '')
    if (segments.length === 0) continue
    const read = (root) => {
      let node = root
      for (const segment of segments) {
        if (node === null || typeof node !== 'object') return undefined
        node = node[segment]
      }
      return node
    }
    const held = read(existing)
    // `''` and absence both mean "not filled in": a blank shipped value staying
    // blank is not a loss, and it keeps a reinstall byte-identical.
    if (held === undefined || held === '' || held === null) continue
    const target = read(config)
    if (target !== undefined && target !== '' && target !== null) continue
    let node = config
    for (const segment of segments.slice(0, -1)) {
      if (node[segment] === null || typeof node[segment] !== 'object') node[segment] = {}
      node = node[segment]
    }
    node[segments[segments.length - 1]] = held
    kept.push(path)
  }
  return { config, kept }
}

/**
 * Render one patch entry to YAML text with a header comment naming the source.
 *
 * The header is how a human later knows which lines a modpack owns and which
 * keys had their secrets stripped (decision D8).
 *
 * @param entry - a `PatchOptions`-shaped object (`{id, name, config, disabled?}`).
 * @param options.source - e.g. `modpack/plugins.txt` or the modpack name.
 * @param options.redacted - dotted config paths that were blanked.
 * @param options.modpack - the modpack that owns the entry.
 */
export function renderPatchEntry(entry, options) {
  const header = []
  header.push(`# ${options?.modpack ?? 'modpack'}${options?.source === undefined ? '' : ` (${options.source})`}`)
  header.push('# Written by dsh-modpack; the entries below replace what was here before.')
  if (Array.isArray(options?.redacted) && options.redacted.length > 0) {
    header.push(`# redacted keys: ${options.redacted.join(', ')}`)
  }
  const body = serializeYaml([entry])
  return `${header.join('\n')}\n${body}`
}

/**
 * Read a profile patch and return the entries as objects, for verification.
 * @returns `{ entries, byId }` — `byId` maps every id (including nested insert
 * ids) to the top-level entry that owns it.
 */
export function readPatchEntries(profileDir) {
  const text = readProfilePatch(profileDir)
  if (text.trim() === '') return { entries: [], byId: new Map() }
  let parsed
  try {
    parsed = parseYaml(text)
  } catch (error) {
    return { entries: [], byId: new Map(), error: String(error?.message ?? error) }
  }
  const entries = Array.isArray(parsed) ? parsed : []
  const byId = new Map()
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') continue
    if (typeof entry.id === 'string') byId.set(entry.id, entry)
    if (Array.isArray(entry.insert)) {
      for (const child of entry.insert) {
        if (child !== null && typeof child === 'object' && typeof child.id === 'string') byId.set(child.id, entry)
      }
    }
  }
  return { entries, byId }
}

/**
 * Whether a profile already lists a bundle.
 * @returns `true` when the manifest's `dsh.profile.bundles` names it.
 */
export function profileHasBundle(profileDir, name) {
  const manifest = readProfileManifest(profileDir)
  return manifest !== null && manifest.bundles.includes(name)
}
