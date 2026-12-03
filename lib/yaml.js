/**
 * Minimal YAML for cordis patch files.
 *
 * HACK (decision H1, docs/v1-09 §10): this is a purpose-built subset, not a
 * general YAML implementation. It supports exactly the shapes a
 * `cordis.patch.yml` uses — a top-level sequence of mappings, nested mappings,
 * block sequences, single/double-quoted scalars, plain scalars with folded
 * continuation lines, flow `[]`/`{}` placeholders, full-line and inline
 * comments, booleans, numbers, and null. Anchors (`&`/`*`), tags (`!`), block
 * scalars (`|`/`>`) and multiple documents (`---`) throw `unsupported` instead
 * of being silently misread — a packer that guesses is worse than one that
 * stops.
 *
 * Two consumers, deliberately different:
 *   - `parse` / `serialize` are the semantic pair (read a config, write it back)
 *   - `locateEntries` is line-range-only, so a merge can replace one entry's
 *     text and leave every surrounding comment untouched (decision H5).
 */

/** Thrown for YAML this subset refuses rather than misparse. */
export class YamlUnsupported extends Error {
  constructor(message, line) {
    super(line === undefined ? message : `${message} (line ${line})`)
    this.name = 'YamlUnsupported'
    this.line = line
  }
}

// A key ends at the FIRST `:` followed by whitespace or end-of-line. Colons
// inside a key (`include:mnemon-strategy-auto-capture:`) and inside a plain
// scalar (`http://x`) are common in real profile patches, so the separator
// cannot be simply "the first colon" or "the last colon".
const KEY = /^([^\s#][\s\S]*?):(?=\s|$)(?:[ \t]+([\s\S]*))?$/
const SEQUENCE = /^-(\s+|$)([\s\S]*)$/

/** A mapping key with an optional surrounding quote removed. */
function keyOf(raw) {
  const text = raw.trim()
  if (text.length >= 2 && (text[0] === "'" || text[0] === '"') && text[text.length - 1] === text[0]) {
    return text.slice(1, -1)
  }
  return text
}

/** One physical line, with its indentation measured after tabs are expanded. */
function records(text) {
  const out = []
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index].replace(/\r$/, '')
    if (raw.trim() === '') {
      out.push({ kind: 'blank', lineNo: index + 1, indent: 0, text: '' })
      continue
    }
    const expanded = raw.replace(/^\t+/, (tabs) => '  '.repeat(tabs.length))
    const indent = expanded.length - expanded.trimStart().length
    const body = expanded.slice(indent)
    if (body.startsWith('#')) {
      out.push({ kind: 'comment', lineNo: index + 1, indent, text: body })
      continue
    }
    if (body === '---' || body === '...') {
      throw new YamlUnsupported('multiple documents are not supported', index + 1)
    }
    out.push({ kind: 'content', lineNo: index + 1, indent, text: body })
  }
  return out
}

/** Split `text` at a ` #` comment, honouring quotes. */
function stripComment(text) {
  let quote = ''
  for (let index = 0; index < text.length; index++) {
    const ch = text[index]
    if (quote !== '') {
      if (ch === quote) {
        if (quote === "'" && text[index + 1] === "'") { index++; continue }
        quote = ''
      } else if (quote === '"' && ch === '\\') index++
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === '#' && (index === 0 || /\s/.test(text[index - 1]))) return text.slice(0, index)
  }
  return text
}

const TRUE = new Set(['true', 'True', 'TRUE', 'yes', 'Yes', 'YES', 'on', 'On', 'ON'])
const FALSE = new Set(['false', 'False', 'FALSE', 'no', 'No', 'NO', 'off', 'Off', 'OFF'])
const NULL = new Set(['', '~', 'null', 'Null', 'NULL'])

/** Interpret one unwrapped scalar token. */
function scalarOf(token) {
  const text = token.trim()
  if (NULL.has(text)) return null
  if (TRUE.has(text)) return true
  if (FALSE.has(text)) return false
  if (/^[-+]?(0|[1-9]\d*)$/.test(text)) return Number(text)
  if (/^[-+]?(0|[1-9]\d*)?\.\d+([eE][-+]?\d+)?$/.test(text)) return Number(text)
  if (/^[-+]?\d+[eE][-+]?\d+$/.test(text)) return Number(text)
  return text
}

