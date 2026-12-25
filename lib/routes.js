/**
 * HTTP surface.
 *
 * Two jobs, both of which exist because the tools cannot do them well:
 *
 *   1. `/preview` feeds the settings page. The settings form can edit defaults,
 *      but "what would this actually pack?" is a question about the profile, not
 *      about the form — answering it from the browser needs a route.
 *   2. `/report` renders the last install in full. A tool result is truncated by
 *      the host's output budget, and an install report is exactly the kind of
 *      thing a human wants to read whole.
 *
 * Routes are `auth: 'anonymous'` with an explicit loopback check rather than the
 * default cookie requirement: the settings page fetches them from the same
 * origin (so the cookie would work), but a scripted `curl` from the same machine
 * would not, and there is nothing here a local user must not see. What IS
 * protected: nothing is written, and `/report` only serves a root this process
 * has already inspected — that is the directory-traversal guard, and it is a
 * whitelist rather than a path check on purpose (docs/v1-08 §6).
 *
 * Like dsh-global-todo-connector, one path is one route and the handler
 * dispatches on method: the host's exact table is keyed by path alone, so a
 * second registration for the same path throws.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { planPlugins, platformOf } from './packer.js'
import { Config } from './schema.js'
import { readProfileManifest } from './profile.js'
import { inspectModpack } from './installer.js'
import { CATALOG_RELATIVE } from './ops-catalog.js'

export const ROUTE_BASE = '/api/dsh-modpack'

/**
 * Roots this process has looked at. `/report` serves nothing else.
 *
 * Filled by `noteRoot()` whenever a tool touches a modpack, so the set is
 * "directories the user actually named in this session" rather than "anything
 * under /tmp".
 */
const KNOWN_ROOTS = new Map()

/** Remember a modpack root so `/report` may render it. */
export function noteRoot(root) {
  if (typeof root !== 'string' || root === '') return
  KNOWN_ROOTS.set(root, Date.now())
  // A session that inspects hundreds of packs must not grow without bound.
  if (KNOWN_ROOTS.size > 64) {
    const oldest = [...KNOWN_ROOTS.entries()].sort((left, right) => left[1] - right[1])[0]
    if (oldest !== undefined) KNOWN_ROOTS.delete(oldest[0])
  }
}

/**
 * Ask the settings service what it actually serves for this entry.
 *
 * This exists because "the page is missing" has two unrelated causes — a schema
 * that was never published, and a schema published but filtered out — and only
 * the service can tell them apart. `describe()` is the same call its own
 * configuration editor makes, so the answer cannot drift from reality.
 *
 * @param ctx - the Cordis context, which carries `settings` in a web host.
 * @returns the entry's descriptor, or why it is absent.
 */
function diagnoseSettings(ctx) {
  const settings = typeof ctx?.get === 'function' ? ctx.get('settings') : ctx?.settings
  if (settings === undefined || typeof settings.describe !== 'function') {
    return { available: false, reason: 'no settings service in this host' }
  }
  try {
    const all = settings.describe({ redactSecrets: true })
    const served = all.find((item) => item.ns === 'dsh-modpack')
    if (served === undefined) {
      // Listing every namespace makes the difference visible: ours missing from
      // a long list is a filtering problem, an empty list is a service one.
      return {
        available: true,
        served: false,
        reason: 'the settings service lists no namespace dsh-modpack',
        namespaces: all.map((item) => item.ns),
      }
    }
    return {
      available: true,
      served: true,
      writable: typeof served.value === 'object' && served.value !== null,
      fields: Object.keys(describeSchema(served.schema)?.dict ?? {}),
      value: served.value,
      revision: served.revision,
      applies: served.applies,
    }
  } catch (error) {
    return { available: true, served: false, reason: String(error?.message ?? error) }
  }
}

/**
 * Read a schema's shape without assuming `toJSON` returns a tree.
 *
 * schemastery's `toJSON` emits a reference graph — every nested schema is a
 * number pointing into `refs`, and the root is the one named by `uid` — so
 * reading `.dict` off the top level always yields nothing.
 *
 * @param schema - the published `Config`.
 * @returns the root node, or undefined.
 */
