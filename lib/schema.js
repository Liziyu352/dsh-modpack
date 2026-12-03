import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DEFAULTS } from './defaults.js'

/**
 * The plugin's own configuration schema.
 *
 * The Host settings service reads `entry.fiber.runtime.Config` as the ONLY
 * source of a configurable form (`packages/settings/settings/src/index.ts:427`),
 * and cordis validates the plugin's config through that same schema. Fields must
 * be marked `.volatile()` to become editable without a remount.
 *
 * ## Why this is a mutable binding, not a const
 *
 * `@deepseek-ai/schemastery` must be resolved from the PROFILE, and the profile
 * directory is only known once `apply()` runs. A `link:`-installed plugin is
 * resolved by Node through its real path, so a bare import looks beside the
 * plugin's sources and their ancestors — never in the profile that linked it.
 * The reference plugins dodge that by keeping a copy of schemastery beside
 * themselves, which pins a second version and drifts.
 *
 * An ES module's exported binding is live, and the settings service re-reads
 * `runtime.Config` on every `describe()`, so assigning here in `apply()` is
 * visible to it. Until then `Config` is undefined and the plugin runs on its
 * manual defaults — a missing schema costs the settings page, nothing else.
 */
export let Config

/**
 * Build the schema from a schemastery module namespace.
 * @param z - the schemastery factory (its default export).
 * @returns the schema, ready to export as `Config`.
 */
export function buildConfig(z) {
  return z.object({
    /** Archive git-sourced plugins as tarballs instead of keeping their URL. */
    vendorGit: z.boolean().default(DEFAULTS.vendorGit).volatile(),
    /** `auto` | `all` | `none`. */
    redact: z.union(['auto', 'all', 'none']).default(DEFAULTS.redact).volatile(),
    /** Write exact versions into the reader's package.json instead of ranges. */
    saveExact: z.boolean().default(DEFAULTS.saveExact).volatile(),
    /** Whether the post-install tool may ever run a pack's script. */
    allowPostInstall: z.boolean().default(DEFAULTS.allowPostInstall).volatile(),
    /** Days snapshot pruning keeps a snapshot when not told otherwise. */
    snapshotDays: z.number().default(DEFAULTS.snapshotDays).volatile(),
  })
}

/**
 * Load schemastery from the environment this plugin actually runs in.
 *
 * Tried in order: a normal import (correct for a registry install, where pnpm
 * put schemastery in the profile's flattened `node_modules` and Node's lookup
 * reaches it), then a `createRequire` anchored at the profile directory — the
 * anchor the DSH loader itself uses to resolve bundles.
 *
 * @param profileDir - absolute profile directory, when known.
 * @returns the schemastery factory, or `undefined` when it is not installed.
 */
export async function loadSchemastery(profileDir) {
  try {
    const namespace = await import('@deepseek-ai/schemastery')
    if (namespace?.default !== undefined) return namespace.default
  } catch {
    /* fall through to the profile anchor */
  }
  if (typeof profileDir !== 'string' || profileDir === '') return undefined
  try {
    const require = createRequire(join(profileDir, 'package.json'))
    const entry = require.resolve('@deepseek-ai/schemastery')
    const namespace = await import(pathToFileURL(entry).href)
    return namespace?.default
  } catch {
    return undefined
  }
}

/**
 * Build and publish the schema once the profile directory is known.
 *
 * Called from `apply()`. A second call is a no-op: the schema is a constant, and
 * rebuilding it would change the object identity the settings service uses as a
 * revision key, making the page reload on every plugin reload for no reason.
 *
 * @param profileDir - absolute profile directory, to anchor the schemastery lookup.
 * @returns whether a schema is now published.
 */
export async function initConfig(profileDir) {
  if (Config !== undefined) return true
  const z = await loadSchemastery(profileDir)
  if (z === undefined) return false
  Config = buildConfig(z)
  return true
}