/** Read a quoted scalar beginning at `text`; returns the folded result. */
function readQuoted(text, lineNo) {
  const quote = text[0]
  let body = text.slice(1)
  let index = 0
  let value = ''
  while (index < body.length) {
    const ch = body[index]
    if (quote === "'" && ch === "'") {
      if (body[index + 1] === "'") { value += "'"; index += 2; continue }
      return { value, rest: body.slice(index + 1) }
    }
    if (quote === '"' && ch === '"') return { value, rest: body.slice(index + 1) }
    if (quote === '"' && ch === '\\') {
      const next = body[index + 1]
      const escapes = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/', '0': '\0', b: '\b', f: '\f' }
      if (next === 'u') {
        value += String.fromCharCode(parseInt(body.slice(index + 2, index + 6), 16))
        index += 6
        continue
      }
      if (next in escapes) { value += escapes[next]; index += 2; continue }
      value += next === undefined ? '' : next
      index += 2
      continue
    }
    value += ch
    index++
  }
  throw new YamlUnsupported(`unterminated ${quote === "'" ? 'single' : 'double'} quote`, lineNo)
}

/** Parse an inline flow collection (`[]`, `{}`, `[a, b]`). */
function readFlow(text, lineNo) {
  const trimmed = text.trim()
  if (trimmed === '[]') return { value: [], rest: '' }
  if (trimmed === '{}') return { value: {}, rest: '' }
  const opener = trimmed[0]
  const closer = opener === '[' ? ']' : '}'
  if (opener !== '[' && opener !== '{') return null

  const parts = []
  let depth = 0
  let quote = ''
  let current = ''
  let index = 1
  for (; index < trimmed.length; index++) {
    const ch = trimmed[index]
    if (quote !== '') {
      current += ch
      if (ch === quote) quote = ''
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; current += ch; continue }
    if (ch === '[' || ch === '{') { depth++; current += ch; continue }
    if (ch === ']' || ch === '}') {
      if (depth === 0 && ch === closer) { index++; break }
      depth--
      current += ch
      continue
    }
    if (ch === ',' && depth === 0) { parts.push(current.trim()); current = ''; continue }
    current += ch
  }
  if (quote !== '') throw new YamlUnsupported('unterminated quote in flow collection', lineNo)
  if (current.trim() !== '') parts.push(current.trim())

  const unwrap = (token) => {
    if (token === '') return null
    if (token[0] === "'" || token[0] === '"') return readQuoted(token, lineNo).value
    if (token[0] === '[' || token[0] === '{') return readFlow(token, lineNo)?.value ?? null
    return scalarOf(token)
  }

  if (opener === '[') return { value: parts.map(unwrap), rest: trimmed.slice(index) }

  const object = {}
  for (const part of parts) {
    const match = KEY.exec(part)
    if (match === null) throw new YamlUnsupported(`unsupported flow mapping item "${part}"`, lineNo)
    object[keyOf(match[1])] = match[2] === undefined
      ? null
      : unwrap(stripComment(match[2]).trim())
  }
  return { value: object, rest: trimmed.slice(index) }
}

/** `|`, `>`, with an optional indentation digit and chomping indicator. */
const BLOCK_HEADER = /^([|>])([1-9]?)([+-]?)$/

/**
 * Read a `|` or `>` block scalar whose header sits on the previous line.
 *
 * Block scalars matter for more than fidelity: a bundle patch that uses one is
 * skipped wholesale when the parser throws, and a skipped patch is a whole layer
 * of entry attribution that silently disappears.
 *
 * Faithful for the constructs that appear in real patches: literal vs folded,
 * explicit indentation digits, and all three chomping indicators. Tab expansion
 * and the "more-indented lines are kept literally" folding rule are approximated
 * (hack YAML-BLOCK): enough for patch files, not a general YAML reader.
 *
 * @param all - every line record from `records()`.
 * @param i - index of the first record after the header line.
 * @param header - the header text (`|`, `>-`, `|2`, ...).
 * @param parentIndent - indentation of the key that owns the block.
 * @returns `{ value, next }`.
 */
