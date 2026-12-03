/**
 * `plugins.txt` — the human-editable plugin list of a modpack.
 *
 * One plugin per line:
 *
 *     <spec>  # <exactVersion>
 *
 * The version after ` # ` is a *pin*: the packer writes it so a modpack can
 * reproduce exactly what it was built from, and the installer installs that
 * version rather than whatever is newest. A line without it installs the range
 * resolved at install time (docs/v1-02 §1).
 *
 * HACK (decision H3, docs/v1-09 §10): the separator cannot be
 * `line.split('#')[0]`, because four plugins on this machine carry a `#` of
 * their own inside a git spec (`git+ssh://git@host/repo.git#<commit>`) and a
 * tarball URL may carry a fragment too. The rule is therefore: take the LAST
 * `#` that is preceded by whitespace; everything left of it is the spec,
 * everything right is the pin. A `#` glued to the spec (`...#abc1234`) stays
 * part of the spec.
 */

/** Parsed form of one line. */
export class PluginLineError extends Error {
  constructor(message, lineNo, text) {
    super(`plugins.txt:${lineNo}: ${message}${text === undefined ? '' : ` — ${JSON.stringify(text)}`}`)
    this.name = 'PluginLineError'
    this.lineNo = lineNo
    this.text = text
  }
}

// Order matters: a tarball URL also looks like an https URL, so the archive
// suffix is tested first. A local path is tested before the git shorthands so
// `./x.tgz` stays a path rather than becoming a tarball URL.
const SPEC_SHAPES = [
  { kind: 'path', pattern: /^(\.{0,2}\/|~\/|[A-Za-z]:[\\/]|\/)/ },
  { kind: 'tarball', pattern: /\.(tgz|tar\.gz|tar)(?:#.*)?$/i },
  { kind: 'git', pattern: /^(git\+)?(ssh|https?|git|file):\/\// },
  { kind: 'git', pattern: /^git@[^:]+:/ },
  { kind: 'git', pattern: /^[^\s/]+\/[^\s/]+#[\w./-]+$/ },
]

/**
 * Classify a spec by shape.
 *
 * A registry spec may carry a range after `@`, and that range may contain
 * spaces (`@scope/name@>=1.0.0 <2.0.0`), which npm accepts. Those spaces never
 * confuse the pin separator because only a `#' preceded by whitespace counts.
 *
 * @returns `'registry' | 'git' | 'tarball' | 'path'`, or `null` when it is not
 * an install spec this module accepts.
 */
export function classifySpec(spec) {
  const text = spec.trim()
  if (text === '') return null
  for (const shape of SPEC_SHAPES) {
    if (shape.pattern.test(text)) return shape.kind
  }
  // scoped or plain package, optionally followed by `@<range>`.
  const name = /^(?:@[^/@\s]+\/)?[A-Za-z0-9][A-Za-z0-9._-]*/.exec(text)
  if (name === null) return null
  const rest = text.slice(name[0].length)
  if (rest === '') return 'registry'
  if (rest[0] !== '@') return null
  const range = rest.slice(1).trim()
  if (range === '') return null
  // Reject anything that could be shell syntax or another spec glued on.
  if (/[;&|<>`$]/.test(range.replace(/[<>]=?/g, ''))) return null
  return 'registry'
}

/**
 * Split a line into its spec and its version pin.
 * @returns `{ kind, spec, pin? }`; `pin` is the exact version, absent when the
 * line names none.
 */
export function parseLine(text, lineNo) {
  const trimmed = text.trim()
  // `\s#` — the pin separator. `indexOf(' #')` cannot be used because the
  // separator may be a tab, so scan for a whitespace-preceded '#' from the end.
  let cut = -1
  for (let index = trimmed.length - 1; index > 0; index--) {
    if (trimmed[index] === '#' && /\s/.test(trimmed[index - 1])) { cut = index; break }
  }
  const specText = (cut === -1 ? trimmed : trimmed.slice(0, cut)).trim()
  const pinText = cut === -1 ? '' : trimmed.slice(cut + 1).trim()

  // The spec itself may still carry a fragment (`#commit`); that is fine, it
  // was not whitespace-preceded.
  const kind = classifySpec(specText)
  if (kind === null) throw new PluginLineError('not an install spec', lineNo, text)

  if (pinText !== '' && /\s/.test(pinText)) {
    // A pin is one token. When the platform is Windows a range with spaces can
    // reach here after a `#` that is really part of a comment; report it rather
    // than guess which half the author meant.
    throw new PluginLineError('version pin must be one token', lineNo, text)
  }
  const pin = pinText === '' ? undefined : pinText
  if (pin !== undefined && !/^[A-Za-z0-9.+-]+$/.test(pin)) {
    throw new PluginLineError('version pin is not a version or dist-tag', lineNo, text)
  }
  return { kind, spec: specText, pin }
}

/**
 * Parse a whole `plugins.txt`.
 *
 * Blank lines and `#` comments are skipped; a line may also carry a trailing
 * `# comment` only when it has a pin (otherwise the `#` would be a pin).
 *
 * @returns `{ plugins, warnings }` — `warnings` records lines that parsed but
 * look suspicious (e.g. a registry spec without a pin).
 */
export function parse(text) {
  const plugins = []
  const warnings = []
  const errors = []
  const seen = new Map()
  const lines = String(text ?? '').split('\n')

  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index].replace(/\r$/, '')
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    let parsed
    try {
      parsed = parseLine(raw, index + 1)
    } catch (error) {
      errors.push({ lineNo: index + 1, text: raw, message: error.message })
      continue
    }
    const first = seen.get(parsed.spec)
    if (first !== undefined) {
      errors.push({
        lineNo: index + 1,
        text: raw,
        message: `duplicate spec, already listed on line ${first}`,
      })
      continue
    }
    seen.set(parsed.spec, index + 1)
    if (parsed.kind === 'registry' && parsed.pin === undefined) {
      warnings.push({
        lineNo: index + 1,
        text: raw,
        message: 'registry spec without a version pin; the installer resolves the range at install time',
      })
    }
    plugins.push({ ...parsed, lineNo: index + 1, text: raw })
  }

  return { plugins, warnings, errors }
}

/**
 * The package name inside a spec, without its range or fragment.
 * @returns the bare name (`@scope/name` keeps its scope), or `null`.
 */
export function packageNameOf(spec) {
  const text = spec.trim()
  if (text === '') return null
  const kind = classifySpec(text)
  if (kind === 'git') return nameFromGitSpec(text)
  // A path or a tarball URL names a FILE, and a file name is not a package
  // name. Returning null here is the honest answer; callers that need the name
  // read it out of the archive instead of guessing.
  if (kind !== 'registry') return null
  const at = text.startsWith('@') ? text.indexOf('@', 1) : text.indexOf('@')
  return at === -1 ? text : text.slice(0, at)
}

/**
 * The repository name inside a git spec, which is the package name for the
 * overwhelming majority of DSH plugins (and the fallback docs/v1-02 §4
 * promises).
 *
 * `git+https://github.com/o/dsh-thing.git#abc` → `dsh-thing`
 * `git+ssh://git@host/o/dsh-thing`          → `dsh-thing`
 * `git@github.com:o/dsh-thing.git`          → `dsh-thing`
 * `o/dsh-thing#abc`                         → `dsh-thing`
 *
 * @returns the name, or `null` when the spec has no repository segment.
 */
function nameFromGitSpec(spec) {
  // Drop the `#fragment` first: a commit hash must never reach the name.
  const withoutFragment = spec.split('#')[0]
  // Strip scheme and host, leaving the path; `git@host:owner/repo` has a colon
  // instead of a slash after the host.
  const path = withoutFragment
    .replace(/^(git\+)?(ssh|https?|git|file):\/\//, '')
    .replace(/^[^/]*@?[^/:]*:/, '')
  const segments = path.split('/').filter((segment) => segment !== '')
  if (segments.length === 0) return null
  const last = segments[segments.length - 1]
  const name = last.endsWith('.git') ? last.slice(0, -4) : last
  return name === '' ? null : name
}

/** The range written after `@` in a registry spec, or `undefined`. */
export function rangeOf(spec) {
  const name = packageNameOf(spec)
  if (name === null) return undefined
  const rest = spec.trim().slice(name.length)
  return rest.startsWith('@') ? rest.slice(1) : undefined
}

/** One canonical line. `pin` overrides the range already inside the spec. */
export function formatPlugin(spec, pin) {
  const text = spec.trim()
  return pin === undefined ? text : `${text}  # ${pin}`
}

/**
 * Serialize a plugin list back to text.
 * @param plugins - every entry, in order.
 * @param options.header - comment lines above the list.
 */
export function serialize(plugins, options) {
  const lines = []
  for (const line of options?.header ?? []) lines.push(line.startsWith('#') ? line : `# ${line}`)
  if (lines.length > 0) lines.push('')
  for (const plugin of plugins) lines.push(formatPlugin(plugin.spec, plugin.pin))
  return `${lines.join('\n')}\n`
}
