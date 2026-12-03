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
  renameSync, rmSync, statSync, writeFileSync,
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
 * @param options.skip - directory names to prune (e.g. `node_modules`, `.git`).
 * @param options.followSymlinks - when false (the default) a symlink is
 * reported but not traversed, which keeps a `node_modules` symlink farm from
 * exploding an export.
 * @returns sorted POSIX-style relative paths.
 */
export function listFiles(root, options) {
  const skip = new Set(options?.skip ?? [])
  const files = []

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
        // Report the link itself so callers can decide; never traverse it.
        files.push({ path: relativePath, absolute, symlink: true })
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
  const rel = relative(parent, child)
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