function readBlockScalar(all, i, header, parentIndent) {
  const match = BLOCK_HEADER.exec(header)
  if (match === null) {
    throw new YamlUnsupported(`unsupported block scalar header "${header}"`, all[Math.max(0, i - 1)]?.lineNo)
  }
  const style = match[1]
  const indicator = match[3]
  const explicit = match[2] === '' ? null : Number(match[2])

  let baseline = explicit === null ? null : parentIndent + explicit
  const rows = []
  let cursor = i
  for (; cursor < all.length; cursor++) {
    const record = all[cursor]
    if (record.kind === 'blank') {
      rows.push('')
      continue
    }
    if (record.indent <= parentIndent) break
    if (baseline === null) baseline = record.indent
    if (record.indent < baseline) break
    // Anything at or below the block's own indent level is literal text, even
    // when it looks like a comment or a `key:` pair.
    rows.push(`${' '.repeat(record.indent - baseline)}${record.text}`)
  }

  let end = rows.length
  while (end > 0 && rows[end - 1] === '') end--
  const trailing = rows.length - end
  const kept = rows.slice(0, end)
  const text = style === '|' ? kept.join('\n') : foldLines(kept)

  let value
  if (kept.length === 0) {
    value = indicator === '+' ? '\n'.repeat(Math.max(0, trailing - 1)) : ''
  } else if (indicator === '-') {
    value = text
  } else if (indicator === '+') {
    value = `${text}${'\n'.repeat(trailing + 1)}`
  } else {
    value = `${text}\n`
  }
  return { value, next: cursor }
}

/** Skip a plain scalar's continuation lines; the value itself was already read. */
function skipBlock(all, from, indent) {
  let cursor = from + 1
  for (;;) {
    const ahead = nextContent(all, cursor)
    if (ahead >= all.length) return ahead
    const record = all[ahead]
    if (record.indent <= indent) return ahead
    if (SEQUENCE.test(record.text) || KEY.test(record.text)) return ahead
    cursor = ahead + 1
  }
}

/**
 * Fold `>` block scalar lines.
 *
 * Single breaks become spaces and blank lines become newlines — but YAML also
 * says a MORE-INDENTED line is literal text, so the breaks around it survive
 * folding. That rule is not decoration here: `!!js >-` blocks in real bundle
 * patches are multi-line arrow functions, and folding their body into one line
 * is survivable while folding it into a comment (a `//` continuation) is not.
 * Keeping the indent rule means the expression is reproduced as written.
 */
function foldLines(lines) {
  const indented = lines.map((line) => line !== '' && /^\s/.test(line))
  let out = ''
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (index === 0) { out = line; continue }
    if (line === '') { out += '\n'; continue }
    if (lines[index - 1] === '') { out += line; continue }
    if (indented[index] || indented[index - 1]) { out += `\n${line}`; continue }
    out += ` ${line}`
  }
  return out
}

/** Return the content records at `indent` from index `i`, skipping blanks and comments. */
function nextContent(all, i) {
  let cursor = i
  while (cursor < all.length && all[cursor].kind !== 'content') cursor++
  return cursor
}

/**
 * Parse the block that begins at record `i`.
 * @returns the value and the index after the block.
 */
function parseBlock(all, i, indent) {
  const first = nextContent(all, i)
  if (first >= all.length) return { value: null, next: first }
  const record = all[first]
  if (record.indent < indent) return { value: null, next: first }
  if (record.indent > indent) indent = record.indent
  if (SEQUENCE.test(record.text)) return parseSequence(all, first, indent)
  return parseMapping(all, first, indent)
}

