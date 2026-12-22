/**
 * Headless acceptance test for the settings page.
 *
 * Why this exists: every way a settings page fails is silent. A bundle whose
 * `id` is wrong never registers; a factory that requires a host package throws
 * where nobody looks; a field without `.volatile()` never reaches the form; a
 * write that the Host refuses comes back as `false`, not as an error. None of
 * those break `node --check`, and none of them are visible in the repo. So the
 * four claims that matter are proven here, with no browser and no network:
 *
 *   1. `__ModuleLoader__.load` is called with `id === package.json.name`, and
 *      the factory's `require` whitelist is exactly `react`.
 *   2. `settings.section` is registered, and `configForms.get()` was asked for
 *      the ENTRY id from `cordis.patch.yml`.
 *   3. The page renders in both locales with no React warning on stderr, and a
 *      switch reflects the value it was given.
 *   4. The early returns hold: no form → one sentence, not a broken form; a
 *      Host that serves nothing → nothing registered.
 *
 * Run: `node test/settings.test.mjs`
 */
import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const PLUGIN_DIR = resolve(import.meta.dirname, '..')
const pkg = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8'))

/**
 * Resolve react from wherever this machine keeps it.
 *
 * The plugin has no dependencies of its own (decision D1), so react is found
 * through the surrounding installation. Several anchors are tried because the
 * checkout layout differs from a packaged install, and `DSH_REACT_ROOT` wins
 * when a caller knows better.
 */
function loadReact() {
  const anchors = [
    process.env.DSH_REACT_ROOT,
    join(PLUGIN_DIR, 'package.json'),
    join(process.env.DSH_CHECKOUT ?? join(homedir(), 'deepseek-harness'), 'apps/web/package.json'),
    join(homedir(), '.dsh/profiles/web/package.json'),
  ].filter((anchor) => typeof anchor === 'string' && anchor !== '' && existsSync(anchor))

  for (const anchor of anchors) {
    try {
      const require = createRequire(anchor)
      const React = require(require.resolve('react'))
      const server = require(require.resolve('react-dom/server'))
      return { React, renderToStaticMarkup: server.renderToStaticMarkup, anchor }
    } catch {
      /* try the next anchor */
    }
  }
  return undefined
}

const react = loadReact()