export function describeSchema(schema) {
  try {
    if (schema === undefined || schema === null) return undefined
    // The settings service stores `form.toJSON()` already, so this takes either
    // a schema or a serialized graph — asking a plain object for `toJSON` would
    // otherwise silently produce nothing.
    const graph = typeof schema.toJSON === 'function' ? schema.toJSON() : schema
    if (graph === undefined || graph === null) return undefined
    if (graph.refs === undefined) return graph
    return graph.refs[String(graph.uid)]
  } catch {
    return undefined
  }
}

/**
 * Report why the settings service skips this entry, one condition at a time.
 *
 * `Settings#describe` filters on five separate conditions, and each failure is
 * silent — the entry simply does not appear. Reproducing them by hand is the
 * difference between "the page is missing" and a one-line cause.
 */
function diagnoseEntry(ctx) {
  const settings = typeof ctx?.get === 'function' ? ctx.get('settings') : ctx?.settings
  if (settings === undefined) return { available: false, reason: 'no settings service in this host' }
  const editor = settings.ownerContext?.configEditor
  if (editor === undefined || typeof editor.configuration !== 'function') {
    return { available: true, reason: 'the settings service exposes no config editor' }
  }
  const rows = editor.configuration()
  // A bundle patch's `insert:` yields a load id prefixed with `include:`; the
  // settings namespace is `entry.options.id`, which drops that prefix. Match on
  // both, because which one a row carries depends on how the entry was declared.
  const row = rows.find((item) => item.entry?.options?.id === 'dsh-modpack' || item.entry?.id === 'dsh-modpack')
  if (row === undefined) {
    return {
      available: true,
      listed: false,
      reason: 'this entry is not in the configuration the settings editor walks',
      ids: rows.map((item) => item.entry?.options?.id ?? item.entry?.id).filter(Boolean),
    }
  }
  const fiber = row.entry.fiber
  const schema = fiber?.runtime?.Config
  return {
    available: true,
    listed: true,
    hasFiber: fiber !== undefined,
    fiberState: fiber?.state,
    hasRuntime: fiber?.runtime !== undefined && fiber?.runtime !== null,
    hasConfig: schema !== undefined,
    hasToJSON: schema !== undefined && typeof schema.toJSON === 'function',
    hasValidate: schema !== undefined && typeof schema['~standard'] === 'object',
    schemaType: describeSchema(schema)?.type,
    dictKeys: Object.keys(describeSchema(schema)?.dict ?? {}),
    inherited: row.inherited === undefined ? 'undefined' : typeof row.inherited,
    override: row.override === undefined ? 'undefined' : typeof row.override,
  }
}

/**
 * @param options.ctx - the Cordis context (for the plugin manager, when present).
 * @param options.profile - `{ name, dir, anchor, home, dshVersion }`.
 * @param options.config - live config reader.
 * @param options.logger
 */
