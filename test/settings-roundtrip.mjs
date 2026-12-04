/**
 * Prove the settings page can actually write, over the same wire the page uses.
 *
 * Why this is a script and not a test: it needs a running Host with the plugin
 * installed, and it talks to that Host's Typert Remote stream. The unit tests
 * prove the component renders; only this proves the value survives the round
 * trip through `settings.describe` / `settings.mutate`.
 *
 * Usage:
 *   node test/settings-roundtrip.mjs --base http://127.0.0.1:41000 --token <boot token>
 *
 * The boot token is the `?token=` in the URL `dsh web` prints; exchanging it
 * issues the cookie the stream requires.
 */
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    base: { type: 'string' },
    token: { type: 'string' },
    key: { type: 'string', default: 'snapshotDays' },
    value: { type: 'string', default: '45' },
  },
})

const base = values.base ?? 'http://127.0.0.1:3080'
const token = values.token
if (typeof token !== 'string' || token === '') {
  console.error('a boot token is required: pass --token from the dsh web startup line')
  process.exit(2)
}
const key = values.key
const value = key === 'snapshotDays' ? Number(values.value) : values.value

/** Exchange the boot token for the session cookie the stream authenticates with. */
const login = await fetch(`${base}/?token=${encodeURIComponent(token)}`, { redirect: 'manual' })
const cookie = (login.headers.getSetCookie?.() ?? []).map((line) => line.split(';')[0]).join('; ')
if (cookie === '') {
  console.error(`token exchange failed: HTTP ${login.status}, no cookie issued`)
  process.exit(2)
}

// Unary Remote methods are NOT served on the stream carrier — asking there yields
// `gateway/signature-invalid: unary Remote methods cannot be opened through the
// stream carrier`. The browser client posts them to `<channel>/<endpoint>`
// (`packages/client/connection/src/client/rpc.ts:41-58`), so this does the same:
// one POST per call, envelope `{ type:'client-request', rpcId, method, payload }`.
const rpc = async (method, args) => {
  const rpcId = crypto.randomUUID()
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
  })
  if (!response.ok) throw new Error(`${method}: HTTP ${response.status} ${await response.text()}`)
  const envelope = await response.json()
  if (envelope?.rpcId !== rpcId) throw new Error(`${method}: rpcId mismatch`)
  const result = envelope.result
  if (result?.ok === false) throw new Error(`${method}: ${result.error?.code ?? 'error'} ${result.error?.message ?? ''}`)
  return result?.ok === true ? result.value : result
}

/** Find this plugin's namespace in a describe result of either shape. */
const namespaceIn = (described) => {
  const list = Array.isArray(described) ? described : (described?.namespaces ?? [])
  return list.find((item) => item?.ns === 'dsh-modpack')
}

const before = namespaceIn(await rpc('settings/describe', {}))
if (before === undefined) {
  console.error('settings/describe does not list dsh-modpack')
  process.exit(1)
}
console.log('BEFORE', JSON.stringify(before.value))

await rpc('settings/mutate', {
  ns: 'dsh-modpack',
  // `path` is a segment array, not a dotted string (SettingsPathOpView).
  ops: [{ op: 'set', path: key.split('.'), value }],
  expectedRevision: before.revision,
})

const after = namespaceIn(await rpc('settings/describe', {}))
console.log('AFTER ', JSON.stringify(after?.value))
const ok = after?.value?.[key] === value
console.log(ok ? `VERDICT ok (${key} = ${JSON.stringify(value)})` : `VERDICT FAIL (${key} did not stick)`)
process.exit(ok ? 0 : 1)