function parseSequence(all, i, indent) {
  const items = []
  let cursor = i
  for (;;) {
    cursor = nextContent(all, cursor)
    if (cursor >= all.length) break
    const record = all[cursor]
    if (record.indent !== indent) break
    const match = SEQUENCE.exec(record.text)
    if (match === null) break

    const rest = stripComment(match[2]).trim()
    if (rest === '') {
      const nested = parseBlock(all, cursor + 1, indent + 1)
      items.push(nested.value)
      cursor = nested.next
      continue
    }

    // `- key: value` starts a mapping whose remaining keys sit at indent + 2.
    if (KEY.test(rest) || /^\s*[-]/.test(rest)) {
      const inline = parseMapping(all, cursor, indent + 2, {
        text: rest,
        lineNo: record.lineNo,
      })
      items.push(inline.value)
      cursor = inline.next
      continue
    }

    if (rest[0] === '|' || rest[0] === '>') {
      const block = readBlockScalar(all, cursor + 1, rest, indent)
      items.push(block.value)
      cursor = block.next
      continue
    }

    // Scalar item, possibly folded over continuation lines.
    const { value, next } = readScalarAt(all, cursor, rest, indent)
    items.push(value)
    cursor = next
  }
  return { value: items, next: cursor }
}

function parseMapping(all, i, indent, pending) {
  const object = {}
  let cursor = i
  let seed = pending

  for (;;) {
    let key
    let valueText
    let lineNo
    if (seed !== undefined) {
      const match = KEY.exec(seed.text)
      if (match === null) throw new YamlUnsupported(`expected "key: value", got "${seed.text}"`, seed.lineNo)
      key = keyOf(match[1])
      valueText = match[2] === undefined ? '' : stripComment(match[2]).trim()
      lineNo = seed.lineNo
      seed = undefined
      // The seed line is consumed; continue from the record after it.
      cursor = i + 1
    } else {
      cursor = nextContent(all, cursor)
      if (cursor >= all.length) break
      const record = all[cursor]
      if (record.indent !== indent) break
      if (SEQUENCE.test(record.text)) break
      const match = KEY.exec(record.text)
      if (match === null) break
      key = keyOf(match[1])
      valueText = match[2] === undefined ? '' : stripComment(match[2]).trim()
      lineNo = record.lineNo
      cursor += 1
    }

    if (valueText === '') {
      // Either a nested block or an explicit null.
      const ahead = nextContent(all, cursor)
      if (ahead < all.length && all[ahead].indent > indent) {
        const nested = parseBlock(all, cursor, all[ahead].indent)
        object[key] = nested.value
        cursor = nested.next
      } else if (ahead < all.length && all[ahead].indent === indent && SEQUENCE.test(all[ahead].text)) {
        // A sequence may sit at the parent's indent, which YAML allows.
        const nested = parseSequence(all, ahead, indent)
        object[key] = nested.value
        cursor = nested.next
      } else {
        object[key] = null
      }
      continue
    }

    if (valueText[0] === '|' || valueText[0] === '>') {
      const block = readBlockScalar(all, cursor, valueText, indent)
      object[key] = block.value
      cursor = block.next
      continue
    }
    if (valueText[0] === '&' || valueText[0] === '*') {
      throw new YamlUnsupported('anchors and aliases are not supported', lineNo)
    }
    if (valueText.startsWith('!!js')) {
      const body = valueText.slice('!!js'.length).trim()
      // `!!js >-` is the common shape: the tag applies to a BLOCK scalar, so the
      // `>` must be honoured as a header rather than read as a literal ">".
      if (body[0] === '|' || body[0] === '>') {
        const block = readBlockScalar(all, cursor, body, indent)
        object[key] = new JsExpression(String(block.value).replace(/\n$/, ''))
        cursor = block.next
        continue
      }
      const { value } = readScalarAt(all, cursor - 1, body, indent, cursor)
      object[key] = new JsExpression(typeof value === 'string' ? value : String(value ?? ''))
      cursor = skipBlock(all, cursor - 1, indent)
      continue
    }
    if (valueText[0] === '!') {
      throw new YamlUnsupported(`the tag "${valueText.split(/\s/)[0]}" is not supported`, lineNo)
    }

    const { value, next } = readScalarAt(all, cursor - 1, valueText, indent, cursor)
    object[key] = value
    cursor = next
  }

  return { value: object, next: cursor }
}

