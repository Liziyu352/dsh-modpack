import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DEFAULTS } from './defaults.js'

/**
 * The installation package that contains the running `dsh` process.
 *
 * Matched by manifest name rather than by directory, because the two layout
 * shapes differ (`apps/cli` in a checkout, the package root in a packaged
 * install) and a path guess would only cover one of them.
 */
const DSH_PACKAGE_NAME = '@deepseek-ai/dsh'

/**
 * The plugin's own configuration schema.
 *
 * The Host settings service reads `entry.fiber.runtime.Config` as the ONLY
 * source of a configurable form (`packages/settings/settings/src/index.ts:427`),
 * and cordis validates the plugin's config through that same schema. Fields must
 * carry `.volatile()` to become editable without remounting the plugin.
 *
 * ## Why this file resolves schemastery at import time
 *
 * The assignment has to happen before `apply()` runs, not merely before it
 * returns. `Registry#plugin` (`vendor/cordis/src/registry.ts:326`) snapshots
 * `plugin.Config` into `runtime.Config` while registering the plugin — which is
 * before `apply` is ever called — and that snapshot is what the settings service
 * reads. Assigning inside `apply()` therefore always misses, however
 * synchronously it is done, and the failure is silent: the entry simply reports
 * no schema and the settings page does not exist.
 *
 * So the resolution runs at module scope, like the reference plugin
 * `@liziyu352/dsh-desktop-web` does. That in turn means the anchors must be
 * derivable from the process rather than handed in by `apply()` — see
 * `installAnchor()` below.
 *
 * ## Why the anchors and not a vendored copy
 *
 * `@deepseek-ai/schemastery` must come from the environment DSH runs in. A
 * `link:`-installed plugin is resolved by Node through its real path, so a bare
 * `import '@deepseek-ai/schemastery'` searches this checkout and its ancestors
 * and finds nothing. Vendoring a copy beside the plugin would work, but it pins
 * a second version that can drift from the Host's — so resolution goes through
 * the installation package, which declares schemastery as its own dependency.
 *
 * An ES module's exported binding is live, so `export let Config` assigned here
 * is visible through the re-export in `lib/index.js`.
 */
export let Config

/**
 * Read a directory's `package.json` name.
 * @param dir - absolute directory.
 * @returns the name, or undefined when it is not a package.
 */
function packageNameOf(dir) {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    return typeof manifest?.name === 'string' ? manifest.name : undefined
  } catch {
    return undefined
  }
}

/**
 * Walk up from a file to the `@deepseek-ai/dsh` package that contains it.
 * @param file - absolute path to a file inside the installation.
 * @returns the package directory, or undefined.
 */
