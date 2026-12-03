/**
 * Minimal SemVer: parse, compare, satisfies, and the range generator the packer
 * uses.
 *
 * Why hand-rolled (decision D1): dsh-modpack declares zero runtime dependencies
 * so it works in profiles that carry no `semver` package and survives DSH minor
 * upgrades. The subset below is exactly what `plugins.txt` and `metadata.json`
 * need — nothing more. Unsupported range syntaxes make `satisfies` return
 * `false` and are reported by `unsupportedRange` rather than silently
 * misinterpreted.
 */

const NUM = /^\d+$/

/** Identity of one parsed version. */
export function parse(version) {
  if (typeof version !== 'string') return null
  let text = version.trim()
  if (text === '') return null
  // Tolerate a leading `v` (npm allows `v1.2.3` in several places).
  if (text[0] === 'v' || text[0] === 'V') text = text.slice(1)
  // Drop build metadata; it never participates in comparison.
  const plus = text.indexOf('+')
  if (plus !== -1) text = text.slice(0, plus)
  const dash = text.indexOf('-')
  const core = dash === -1 ? text : text.slice(0, dash)
  const preText = dash === -1 ? '' : text.slice(dash + 1)
  const parts = core.split('.')
  if (parts.length !== 3) return null
  const [major, minor, patch] = parts.map((part) => (NUM.test(part) ? Number(part) : NaN))
  if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch)) return null
  const prerelease = preText === '' ? [] : preText.split('.')
  for (const id of prerelease) {
    if (id === '') return null
    if (!NUM.test(id) && !/^[0-9A-Za-z-]+$/.test(id)) return null
  }
  return { major, minor, patch, prerelease }
}

/** Render a parsed version back to text. */
export function format(version) {
  const core = `${version.major}.${version.minor}.${version.patch}`
  return version.prerelease.length === 0 ? core : `${core}-${version.prerelease.join('.')}`
}

function compareIdentifier(a, b) {
  const aNum = NUM.test(a)
  const bNum = NUM.test(b)
  if (aNum && bNum) return Math.sign(Number(a) - Number(b))
  if (aNum) return -1
  if (bNum) return 1
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Compare two parsed versions.
 * @returns negative when `a` precedes `b`, 0 when equal, positive when it follows.
 */
export function compare(a, b) {
  // Accept text as well as parsed versions: callers sort version strings often
  // enough that making them parse first is a papercut, and an unparsable side
  // is reported rather than silently treated as 0.0.0.
  const left = typeof a === 'string' ? parse(a) : a
  const right = typeof b === 'string' ? parse(b) : b
  if (left === null || right === null) {
    throw new TypeError(`compare needs two versions; got ${JSON.stringify([a, b])}`)
  }
  return compareParsed(left, right)
}

function compareParsed(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return Math.sign(a[key] - b[key])
  }
  // A version with a prerelease precedes the same core without one (SemVer §11.4).
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const length = Math.max(a.prerelease.length, b.prerelease.length)
  for (let index = 0; index < length; index++) {
    const left = a.prerelease[index]
    const right = b.prerelease[index]
    if (left === undefined) return -1
    if (right === undefined) return 1
    const order = compareIdentifier(left, right)
    if (order !== 0) return order
  }
  return 0
}

const COMPARATOR = /^(>=|<=|>|<|=)?\s*(.+)$/

/** One `[operator] version` comparator inside a range alternative. */
function parseComparator(text) {
  const match = COMPARATOR.exec(text.trim())
  if (match === null) return null
  const operator = match[1] ?? '='
  const body = match[2].trim()
  if (body === '*') return { operator: '*', version: null }
  const version = parse(body)
  if (version === null) return null
  return { operator, version }
}

/**
 * Parse one range alternative into a comparator list.
 * @returns the comparators, or `null` when the alternative uses syntax this
 * implementation deliberately does not support (x-ranges, hyphen ranges, `||`
 * inside one alternative, npm dist-tags).
 */