/**
 * Read the scalar whose first fragment is `valueText`.
 *
 * Continuation lines are those indented deeper than the owning key that are
 * neither a `key:` pair nor a `- ` item; YAML folds their line breaks into
 * spaces. This is what the model catalogue descriptions in a real profile
 * patch rely on.
 */
function readScalarAt(all, recordIndex, valueText, indent, from) {
  const lineNo = all[recordIndex].lineNo
  const quoted = valueText[0] === "'" || valueText[0] === '"'
  let text = valueText
  let cursor = from === undefined ? recordIndex + 1 : from

  for (;;) {
    const ahead = nextContent(all, cursor)
    if (ahead >= all.length) break
    const record = all[ahead]
    if (record.indent <= indent) break
    if (SEQUENCE.test(record.text)) break
    if (KEY.test(record.text) && !quoted) break
    if (!quoted && (record.text[0] === '&' || record.text[0] === '*' || record.text[0] === '!')) break

    const fragment = stripComment(record.text).trim()
    if (quoted) {
      text += ` ${fragment}`
      const closed = quoted && (
        (valueText[0] === "'" && text.trimEnd().endsWith("'") && text.trimEnd() !== "'")
        || (valueText[0] === '"' && text.trimEnd().endsWith('"') && text.trimEnd() !== '"')
      )
      cursor = ahead + 1
      if (closed) break
      continue
    }
    text += ` ${fragment}`
    cursor = ahead + 1
  }

  if (quoted) {
    try {
      return { value: readQuoted(text.trim(), lineNo).value, next: cursor }
    } catch {
      // A quote that never closes: fall back to the raw fragment.
      return { value: text.trim(), next: cursor }
    }
  }
  const flow = readFlow(text, lineNo)
  if (flow !== null) return { value: flow.value, next: cursor }
  return { value: scalarOf(text), next: cursor }
}

/**
 * Parse one YAML document from this subset.
 * @throws {@link YamlUnsupported} for syntax outside the subset.
 */
export function parse(text) {
  if (typeof text !== 'string') throw new YamlUnsupported('expected a string')
  const all = records(text)
  const first = nextContent(all, 0)
  if (first >= all.length) return null
  const parsed = parseBlock(all, first, all[first].indent)
  return parsed.value
}

// ---------------------------------------------------------------------------
// Serializer
// ---------------------------------------------------------------------------

const PLAIN = /^[A-Za-z0-9_./+\-][A-Za-z0-9_./+:\-]*$/
const RESERVED = /^(true|false|null|yes|no|on|off|True|False|Null|True|FALSE|NULL|~)$/

/** Render a string so this parser and any YAML reader see the same value. */
function quoteString(value) {
  if (value === '') return "''"
  if (PLAIN.test(value) && !RESERVED.test(value) && !/^\d/.test(value)) return value
  return `'${value.replace(/'/g, "''")}'`
}

/** Render one scalar. */
/**
 * A Cordis `!!js` config value: a JavaScript expression DSH evaluates at boot.
 *
 * It is a value type, not a string, so that (a) export writes it back verbatim
 * instead of quoting it into a dead string, and (b) code that walks a config
 * cannot mistake it for user text and rewrite it (docs/v1-03 §4.1).
 */
export class JsExpression {
  /** @param expression - the JavaScript source, without the tag. */
  constructor(expression) {
    this.expression = String(expression)
  }

  toString() {
    return `!!js ${this.expression}`
  }
}

