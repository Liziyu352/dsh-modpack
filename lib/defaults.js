/**
 * Compiled-in defaults for the plugin's own configuration.
 *
 * These are the values a freshly installed profile behaves with, and they are
 * what the settings page shows as "unchanged". The settings schema in
 * `lib/schema.js` mirrors this object field for field; a test keeps the two
 * honest (docs/v1-09 §5).
 *
 * Decision Q1 (docs/README.md): a git dependency keeps its URL, it is NOT
 * archived into `vendor/`. The reasoning is in docs/v1-06 §4.2: a commit anchor
 * already fixes the content, so a tarball adds bytes without adding certainty,
 * and it hides the provenance that makes a modpack reviewable.
 */
export const DEFAULTS = {
  /** Archive git-sourced plugins as tarballs instead of keeping their URL. */
  vendorGit: false,
  /**
   * How a `link:`/`file:` dependency is expressed (docs/v1-10).
   *
   * `auto` asks the registry and uses the published package only when the local
   * copy is provably that release (same git commit, clean worktree); `vendor`
   * never asks and always archives. The default is `auto` because a pack's job
   * is to reproduce the environment, and `auto` refuses to guess.
   */
  linkMode: 'auto',
  /** Redaction mode used while packing: `auto`, `all`, or `none`. */
  redact: 'auto',
  /** Write exact versions into the reader's package.json instead of ranges. */
  saveExact: false,
  /** Whether `modpack_run_post_install` may ever run a pack's script. */
  allowPostInstall: true,
  /** How long `modpack_prune_snapshots` keeps snapshots when not told otherwise. */
  snapshotDays: 30,
  /**
   * 接入 dsh-ops 的 ops-ptc 工具目录。
   *
   * ops-ptc 预设的 surface lock 会把第三方 host 工具藏起来，v2 目录条目是重新
   * 可达的唯一途径（dsh-ops `docs/动态工具目录.md`）。开启时把目录写到
   * `$DSH_HOME/catalogs/dsh-modpack.json`，并只在 ops-ptc 尚未配置 `toolIndexFile`
   * 时把它指过去。关闭后 ops-ptc 会话看不到这些工具。
   */
  opsCatalog: true,
}

/** The keys the settings page edits, in display order. */
export const SETTING_KEYS = ['vendorGit', 'linkMode', 'redact', 'saveExact', 'allowPostInstall', 'opsCatalog', 'snapshotDays']

/** The values `redact` accepts. */
export const REDACT_MODES = ['auto', 'all', 'none']

/** The values `linkMode` accepts. */
export const LINK_MODES = ['auto', 'vendor']

/**
 * Resolve a possibly-volatile config object into plain values.
 *
 * When the optional schemastery schema is active, cordis hands `apply` volatile
 * references (`{ get(), [Symbol.for('cosmokit.volatile.write')]() }`) so a
 * settings-page edit lands without a restart. Everything downstream wants plain
 * values, so they are unwrapped here — the same shape the reference plugin uses.
 *
 * @param config - the config object cordis passed to `apply`.
 * @returns a fresh object holding only the known keys, with defaults filled.
 */
export function resolveConfig(config) {
  const plain = {}
  for (const [key, value] of Object.entries(config ?? {})) plain[key] = unwrap(value)
  const merged = { ...DEFAULTS }
  for (const key of SETTING_KEYS) {
    const value = plain[key]
    if (value === undefined || value === null) continue
    merged[key] = value
  }
  if (!REDACT_MODES.includes(merged.redact)) merged.redact = DEFAULTS.redact
  if (!LINK_MODES.includes(merged.linkMode)) merged.linkMode = DEFAULTS.linkMode
  const days = Number(merged.snapshotDays)
  merged.snapshotDays = Number.isFinite(days) && days >= 1 ? Math.floor(days) : DEFAULTS.snapshotDays
  return merged
}

/** Unwrap one volatile reference, or pass a plain value through. */
function unwrap(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      return value.get()
    } catch {
      return undefined
    }
  }
  return value
}
