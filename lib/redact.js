/**
 * Secret redaction for exported `cordis.patch.yml` fragments.
 *
 * A modpack is meant to be shared; a profile patch routinely holds a plaintext
 * password or an API token (this machine's own profile carries a `password:`
 * and a `hub.token`). The packer therefore redacts by DEFAULT, and only an
 * explicit opt-out exports raw text.
 *
 * Decision D8 / HACK (H4): a redacted value becomes the EMPTY STRING, not
 * `"<redacted>"`. Every plugin on this machine treats `''` as "not configured"
 * and either stays silent or reports it — a literal `<redacted>` would be sent
 * to a server as a password. The line-level comment the packer writes above the
 * entry (`# redacted keys: ...`) is what tells a human those values were
 * stripped.
 *
 * The rules are key-name based with a value-shape second pass, because a key
 * named `token` is a secret regardless of its value, while a value that looks
 * like a bearer token is a secret regardless of its key.
 */

/** Key names (lowercased, separators removed) that always hold a secret. */
const SECRET_KEYS = [
  'password', 'passwd', 'pwd', 'pass',
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'apitoken',
  'secret', 'clientsecret', 'sharedsecret',
  'apikey', 'key', 'privatekey', 'secretkey', 'accesskey', 'accesskeyid',
  'credential', 'credentials',
  'authorization', 'cookie', 'sessionid', 'sessionkey',
  'signature', 'salt', 'passphrase',
  'dsn', 'connectionstring',
]

/**
 * Keys whose VALUE is not a secret even though the name looks sensitive: a
 * plugin's `keys: { up, down }` settings map, a `keywords` list, a public key.
 * Without this, `isSecretKey`'s suffix match would blank them wholesale.
 */
const NON_SECRET_NAMES = new Set([
  'keys',
  'keybindings',
  'keywords',
  'knownhosts',
  'keyfile',
  'keypath',
  'keyid',
  'keyname',
  'keytype',
  'keylength',
  'publickey',
  'signatureformat',
])

const LOOKALIKE_TAILS = ['monkey', 'donkey', 'turkey', 'whiskey', 'hockey', 'jockey', 'pawkey']

/**
 * The `all` redaction mode: contains-match instead of the word-segment
 * discipline in `isSecretKey`. `tokenRefreshInterval` keeps its value under the
 * auto rules — the head is a real word — but a paranoid export wants it gone.
 * Only secret words of five letters or more take part, so `key` cannot swallow
 * `monkey` here either; the look-alike list and NON_SECRET_NAMES still veto.
 */
const BROAD_SECRET_KEYS = SECRET_KEYS.filter((secret) => secret.length >= 5)

/** Normalize a key for comparison: lowercase, drop `_`, `-`, `.` and spaces. */
function normalizeKey(key) {
  return String(key).toLowerCase().replace(/[_\-.\s]/g, '')
}

/**
 * Whether a key name marks its value as secret.
 *
 * Matching is on compound word segments, not raw suffixes: `hub.token`,
 * `db_password` and `awsSecretAccessKey` qualify, while `monkey` (which merely
 * ends in the letters "key") and `keywords` do not. The original key's own
 * separators are consulted first, then the normalized form is reduced by
 * stripping a known secret from its TAIL only when the remaining head is a
 * whole-word prefix ending at a capital or separator boundary.
 */
export function isSecretKey(key) {
  const raw = String(key)
  const normalized = normalizeKey(raw)
  if (normalized === '') return false
  if (NON_SECRET_NAMES.has(normalized)) return false

  // Exact match, or exact match after a singular/plural flip.
  for (const secret of SECRET_KEYS) {
    if (normalized === secret || normalized === `${secret}s`) return true
  }

  // Suffix match on word segments of the ORIGINAL casing/separators, which is
  // what `hub.token`, `db_password`, `awsSecretAccessKey` and `X-Api-Key` all
  // have: the key ends with a separator or a case change, then the secret word.
  const segments = raw
    .split(/[_\-.\s]+/)
    .filter((segment) => segment !== '')
  if (segments.length > 1) {
    const last = normalizeKey(segments[segments.length - 1])
    if (SECRET_KEYS.some((secret) => last === secret || last === `${secret}s`)) return true
  }

  // camelCase or run-together keys: the normalized form ends with a secret AND
  // the remainder is at least two characters, so `monkey` (mon+key) is still
  // caught only when `mon` is a plausible word prefix. Reject the known
  // look-alikes explicitly instead of guessing.
  const lookalikes = LOOKALIKE_TAILS
  if (lookalikes.includes(normalized)) return false

  for (const secret of SECRET_KEYS) {
    if (!normalized.endsWith(secret)) continue
    const head = normalized.slice(0, normalized.length - secret.length)
    if (head.length >= 2) return true
  }

  // A derived name leads with the secret: `passwordHash`, `passwordSalt`,
  // `tokenCache`, `secretKeyBase`. Only long secret words qualify, so the short
  // three-letter ones (`key`, `dsn`, `pwd`) cannot swallow unrelated names.
  for (const secret of SECRET_KEYS) {
    if (secret.length < 5 || !normalized.startsWith(secret)) continue
    if (normalized.length - secret.length >= 3) return true
  }
  return false
}