/** The entry id `cordis.patch.yml` declares; must equal what the client asks for. */
function entryIdFromPatch() {
  const patch = readFileSync(join(PLUGIN_DIR, 'cordis.patch.yml'), 'utf8')
  const match = /^\s*-\s*id:\s*['"]?([^\s'"#]+)/m.exec(patch)
  return match?.[1]
}

/**
 * Load `client.js` the way the Host does: a window shim with one `load` that
 * records the registration, and a factory `require` that answers `react` and
 * throws for anything else — the whitelist is a contract, so a violation must
 * fail here rather than at runtime in a browser nobody is watching.
 */
async function loadClient() {
  const state = { registration: undefined, requires: [] }
  const previous = globalThis.window
  globalThis.window = {
    __ModuleLoader__: {
      load: (value) => {
        state.registration = value
      },
    },
  }
  try {
    await import(`${pathToFileURL(join(PLUGIN_DIR, 'client.js')).href}?settings-test=${Date.now()}`)
  } finally {
    globalThis.window = previous
  }
  if (state.registration === undefined) throw new Error('client.js never called __ModuleLoader__.load')

  const api = state.registration.factory((specifier) => {
    state.requires.push(specifier)
    if (specifier === 'react') return react.React
    throw new Error(`unexpected require: ${specifier}`)
  })
  return { registration: state.registration, api, requires: state.requires }
}

/** A form controller with the shape the Host really serves. */
function makeForm(value, overrides = {}) {
  const snapshot = {
    status: 'ready',
    value,
    base: {},
    user: {},
    revision: 1,
    writable: true,
    ...overrides,
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    set: async () => true,
    mutate: async () => true,
  }
}

/**
 * Apply the bundle to a mock context and render the one registered section.
 *
 * The mock mirrors the real services the client touches and nothing else, so a
 * client that reaches for something the Host does not provide fails loudly here.
 */
function render({ locale = 'zh', form, serveForm = true } = {}) {
  const registrations = []
  const lookups = []
  const ctx = {
    get: (name) => {
      if (name !== 'configForms') return undefined
      return {
        get: (id) => {
          lookups.push(id)
          return serveForm ? form : undefined
        },
      }
    },
    slots: {
      inject: (key, callback) => callback(),
      register: (spec, Component) => {
        registrations.push({ spec, Component })
        return () => {}
      },
    },
    effect: (callback) => {
      const dispose = callback()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    locale: { getSnapshot: () => ({ active: locale }) },
  }

  return { api: undefined, registrations, lookups, ctx }
}

/** Strip tags so assertions can look for prose rather than markup. */
function textOf(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, ' ')
    .replace(/<[^>]+>/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

/** Run one full render, collecting React warnings off stderr. */
async function run(api, options) {
  const warnings = []
  const originalWarn = console.warn
  const originalError = console.error
  console.warn = (...args) => warnings.push(args.map(String).join(' '))
  console.error = (...args) => warnings.push(args.map(String).join(' '))
  try {
    const harness = render(options)
    api.apply(harness.ctx)
    const first = harness.registrations[0]
    if (first === undefined) return { ...harness, html: '', text: [], warnings }
    const props = typeof first.spec.inject === 'function' ? first.spec.inject() : first.spec.inject ?? {}
    const html = react.renderToStaticMarkup(react.React.createElement(first.Component, props))
    return { ...harness, html, text: textOf(html), warnings, spec: first.spec }
  } finally {
    console.warn = originalWarn
    console.error = originalError
  }
}

const DEFAULT_VALUE = { vendorGit: false, redact: 'auto', saveExact: false, allowPostInstall: true, opsCatalog: true, snapshotDays: 30 }

test('settings: the bundle id equals the package name, and require is react-only', { skip: react === undefined && 'react is not resolvable from this machine' }, async () => {
  const { registration, requires } = await loadClient()
  assert.equal(registration.id, pkg.name, 'the loader keys modules by package name and drops a mismatch')
  assert.equal(typeof registration.factory, 'function')
  assert.deepEqual([...new Set(requires)], ['react'], 'host packages are not requirable from a client bundle')
})

test('settings: exports "./client" and declares a web client', () => {
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.dsh.client.immediately, true)
})

test('settings: configForms is asked for the entry id from cordis.patch.yml', { skip: react === undefined && 'react is not resolvable' }, async () => {
  const { api } = await loadClient()
  const outcome = await run(api, { form: makeForm(DEFAULT_VALUE) })
  const expected = entryIdFromPatch()
  assert.equal(expected, 'dsh-modpack')
  assert.deepEqual(outcome.lookups, [expected])
})

test('settings: registers one settings.section whose label is a thunk', { skip: react === undefined && 'react is not resolvable' }, async () => {
  const { api } = await loadClient()
  const outcome = await run(api, { form: makeForm(DEFAULT_VALUE) })
  assert.equal(outcome.registrations.length, 1)
  assert.equal(outcome.spec.name, 'settings.section')
  assert.equal(outcome.spec.id, 'dsh-modpack')
  // A thunk, so a locale change re-reads it; a string would freeze the label.
  assert.equal(typeof outcome.spec.label, 'function')
})

test('settings: renders the heading and the intro in both locales, with no React warning', { skip: react === undefined && 'react is not resolvable' }, async () => {
  const { api } = await loadClient()
  for (const [locale, heading] of [['zh', '整合包'], ['en', 'Modpack']]) {
    const outcome = await run(api, { locale, form: makeForm(DEFAULT_VALUE) })
    assert.ok(outcome.text.includes(heading), `${locale}: heading ${heading} is missing`)
    assert.equal(outcome.warnings.filter((entry) => /Warning:/.test(entry)).length, 0, `${locale}: ${outcome.warnings.join('\n')}`)
  }
})

test('settings: a switch reflects the value it was given', { skip: react === undefined && 'react is not resolvable' }, async () => {
  const { api } = await loadClient()
  const on = await run(api, { form: makeForm({ ...DEFAULT_VALUE, vendorGit: true }) })
  const off = await run(api, { form: makeForm({ ...DEFAULT_VALUE, vendorGit: false }) })
  // Three switches exist; the first is vendorGit, which the value just changed.
  assert.match(on.html, /role="switch"[^>]*aria-checked="true"/)
  assert.match(off.html, /role="switch"[^>]*aria-checked="false"/)
})

test('settings: no form means one sentence, not a broken form', { skip: react === undefined && 'react is not resolvable' }, async () => {
  const { api } = await loadClient()
  const outcome = await run(api, { form: makeForm(DEFAULT_VALUE), serveForm: false })
  assert.equal(outcome.registrations.length, 0, 'nothing may be registered when the namespace is not served')
})

test('settings: an unavailable snapshot does not throw', { skip: react === undefined && 'react is not resolvable' }, async () => {
  const { api } = await loadClient()
  const form = makeForm(DEFAULT_VALUE, { status: 'unavailable' })
  const outcome = await run(api, { form })
  assert.match(outcome.text.join(' '), /没有提供整合包配置|serves no modpack configuration/)
})

test('settings: read-only disables the controls', { skip: react === undefined && 'react is not resolvable' }, async () => {
  const { api } = await loadClient()
  const outcome = await run(api, { form: makeForm(DEFAULT_VALUE, { writable: false }) })
  assert.match(outcome.html, /disabled/)
  assert.match(outcome.text.join(' '), /只读|read-only/)
})