function walkToDsh(file) {
  let dir = dirname(resolve(file))
  for (let hops = 0; hops < 12; hops += 1) {
    if (packageNameOf(dir) === DSH_PACKAGE_NAME) return dir
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
  return undefined
}

/**
 * The installation the running process was started from.
 *
 * Two facts identify it, and both are facts rather than preferences:
 *
 * 1. `DSH_INSTALL_DIR`, when it names a directory whose manifest really is
 *    `@deepseek-ai/dsh`. It is checked against the manifest because it is
 *    inherited by child processes and can outlive the checkout it named.
 * 2. `process.argv[1]`, the file Node was invoked with. `dsh` runs the CLI as
 *    `node --import tsx/esm <cli>/bin.ts`, so that file is inside the
 *    installation by construction, in a checkout or a packaged runtime.
 *
 * Whichever answers first is the whole answer; there is no third guess.
 *
 * HACK H10: reading `process.argv[1]` is a process-level fact, not an API. It is
 * the only way to find the installation from module scope, because `Config` must
 * be built before any context exists (see the file header) and
 * `profileContext.installAnchor` therefore is not available yet. `apply()` gets
 * the authoritative anchor; this function only ever fills in for the schema, and
 * it can only affect whether a settings page exists — never what a tool does.
 * @returns the installation directory, or undefined.
 */
function installAnchor() {
  const fromEnv = process.env.DSH_INSTALL_DIR
  if (fromEnv !== undefined && fromEnv !== '' && packageNameOf(fromEnv) === DSH_PACKAGE_NAME) return fromEnv
  if (process.argv[1] !== undefined) {
    const fromArgv = walkToDsh(process.argv[1])
    if (fromArgv !== undefined) return fromArgv
  }
  return undefined
}

/**
 * Load the schema builder through one anchor.
 *
 * Exported (with the anchor it used) because resolving the builder and building
 * the schema are the two steps worth testing in isolation: the module's own
 * publication happens once, at import, and cannot be re-run.
 *
 * @param anchor - absolute `package.json` path to resolve from.
 * @returns the schemastery default export, or undefined.
 */
export function loadSchemasteryFrom(anchor) {
  if (typeof anchor !== 'string' || anchor === '') return undefined
  try {
    const resolveFrom = createRequire(anchor)
    const loaded = resolveFrom(resolveFrom.resolve('@deepseek-ai/schemastery'))
    const schema = typeof loaded === 'function' ? loaded : loaded?.default
    if (typeof schema?.object !== 'function') throw new Error('the module exports no schema builder')
    return schema
  } catch {
    return undefined
  }
}

/**
 * Load the schema builder from the installation.
 *
 * A missing schema is not fatal — cordis skips validation entirely when a plugin
 * exports no `Config` — but the settings page derives its form from that schema,
 * so the absence is reported instead of hidden.
 * @returns the schemastery default export, or undefined.
 */
function loadSchemastery() {
  const anchor = installAnchor()
  if (anchor === undefined) {
    console.error(
      'dsh-modpack: settings unavailable, the installation package is unknown: '
      + 'neither DSH_INSTALL_DIR nor the file in process.argv[1] leads to a @deepseek-ai/dsh manifest',
    )
    return undefined
  }
  const schema = loadSchemasteryFrom(join(anchor, 'package.json'))
  if (schema === undefined) {
    console.error(`dsh-modpack: settings unavailable, ${anchor}: @deepseek-ai/schemastery does not resolve from the installation`)
  }
  return schema
}

const z = loadSchemastery()

/**
 * Build the schema from a schemastery module.
 * @param z - the schemastery factory.
 * @returns the schema, ready to publish as `Config`.
 */
export function buildConfig(z) {
  return z.object({
    /** Archive git-sourced plugins as tarballs instead of keeping their URL. */
    vendorGit: z.boolean().default(DEFAULTS.vendorGit).volatile(),
    /** `auto` | `vendor` — how a `link:` dependency is expressed (docs/v1-10). */
    linkMode: z.union(['auto', 'vendor']).default(DEFAULTS.linkMode).volatile(),
    /** `auto` | `all` | `none`. */
    redact: z.union(['auto', 'all', 'none']).default(DEFAULTS.redact).volatile(),
    /** Write exact versions into the reader's package.json instead of ranges. */
    saveExact: z.boolean().default(DEFAULTS.saveExact).volatile(),
    /** Whether the post-install tool may ever run a pack's script. */
    allowPostInstall: z.boolean().default(DEFAULTS.allowPostInstall).volatile(),
    /** Publish the v2 tool catalog that ops-ptc needs to see these tools. */
    opsCatalog: z.boolean().default(DEFAULTS.opsCatalog).volatile(),
    /** Days snapshot pruning keeps a snapshot when not told otherwise. */
    snapshotDays: z.number().default(DEFAULTS.snapshotDays).volatile(),
  })
}

/**
 * Published at import time, which is the only moment that reaches the registry.
 *
 * `undefined` when the installation could not supply a schema builder: the
 * plugin still starts and every tool still works, it just has no settings page.
 */
Config = z === undefined ? undefined : buildConfig(z)