export function createRoutes({ ctx, profile, config, logger }) {
  const routes = []

  const route = (path, handlers, options = {}) => {
    const byMethod = new Map(Object.entries(handlers))
    routes.push({
      kind: 'exact',
      path: `${ROUTE_BASE}${path}`,
      // 'required' when the client fetches it with the session cookie (the
      // settings page does, same-origin); 'anonymous' only for the report,
      // which carries no session state and is guarded by the root whitelist.
      auth: options.auth ?? 'anonymous',
      handler: wrap(async (request, response) => {
        const handler = byMethod.get(request.method ?? 'GET')
        if (handler === undefined) {
          return { status: 405, body: { ok: false, reason: 'method-not-allowed', error: `${request.method} is not supported` } }
        }
        return handler(request, response)
      }),
    })
  }

  // -- what the current profile would produce -------------------------------

  route('/status', {
    GET: async (request) => {
      const plan = planPlugins(profile.dir, {
        anchor: profile.anchor,
        q1ThirdPartyOnly: true,
      })
      const manifest = readProfileManifest(profile.dir)
      const byShape = {}
      for (const entry of plan.entries) {
        byShape[entry.shape] = (byShape[entry.shape] ?? 0) + 1
      }
      return {
        ok: true,
        data: {
          // Whether `apply()` managed to publish the schema. The settings page
          // is invisible when this is false, and nothing else reports it: the
          // Host simply decides the entry declares no form.
          schema: Config !== undefined,
          // `?diagnose=1` asks the settings service itself whether this entry
          // reaches its form list — the only authority on that question. It is
          // opt-in because `describe()` bumps revisions when a schema changes,
          // and a 5-second poll must not be the thing that triggers them.
          diagnostics: queryOf(request, 'diagnose') === '1' ? diagnoseSettings(ctx) : undefined,
          entry: queryOf(request, 'diagnose') === '2' ? diagnoseEntry(ctx) : undefined,
          profile: profile.name,
          dir: profile.dir,
          dshVersion: profile.dshVersion ?? null,
          platform: platformOf(),
          config: {
            vendorGit: config.vendorGit,
            redact: config.redact,
            saveExact: config.saveExact,
            allowPostInstall: config.allowPostInstall,
            snapshotDays: config.snapshotDays,
            // linkMode is a real setting (DEFAULTS.linkMode) the settings page
            // deliberately does not offer — the status route is where it can
            // be read.
            linkMode: config.linkMode ?? 'auto',
          },
          // The ops catalog file this installation actually sees (null = the
          // ops tools were never published here).
          opsCatalog: existsSync(join(profile.home, '.dsh', CATALOG_RELATIVE)) ? CATALOG_RELATIVE : null,
          dependencies: manifest === null ? 0 : manifest.dependencies.size,
          bundles: manifest === null ? 0 : manifest.bundles.length,
          plugins: plan.entries.map((entry) => ({
            name: entry.name,
            shape: entry.shape,
            version: entry.version,
            configured: entry.configured,
            // Not the spec: the packer decides it, and a preview that disagreed
            // with the real output would be worse than no preview.
            dependency: entry.dependency,
          })),
          skipped: plan.skipped,
          byShape,
          warnings: plan.warnings,
        },
      }
    },
  }, { auth: 'required' })

  // -- the full report for one modpack --------------------------------------

  route('/report', {
    GET: async (request) => {
      const root = queryOf(request, 'root')
      if (root === '') {
        return { status: 400, body: { ok: false, reason: 'bad-request', error: 'root is required' } }
      }
      if (!KNOWN_ROOTS.has(root)) {
        // Not a path check: a whitelist, so no encoding trick can reach a
        // directory this process was never asked about.
        return { status: 403, body: { ok: false, reason: 'forbidden', error: 'this modpack has not been inspected in this session' } }
      }
      const inspection = inspectModpack(root, { platform: platformOf() })
      return { status: 200, body: renderReport(inspection), html: true }
    },
  })

  route('/roots', {
    GET: async () => ({
      ok: true,
      data: { roots: [...KNOWN_ROOTS.keys()] },
    }),
  })

  logger?.info?.(`dsh-modpack: ${routes.length} routes prepared`)
  return routes
}

/**
 * Wrap a handler with the loopback check and unified error shaping.
 *
 * A handler returns `{ status, body, html }`; anything thrown becomes a 500 with
 * the message. Returning the shape instead of writing the response keeps the
 * handlers testable without a socket.
 */
function wrap(handler) {
  return async (request, response) => {
    if (!isLocalRequest(request)) {
      send(response, 403, { ok: false, reason: 'forbidden', error: 'local requests only' }, false)
      return
    }
    try {
      const result = await handler(request, response)
      if (response.writableEnded) return
      const status = typeof result?.status === 'number' ? result.status : 200
      send(response, status, result?.body ?? result, result?.html === true)
    } catch (error) {
      send(response, 500, { ok: false, reason: 'internal', error: String(error?.message ?? error) }, false)
    }
  }
}

function send(response, status, body, html) {
  if (html === true) {
    response.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    })
    response.end(String(body ?? ''))
    return
  }
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(JSON.stringify(body ?? null))
}

/**
 * True when the request comes from this machine and is not a cross-site fetch.
 *
 * `socket.remoteAddress` cannot be spoofed by a header, which is why the loopback
 * test uses it rather than `Host`; `Host` is still checked so a DNS-rebinding
 * page cannot reach the port. `sec-fetch-site: cross-site` is rejected outright.
 */
