/**
 * The plugin's own configuration schema.
 *
 * The Host settings service reads `entry.fiber.runtime.Config` as the ONLY
 * source of a configurable form (`packages/settings/settings/src/index.ts:305`),
 * and cordis validates the plugin's config through that same schema. Fields must
 * be marked `.volatile()` to become editable without a remount.
 *
 * `@deepseek-ai/schemastery` is NOT a dependency of this package. It is present
 * in every DSH profile's flattened `node_modules` (a profile uses the `hoisted`
 * linker for exactly this reason), so the import is best-effort: if it fails,
 * `Config` stays undefined, the plugin keeps its manual `resolveConfig` merge,
 * and the settings page simply does not appear. Nothing else changes behaviour.
 */
import { DEFAULTS } from './defaults.js'

let Config
try {
  const { default: z } = await import('@deepseek-ai/schemastery')

  Config = z.object({
    /** Archive git-sourced plugins as tarballs instead of keeping their URL. */
    vendorGit: z.boolean().default(DEFAULTS.vendorGit).volatile(),
    /** `auto` | `all` | `none`. */
    redact: z.union(['auto', 'all', 'none']).default(DEFAULTS.redact).volatile(),
    /** Write exact versions into the reader's package.json instead of ranges. */
    saveExact: z.boolean().default(DEFAULTS.saveExact).volatile(),
    /** Whether the post-install tool may ever run a pack's script. */
    allowPostInstall: z.boolean().default(DEFAULTS.allowPostInstall).volatile(),
    /** Days `modpack_prune_snapshots` keeps a snapshot when not told otherwise. */
    snapshotDays: z.number().default(DEFAULTS.snapshotDays).volatile(),
    /** Show the settings row. */
    settingsPage: z.boolean().default(DEFAULTS.settingsPage).volatile(),
  })
} catch {
  // schemastery unavailable: manual defaults merge, no settings page.
  Config = undefined
}

export { Config }