function parseAlternative(text) {
  const trimmed = text.trim()
  if (trimmed === '' || trimmed === '*' || trimmed === 'x' || trimmed === 'X') {
    return { kind: 'comparators', comparators: [] }
  }
  // npm dist-tags (`latest`, `beta`) and URLs are not ranges.
  if (!/[\d*]/.test(trimmed)) return null

  // `^1.2.3` and `~1.2.3` expand to comparator pairs.
  if (trimmed.startsWith('^')) {
    const base = parse(trimmed.slice(1))
    if (base === null) return null
    return { kind: 'caret', version: base }
  }
  if (trimmed.startsWith('~')) {
    const base = parse(trimmed.slice(1).replace(/^>/, ''))
    if (base === null) return null
    return { kind: 'tilde', version: base }
  }

  const pieces = trimmed.split(/\s+/)
  const comparators = []
  for (const piece of pieces) {
    const comparator = parseComparator(piece)
    if (comparator === null) return null
    comparators.push(comparator)
  }
  return { kind: 'comparators', comparators }
}

/** True when `version` is inside the comparator list of one alternative. */
function alternativeSatisfies(version, alternative, options) {
  const includePrerelease = options?.includePrerelease === true

  // SemVer §11: a version with a prerelease only satisfies a range that names a
  // prerelease of the same core, unless the caller opts into prereleases.
  if (version.prerelease.length > 0 && !includePrerelease) {
    const sameCore = alternative.kind === 'caret' || alternative.kind === 'tilde'
      ? alternative.version
      : alternative.comparators.map((comparator) => comparator.version).find((candidate) =>
        candidate !== null
        && candidate.major === version.major
        && candidate.minor === version.minor
        && candidate.patch === version.patch
        && candidate.prerelease.length > 0)
    if (sameCore === undefined) return false
  }

  if (alternative.kind === 'caret') {
    if (compare(version, alternative.version) < 0) return false
    const base = alternative.version
    // Caret on 0.x is the narrow case: ^0.2.3 := >=0.2.3 <0.3.0.
    const upper = base.major > 0
      ? { major: base.major + 1, minor: 0, patch: 0, prerelease: [] }
      : base.minor > 0
        ? { major: 0, minor: base.minor + 1, patch: 0, prerelease: [] }
        : { major: 0, minor: 0, patch: base.patch + 1, prerelease: [] }
    return compare(version, upper) < 0
  }

  if (alternative.kind === 'tilde') {
    if (compare(version, alternative.version) < 0) return false
    const base = alternative.version
    const upper = { major: base.major, minor: base.minor + 1, patch: 0, prerelease: [] }
    return compare(version, upper) < 0
  }

  for (const comparator of alternative.comparators) {
    if (comparator.operator === '*') continue
    const order = compare(version, comparator.version)
    switch (comparator.operator) {
      case '=': if (order !== 0) return false; break
      case '>': if (order <= 0) return false; break
      case '>=': if (order < 0) return false; break
      case '<': if (order >= 0) return false; break
      case '<=': if (order > 0) return false; break
      default: return false
    }
  }
  return true
}

/**
 * Whether `version` satisfies `range`.
 *
 * Supported syntax: exact, `^x.y.z`, `~x.y.z`, comparator chains
 * (`>=1.2.3 <2.0.0`), `*`, and `||` between alternatives. Anything else
 * (x-ranges such as `1.2.x`, hyphen ranges, dist-tags) returns `false`; see
 * {@link unsupportedRange} to tell "does not match" from "cannot check".
 */
export function satisfies(versionText, rangeText, options) {
  const version = parse(versionText)
  if (version === null) return false
  if (typeof rangeText !== 'string' || rangeText.trim() === '') return false
  const alternatives = rangeText.split('||')
  const parsed = []
  for (const alternativeText of alternatives) {
    const alternative = parseAlternative(alternativeText)
    if (alternative === null) return false
    parsed.push(alternative)
  }
  if (parsed.length === 0) return false
  return parsed.some((alternative) => alternativeSatisfies(version, alternative, options))
}