export function isLocalRequest(request) {
  const address = request?.socket?.remoteAddress ?? ''
  const peerLoopback =
    address === '::1' || address === '127.0.0.1' || address.startsWith('127.') || address.startsWith('::ffff:127.')
  if (!peerLoopback) return false
  if (request.headers?.['sec-fetch-site'] === 'cross-site') return false
  const host = String(request.headers?.host ?? '')
  const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0].toLowerCase()
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname.startsWith('127.')
}

function queryOf(request, key) {
  try {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    return url.searchParams.get(key) ?? ''
  } catch {
    return ''
  }
}

/**
 * Server-rendered report.
 *
 * Everything interpolated is escaped: `metadata.json` and `plugins.txt` come from
 * a repository the user may not own, so a description containing `<script>` must
 * not become one.
 */
function renderReport(inspection) {
  const escape = (value) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

  const rows = (items, render) => items.map(render).join('\n')
  const status = inspection.ok ? 'ready to install' : `${inspection.errors.length} problem(s)`

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>dsh-modpack report</title>
<style>
:root{color-scheme:light dark}
body{font:14px/1.6 ui-sans-serif,system-ui,sans-serif;margin:0;padding:24px 32px;max-width:1100px}
h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:28px 0 8px;opacity:.85}
table{border-collapse:collapse;width:100%;margin:0 0 8px}
th,td{text-align:left;padding:4px 10px 4px 0;border-bottom:1px solid rgba(128,128,128,.25);vertical-align:top}
code{font:12px ui-monospace,monospace;opacity:.9}
.bad{color:#c62828}.ok{color:#2e7d32}.muted{opacity:.6}
</style></head><body>
<h1>${escape(inspection.metadata?.name ?? inspection.root)}</h1>
<div class="muted">${escape(inspection.root)} — <span class="${inspection.ok ? 'ok' : 'bad'}">${escape(status)}</span></div>

<h2>Metadata</h2>
<table>
<tr><th>field</th><th>value</th></tr>
${rows([
  ['version', inspection.metadata?.version],
  ['author', inspection.metadata?.author],
  ['description', inspection.metadata?.description],
  ['DSH version', inspection.metadata?.dsh?.version],
  ['built against', inspection.metadata?.dsh?.built],
  ['platforms', (inspection.metadata?.platforms ?? []).join(', ')],
  ['counts', inspection.metadata?.counts === undefined ? '' : JSON.stringify(inspection.metadata.counts)],
], ([key, value]) => `<tr><td>${escape(key)}</td><td>${escape(value)}</td></tr>`) }
</table>

<h2>Problems (${inspection.errors.length})</h2>
${inspection.errors.length === 0 ? '<p class="ok">none</p>' : `<table><tr><th>code</th><th>path</th><th>reason</th></tr>
${rows(inspection.errors, (row) => `<tr><td class="bad">${escape(row.code)}</td><td><code>${escape(row.path)}</code></td><td>${escape(row.reason ?? '')}</td></tr>`)}
</table>`}

<h2>Plugins (${inspection.plugins.length})</h2>
<table><tr><th>name</th><th>spec</th><th>pin</th></tr>
${rows(inspection.plugins, (row) => `<tr><td>${escape(row.name)}</td><td><code>${escape(row.spec)}</code></td><td><code>${escape(row.pin)}</code></td></tr>`)}
</table>

<h2>Configuration fragments (${inspection.configs.length})</h2>
<table><tr><th>file</th><th>entries</th></tr>
${rows(inspection.configs, (row) => `<tr><td><code>${escape(row.file)}</code></td><td>${escape(row.entries)}</td></tr>`)}
</table>

<h2>Post-install</h2>
${inspection.postInstall.length === 0 ? '<p class="muted">none</p>' : `<table><tr><th>file</th><th>status</th></tr>
${rows(inspection.postInstall, (row) => `<tr><td><code>${escape(row.file)}</code></td><td>${escape(row.note ?? '')}</td></tr>`)}
</table>`}

<h2>Warnings (${inspection.warnings.length})</h2>
${inspection.warnings.length === 0 ? '<p class="muted">none</p>' : `<ul>${rows(inspection.warnings, (row) => `<li>${escape(row)}</li>`)}</ul>`}
</body></html>`
}