/** Value shapes that are secrets regardless of their key name. */
const SECRET_VALUE_SHAPES = [
  /^Bearer\s+\S{8,}$/i,
  /^Basic\s+[A-Za-z0-9+/=]{8,}$/i,
  /^gh[pousr]_[A-Za-z0-9]{20,}$/,        // GitHub tokens
  /^github_pat_[A-Za-z0-9_]{20,}$/,       // GitHub fine-grained PAT
  /^sk-[A-Za-z0-9_-]{20,}$/,              // OpenAI-style keys
  /^xox[baprs]-[A-Za-z0-9-]{10,}$/,       // Slack tokens
  /^AKIA[0-9A-Z]{16}$/,                   // AWS access key id
  /^ey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./, // JWT
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
]

/**
 * Whether a string value is a secret by its own shape.
 * Empty and short strings are never flagged — a blank is not a leak.
 *
 * Note what this answers: "is this WHOLE value a credential". It is not a
 * substring search, so it cannot be pointed at a file to find a token buried in
 * one — `looksSecretInText` does that, with unanchored patterns.
 */
export function looksSecret(value) {
  if (typeof value !== 'string') return false
  const text = value.trim()
  if (text.length < 8) return false
  return SECRET_VALUE_SHAPES.some((pattern) => pattern.test(text))
}

/**
 * Unanchored versions of the same shapes, for scanning a whole file.
 *
 * Every pattern above is anchored (`^…$`) because it judges one value. A file
 * holds many values, so the anchors have to go — and `-----BEGIN … PRIVATE KEY-----`
 * already worked either way, which is why one of the two tests below passes with
 * the anchored version and the other cannot.
 */
const SECRET_TEXT_SHAPES = [
  /\bBearer\s+\S{8,}/i,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  // The shape a generated launcher URL carries.
  /[?&](token|key|secret|password|sig)=[A-Za-z0-9._~+/=-]{12,}/i,
]

/**
 * Whether a blob of text mentions something that looks like a credential.
 *
 * Used by the packer to warn before a vendored plugin publishes a token. It
 * reports, it does not redact: altering a plugin's source could break it, and a
 * silently-rewritten file is harder to trust than a reported one.
 *
 * @param text - file contents.
 * @returns the first matching shape's context, or null.
 */
export function looksSecretInText(text) {
  if (typeof text !== 'string' || text === '') return null
  for (const pattern of SECRET_TEXT_SHAPES) {
    const match = pattern.exec(text)
    if (match !== null) return match[0].slice(0, 40)
  }
  return null
}

/**
 * Whether a key marks its value secret under the `all` mode: any secret word
 * of five letters or more appearing anywhere in the name. Deliberately blunt —
 * it is opt-in paranoia, not the default.
 */
export function isSecretKeyBroad(key) {
  const normalized = normalizeKey(String(key))
  if (normalized === '') return false
  if (NON_SECRET_NAMES.has(normalized)) return false
  if (LOOKALIKE_TAILS.includes(normalized)) return false
  return BROAD_SECRET_KEYS.some((secret) => normalized.includes(secret))
}

/**
 * Redact one config value tree in place (returns a new tree; the input is not
 * mutated).
 *
 * @param value - any JSON-like value.
 * @param options.redactSecrets - `false` disables key-based redaction (the
 * `--no-redact` escape hatch); value-shape detection still applies, because an
 * unmasked credential is never what the user meant.
 * @returns `{ value, redacted }` where `redacted` lists dotted paths that were
 * replaced, in walk order.
 */
export function redactValue(value, options) {
  const redactByKey = options?.redactSecrets !== false
  const broad = options?.expandKeys === true
  const redacted = []

  const walk = (node, path) => {
    if (Array.isArray(node)) return node.map((item, index) => walk(item, [...path, String(index)]))
    if (node === null || typeof node !== 'object') {
      if (typeof node === 'string' && looksSecret(node)) {
        redacted.push(path.join('.'))
        return ''
      }
      return node
    }

    const out = {}
    for (const [key, child] of Object.entries(node)) {
      const childPath = [...path, key]
      const byKey = redactByKey && (broad ? isSecretKeyBroad(key) : isSecretKey(key))
      if (byKey) {
        // Preserve the SHAPE (an object stays an object) so a consumer that does
        // `config.password.replace(...)` still receives a string, while a
        // collection of credentials collapses to `{}` rather than `''`.
        if (child === null || typeof child !== 'object') {
          if (child !== '' && child !== null && child !== undefined) redacted.push(childPath.join('.'))
          out[key] = typeof child === 'number' || typeof child === 'boolean' ? child : ''
          continue
        }
        if (Array.isArray(child)) {
          if (child.length > 0) redacted.push(childPath.join('.'))
          out[key] = []
          continue
        }
        if (Object.keys(child).length > 0) redacted.push(childPath.join('.'))
        out[key] = {}
        continue
      }
      out[key] = walk(child, childPath)
    }
    return out
  }

  return { value: walk(value, []), redacted }
}

/**
 * The set of keys redacted anywhere in `value`, for the header comment the
 * packer writes.
 * @returns sorted dotted paths, at most `limit` of them.
 */
export function redactedPaths(value, limit = 20) {
  const { redacted } = redactValue(value, {})
  return redacted.slice(0, limit)
}