/**
 * Name the syntax {@link satisfies} cannot check, so callers can warn instead of
 * treating the range as simply not matching.
 * @returns a short label, or `null` when every alternative is supported.
 */
export function unsupportedRange(rangeText) {
  if (typeof rangeText !== 'string' || rangeText.trim() === '') return 'empty'
  for (const alternativeText of rangeText.split('||')) {
    if (parseAlternative(alternativeText) === null) return alternativeText.trim()
  }
  return null
}

/** True when `text` is a version this module can parse. */
export function isValid(versionText) {
  return parse(versionText) !== null
}

/**
 * Sort version strings ascending; unparsable entries are dropped.
 * @returns a new array.
 */
export function sortVersions(versions) {
  return versions
    .map((text) => ({ text, version: parse(text) }))
    .filter((entry) => entry.version !== null)
    .sort((left, right) => compare(left.version, right.version))
    .map((entry) => entry.text)
}

/** The smallest version in `versions`, or `null` when none parses. */
export function minVersion(versions) {
  const sorted = sortVersions(versions)
  return sorted.length === 0 ? null : sorted[0]
}

/** The largest version in `versions`, or `null` when none parses. */
export function maxVersion(versions) {
  const sorted = sortVersions(versions)
  return sorted.length === 0 ? null : sorted[sorted.length - 1]
}

/**
 * Build the `>=lower <upper` pair that spans `versions`.
 *
 * Used by the packer for the DSH compatibility range and for a plugin whose
 * compatible versions straddle a major boundary; see docs/v1-02 §3.1.
 */
export function spanRange(versions) {
  const sorted = sortVersions(versions)
  if (sorted.length === 0) return null
  const lower = parse(sorted[0])
  const upperBase = parse(sorted[sorted.length - 1])
  const upper = { major: upperBase.major + 1, minor: 0, patch: 0, prerelease: [] }
  return `>=${format(lower)} <${format(upper)}`
}

/**
 * Range that admits every compatible version a plugin published.
 *
 * Rules (docs/v1-02 §3.1):
 * - one version           → that exact version
 * - contiguous same-major → `^<lowest compatible>`
 * - straddling majors     → `>=<lowest> <nextMajorOfHighest>.0.0`
 * - nothing compatible    → `null` (the caller decides how to degrade)
 *
 * @param versions - every published version, as text.
 * @param isCompatible - predicate over one version text.
 */
export function rangeFromVersions(versions, isCompatible) {
  const compatible = versions.filter((text) => isValid(text) && isCompatible(text))
  if (compatible.length === 0) return null
  const sorted = sortVersions(compatible)
  const lowest = parse(sorted[0])
  const highest = parse(sorted[sorted.length - 1])
  if (sorted.length === 1) return sorted[0]
  if (lowest.major === highest.major && lowest.minor === highest.minor) {
    // One minor line only: the caret already covers exactly this window.
    return `^${format(lowest)}`
  }
  if (lowest.major === highest.major && lowest.major > 0) {
    return `^${format(lowest)}`
  }
  if (lowest.major === 0 && highest.major === 0) {
    // 0.x: a caret would clip at the next minor, so name the window explicitly.
    return `>=${format(lowest)} <0.${highest.minor + 1}.0`
  }
  return `>=${format(lowest)} <${highest.major + 1}.0.0`
}

/**
 * The version a peer/engine range names as its floor, for reporting.
 * @returns the lowest version satisfying `range` among `candidates`, or `null`.
 */
export function lowestSatisfying(candidates, range) {
  const matching = candidates.filter((text) => satisfies(text, range, { includePrerelease: true }))
  return minVersion(matching)
}
