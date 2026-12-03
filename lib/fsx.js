/**
 * Small filesystem helpers the packer and installer share.
 *
 * Every write the installer performs goes through `writeAtomic` so a crash
 * mid-write cannot leave a profile with a half-written `package.json` — the one
 * file whose corruption makes a profile unloadable.
 */
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync,
  readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join, posix, relative, sep } from 'node:path'

/** True when `path` is an existing regular file. */
export function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** True when `path` is an existing directory. */
export function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** Read UTF-8 text, or `null` when the file is absent. Other errors propagate. */
export function readTextMaybe(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

/** Read UTF-8 text; absent files return `''` so callers can diff without null checks. */
export function readTextOrEmpty(path) {
  return readTextMaybe(path) ?? ''
}

/** Read and parse JSON; absent files return `null`. */
export function readJsonMaybe(path) {
  const text = readTextMaybe(path)
  if (text === null) return null
  return JSON.parse(text)
}

/** Ensure a directory exists (recursive). */
export function ensureDir(path) {
  mkdirSync(path, { recursive: true })
}

/**
 * Write a file atomically: write a sibling temp file, then rename it over the
 * target. A rename within one directory is atomic on POSIX and on NTFS, so a
 * reader either sees the old bytes or the new ones, never a prefix.
 */
export function writeAtomic(path, content, options) {
  ensureDir(dirname(path))
  const suffix = randomBytes(6).toString('hex')
  const temporary = join(dirname(path), `.${basename(path)}.${suffix}.tmp`)
  try {
    writeFileSync(temporary, content, options?.mode === undefined ? undefined : { mode: options.mode })
    if (options?.mode !== undefined) chmodSync(temporary, options.mode)
    renameSync(temporary, path)
  } catch (error) {
    try { rmSync(temporary, { force: true }) } catch { /* best effort */ }
    throw error
  }
}

/** Write JSON with a trailing newline (the shape DSH itself writes). */
export function writeJsonAtomic(path, value) {
  writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`)
}

/** Copy a file, creating its directory. */
export function copyInto(source, target) {
  ensureDir(dirname(target))
  copyFileSync(source, target)
}

/** Remove a directory tree, ignoring absence. */
export function removeTree(path) {
  rmSync(path, { recursive: true, force: true })
}

/**
 * Recursively list regular files under `root`.
 *
 * A symlink is reported as `{ symlink: true, target }` and **never traversed by
 * default**: a package's `node_modules` is a symlink farm, and following it turns
 * one directory into a whole dependency tree. Callers that are archiving a
 * directory (the packer) resolve the link themselves — see `resolveLink`.
 *
 * @param options.skip - directory names to prune (e.g. `node_modules`, `.git`).
 * @param options.followSymlinks - when true, a symlink is resolved and listed as
 * the file it points at. Off by default.
 * @returns sorted entries: `{ path, absolute, symlink, target? }`.
 */
export function listFiles(root, options) {
  const skip = new Set(options?.skip ?? [])
  const follow = options?.followSymlinks === true
  const files = []

  const descend = (entry, absolute, relativePath, store) => {
    let stats
    try {
      stats = statSync(absolute)
    } catch {
      // A dangling link, or a path that vanished mid-walk. Report it either way
      // so the caller can say so rather than silently dropping a file.
      files.push({ path: relativePath, absolute, symlink: true, target: undefined, missing: true })
      return
    }
    if (stats.isDirectory()) {
      if (follow) walk(absolute, relativePath)
      else files.push({ path: relativePath, absolute, symlink: true, target: readlinkMaybe(absolute) })
      return
    }
    if (stats.isFile()) {
      files.push({ path: relativePath, absolute, symlink: true, target: readlinkMaybe(absolute) })
    }
  }

  const walk = (directory, prefix) => {
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (skip.has(entry.name)) continue
      const absolute = join(directory, entry.name)
      const relativePath = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isSymbolicLink()) {
        descend(entry, absolute, relativePath)
        continue
      }
      if (entry.isDirectory()) {
        walk(absolute, relativePath)
        continue
      }
      if (entry.isFile()) files.push({ path: relativePath, absolute, symlink: false })
    }
  }

  walk(root, '')
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  return files
}

/** `readlink` that answers `undefined` instead of throwing. */
function readlinkMaybe(path) {
  try {
    return readlinkSync(path)
  } catch {
    return undefined
  }
}

/**
 * Decide what a symlink inside a package directory should become in an archive.
 *
 * Three cases, and they are genuinely different:
 *
 * 1. **Points inside the package** — the reader can reproduce it, so archive the
 *    bytes it resolves to. The link is an authoring convenience (`lib/alias.js ->
 *    real.js`), and flattening it keeps the archive self-contained.
 * 2. **Points outside the package** — archiving the bytes would smuggle a file
 *    the package author never shipped into someone else's profile, and archiving
 *    the link would make the archive depend on the packer's machine. Refuse, and
 *    say so.
 * 3. **Dangling** — refuse; there is nothing to archive.
 *
 * @returns `{ action: 'inline', absolute } | { action: 'skip', reason }`.
 */
export function resolveLink(root, absolute) {
  let real
  try {
    real = realpathSync(absolute)
  } catch {
    return { action: 'skip', reason: 'dangling symlink' }
  }
  if (!isInside(root, real)) return { action: 'skip', reason: 'points outside the package' }
  let stats
  try {
    stats = statSync(real)
  } catch {
    return { action: 'skip', reason: 'dangling symlink' }
  }
  if (!stats.isFile()) return { action: 'skip', reason: 'points at a directory' }
  return { action: 'inline', absolute: real }
}

/** SHA-256 of a buffer or string, as lowercase hex. */
export function sha256(content) {
  return createHash('sha256').update(content).digest('hex')
}

/** Convert an OS path to the POSIX form archives and manifests use. */
export function toPosix(path) {
  return sep === '/' ? path : path.split(sep).join('/')
}

/** Relative POSIX path from `from` to `to`. */
export function relativePosix(from, to) {
  return toPosix(relative(from, to))
}

/** Join POSIX path segments without touching the filesystem. */
export function posixJoin(...parts) {
  return posix.join(...parts)
}

/**
 * A filesystem-safe fragment of a larger string, for directory names.
 * Keeps `[A-Za-z0-9._-]`, collapses runs of others into `-`.
 */
export function slugify(text, fallback = 'modpack') {
  const slug = String(text)
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^\w.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 64)
  return slug === '' ? fallback : slug
}

/**
 * The on-disk name a package gets inside a modpack.
 *
 * docs/v1-01 §5.1: `/` becomes `__` and nothing else changes. Case is preserved
 * because npm package names are case-sensitive; `slugify` is deliberately NOT
 * used here, since folding case would merge `@a/B` and `@a/b` into one file.
 */
/**
 * A file name derived from a package name, safe on every filesystem.
 *
 * The leading `@` of a scope is dropped: pnpm derives a dependency alias from a
 * tarball's file name, and an alias starting with `@` is rejected outright
 * (`ERR_PNPM_INVALID_DEPENDENCY_NAME`). Dropping it is not cosmetic — a pack
 * whose vendor file kept the `@` could not be installed at all.
 */
export function safeFileName(name) {
  return String(name).replace(/^@/, '').replace(/\//g, '__')
}

/** True when `child` is inside `parent` (both absolute, already resolved). */
export function isInside(parent, child) {
  // `realpath` on the parent too: the check answers "is this file beneath that
  // directory", and comparing a resolved child against an unresolved parent
  // reports false whenever the parent itself is reached through a link — which
  // is exactly the case a `link:` dependency creates.
  let base = parent
  let target = child
  try {
    base = realpathSync(parent)
  } catch {
    /* keep the caller's spelling */
  }
  try {
    target = realpathSync(child)
  } catch {
    /* keep the caller's spelling */
  }
  const rel = relative(base, target)
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep)
}

/** Current time as an ISO string with seconds precision, for manifests. */
export function nowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/** Whether a path exists at all. */
export function exists(path) {
  return existsSync(path)
}
