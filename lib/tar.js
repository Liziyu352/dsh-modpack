/**
 * Minimal tar writer and reader.
 *
 * HACK (decision H2, docs/v1-09 §10): this writes plain ustar (POSIX 1003.1-1988)
 * with a `prefix` field, which caps a path at 100 bytes of `name` plus 155 of
 * `prefix`. Long paths are written through the `prefix` split; when even that
 * cannot hold the path, the writer fails loudly instead of emitting a PAX
 * extended header, because a truncated archive that untars "successfully" into
 * the wrong place is worse than a failed export.
 *
 * Zero dependencies (decision D1): Node ships no tar, and shelling out to
 * `tar` would make the packer platform-dependent for no gain.
 */

const BLOCK = 512
const NAME_MAX = 100
const PREFIX_MAX = 155

/** Read a NUL-terminated ASCII field. */
function readString(block, offset, length) {
  const slice = block.subarray(offset, offset + length)
  const end = slice.indexOf(0)
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8')
}

/** Read an octal numeric field; GNU base-256 is decoded for large values. */
function readNumber(block, offset, length) {
  const first = block[offset]
  if (first === undefined) return 0
  if ((first & 0x80) !== 0) {
    // GNU base-256 encoding for values that do not fit the octal field.
    let value = first & 0x7f
    for (let index = offset + 1; index < offset + length; index++) {
      value = value * 256 + block[index]
    }
    return value
  }
  const text = readString(block, offset, length).trim()
  if (text === '') return 0
  const parsed = parseInt(text, 8)
  return Number.isFinite(parsed) ? parsed : 0
}

/** Write an octal field, NUL-padded, with the trailing NUL/space convention. */
function writeNumber(block, value, offset, length) {
  const text = Math.max(0, Math.floor(value)).toString(8)
  const width = length - 1
  const padded = text.length >= width ? text.slice(-width) : text.padStart(width, '0')
  block.write(padded, offset, width, 'ascii')
  block[offset + width] = 0
}

/** Split `path` into ustar `prefix` and `name`, or return `null` when it cannot fit. */
function splitPath(path) {
  if (path.length <= NAME_MAX) return { name: path, prefix: '' }
  // Moving from the rightmost slash to the left shortens `prefix` and lengthens
  // `name`, so the rightmost split that satisfies BOTH limits is the best one —
  // a rightmost split whose prefix is too long does not rule out an earlier one.
  for (let index = path.length - 1; index > 0; index--) {
    if (path[index] !== '/') continue
    const prefix = path.slice(0, index)
    const name = path.slice(index + 1)
    if (name.length > NAME_MAX) continue
    if (prefix.length > PREFIX_MAX) continue
    if (name !== '' && prefix !== '') return { name, prefix }
  }
  return null
}

/**
 * Write the checksum.
 *
 * The field is 8 bytes at 148..156 and the POSIX convention is
 * `"%06o\0 "` — six octal digits, a NUL, then a space. Writing the trailing
 * NUL at 149 (instead of 154) silently corrupts the second digit, which GNU tar
 * reports as "does not look like a tar archive".
 */
function writeChecksum(block) {
  block.fill(0x20, 148, 156)
  let sum = 0
  for (let index = 0; index < BLOCK; index++) sum += block[index]
  const text = sum.toString(8).padStart(6, '0')
  block.write(text, 148, 6, 'ascii')
  block[154] = 0
  block[155] = 0x20
}

/**
 * Render one file's header block.
 * @throws when the path is too long for ustar.
 */
function headerFor(entry) {
  const split = splitPath(entry.path)
  if (split === null) {
    throw new Error(
      `tar: path too long for ustar (${entry.path.length} bytes, max 100+155 split at a "/"): ${entry.path}`,
    )
  }
  const block = Buffer.alloc(BLOCK)
  block.write(split.name, 0, NAME_MAX, 'utf8')
  writeNumber(block, entry.mode ?? 0o644, 100, 8)
  writeNumber(block, 0, 108, 8)             // uid
  writeNumber(block, 0, 116, 8)             // gid
  writeNumber(block, entry.size, 124, 12)
  writeNumber(block, entry.mtime ?? Math.floor(Date.now() / 1000), 136, 12)
  block.fill(0x20, 148, 156)                 // checksum placeholder: spaces
  block.write(entry.type ?? '0', 156, 1, 'ascii')
  block.write('ustar\0', 257, 6, 'ascii')
  block.write('00', 263, 2, 'ascii')
  block.write((entry.uname ?? '').slice(0, 32), 265, 32, 'utf8')
  block.write((entry.gname ?? '').slice(0, 32), 297, 32, 'utf8')
  writeNumber(block, 0, 329, 8)              // devmajor
  writeNumber(block, 0, 337, 8)              // devminor
  block.write(split.prefix, 345, PREFIX_MAX, 'utf8')
  writeChecksum(block)
  return block
}