export function scalarToYaml(value) {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null'
  if (value instanceof JsExpression) return `!!js ${value.expression}`
  return quoteString(String(value))
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Render a mapping body at `indent`, one key per line. */
function mappingToLines(object, indent) {
  const pad = ' '.repeat(indent)
  const lines = []
  for (const [key, value] of Object.entries(object)) {
    const label = `${pad}${quoteString(key)}:`
    if (Array.isArray(value)) {
      if (value.length === 0) { lines.push(`${label} []`); continue }
      lines.push(label)
      for (const item of value) lines.push(...itemToLines(item, indent + 2))
      continue
    }
    if (isPlainObject(value)) {
      if (Object.keys(value).length === 0) { lines.push(`${label} {}`); continue }
      lines.push(label)
      lines.push(...mappingToLines(value, indent + 2))
      continue
    }
    lines.push(`${label} ${scalarToYaml(value)}`)
  }
  return lines
}

/** Render one sequence item at `indent`, keeping `- ` on the first line. */
function itemToLines(item, indent) {
  const pad = ' '.repeat(indent)
  if (Array.isArray(item)) {
    if (item.length === 0) return [`${pad}- []`]
    const lines = [`${pad}-`]
    for (const nested of item) lines.push(...itemToLines(nested, indent + 2))
    return lines
  }
  if (isPlainObject(item)) {
    const entries = Object.entries(item)
    if (entries.length === 0) return [`${pad}- {}`]
    const body = mappingToLines(item, indent + 2)
    body[0] = `${pad}- ${body[0].slice(indent + 2)}`
    return body
  }
  return [`${pad}- ${scalarToYaml(item)}`]
}

/**
 * Serialize a value this module can parse back.
 * @param value - usually an array of patch entries.
 * @param options.header - comment lines written above the document.
 */
export function serialize(value, options) {
  const lines = []
  for (const line of options?.header ?? []) lines.push(line.startsWith('#') ? line : `# ${line}`)
  if (lines.length > 0) lines.push('')

  if (Array.isArray(value)) {
    if (value.length === 0) lines.push('[]')
    else for (const item of value) lines.push(...itemToLines(item, 0))
  } else if (isPlainObject(value)) {
    if (Object.keys(value).length === 0) lines.push('{}')
    else lines.push(...mappingToLines(value, 0))
  } else {
    lines.push(scalarToYaml(value))
  }
  return `${lines.join('\n')}\n`
}

// ---------------------------------------------------------------------------
// Entry locator (line ranges only — the merge never round-trips user text)
// ---------------------------------------------------------------------------

/**
 * Locate every addressable patch entry in `text` by its id.
 *
 * A top-level `- ` block is addressable either directly (`- id: x`) or through
 * its `insert` children (`- insert: [{id: x}]`); both forms appear in a real
 * profile, so both are indexed. Nested group entries are indexed at their own
 * id as well.
 *
 * @returns `{ id, startLine, endLine, indent }` with 0-based indexes and an
 * inclusive `startLine`, exclusive `endLine`.
 */
export function locateEntries(text) {
  const all = records(text)
  const found = []
  const lines = text.split('\n')

  // Top-level blocks: the first content line begins the block; the block ends
  // at the next content line with the same indent that starts a new `- ` item.
  const starts = []
  for (let index = 0; index < all.length; index++) {
    const record = all[index]
    if (record.kind !== 'content') continue
    if (record.indent !== 0) continue
    if (!SEQUENCE.test(record.text)) continue
    starts.push(index)
  }

  for (let position = 0; position < starts.length; position++) {
    const from = starts[position]
    const to = position + 1 < starts.length ? starts[position + 1] : all.length
    const startLine = all[from].lineNo - 1
    let endLine = lines.length
    for (let index = to; index < all.length; index++) {
      if (all[index].kind === 'content') { endLine = all[index].lineNo - 1; break }
    }
    // Trim trailing blank lines from the block.
    while (endLine > startLine + 1 && (lines[endLine - 1] ?? '').trim() === '') endLine--

    let parsed
    try {
      parsed = parse(lines.slice(startLine, endLine).join('\n'))
    } catch {
      continue
    }
    const entry = Array.isArray(parsed) ? parsed[0] : parsed
    if (entry === null || typeof entry !== 'object') continue

    const ids = new Set()
    if (typeof entry.id === 'string' && entry.id !== '') ids.add(entry.id)
    if (Array.isArray(entry.insert)) {
      for (const child of entry.insert) {
        if (child !== null && typeof child === 'object' && typeof child.id === 'string' && child.id !== '') {
          ids.add(child.id)
        }
      }
    }
    for (const id of ids) found.push({ id, startLine, endLine, indent: 0 })
  }

  return found
}