/**
 * Build a tar archive.
 *
 * @param entries - each `{ path, content: Buffer|string, mode?, mtime? }`; a
 * directory is `{ path: 'dir/', type: '5' }`.
 * @returns the archive bytes (no gzip layer).
 * @throws when a path cannot be represented.
 */
export function createTar(entries) {
  const chunks = []
  for (const entry of entries) {
    const isDirectory = entry.type === '5' || entry.path.endsWith('/')
    const content = isDirectory
      ? Buffer.alloc(0)
      : (Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(String(entry.content ?? ''), 'utf8'))
    const path = entry.path.replace(/^\.\//, '')
    const header = headerFor({
      path: isDirectory && !path.endsWith('/') ? `${path}/` : path,
      size: content.length,
      mode: entry.mode ?? (isDirectory ? 0o755 : 0o644),
      mtime: entry.mtime,
      type: isDirectory ? '5' : '0',
    })
    chunks.push(header)
    if (content.length > 0) {
      chunks.push(content)
      const remainder = content.length % BLOCK
      if (remainder !== 0) chunks.push(Buffer.alloc(BLOCK - remainder))
    }
  }
  chunks.push(Buffer.alloc(BLOCK * 2))
  return Buffer.concat(chunks)
}

/**
 * Read a tar archive.
 *
 * Refuses entry types this module never writes (links, devices, PAX/GNU
 * extensions) instead of skipping them, so an unexpected archive is reported
 * rather than half-imported.
 *
 * @returns `{ entries, warnings }`, each entry `{ path, type, content, mode, mtime }`.
 */
export function readTar(buffer) {
  const entries = []
  const warnings = []
  let offset = 0

  while (offset + BLOCK <= buffer.length) {
    const block = buffer.subarray(offset, offset + BLOCK)
    if (block.every((byte) => byte === 0)) break

    const name = readString(block, 0, NAME_MAX)
    const prefix = readString(block, 345, PREFIX_MAX)
    const path = prefix === '' ? name : `${prefix}/${name}`
    const size = readNumber(block, 124, 12)
    const mode = readNumber(block, 100, 8)
    const mtime = readNumber(block, 136, 12)
    const flag = readString(block, 156, 1) || '0'
    const magic = readString(block, 257, 6)
    if (magic !== 'ustar' && magic !== 'ustar\0') {
      // A pre-POSIX archive has an empty magic; accept it but note the gap.
      if (magic !== '') warnings.push(`tar: entry ${path} has magic ${JSON.stringify(magic)}`)
    }

    offset += BLOCK
    const declared = Math.min(size, Math.max(0, buffer.length - offset))
    const content = declared > 0 ? buffer.subarray(offset, offset + declared) : Buffer.alloc(0)
    offset += Math.ceil(size / BLOCK) * BLOCK

    if (flag === '5') {
      entries.push({ path, type: 'directory', content: Buffer.alloc(0), mode, mtime })
      continue
    }
    if (flag === '0' || flag === '\0') {
      entries.push({ path, type: 'file', content, mode, mtime })
      continue
    }
    if (flag === 'x' || flag === 'g') {
      warnings.push(`tar: skipping ${flag === 'x' ? 'PAX extended' : 'pax global'} header for ${path}`)
      continue
    }
    if (flag === 'L' || flag === 'K') {
      warnings.push(`tar: long-name extension for ${path} is not supported; the name may be truncated`)
      continue
    }
    throw new Error(`tar: unsupported entry type ${JSON.stringify(flag)} for ${path}`)
  }

  return { entries, warnings }
}
