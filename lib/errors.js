/**
 * Error codes and the one error class the plugin throws.
 *
 * The codes are the contract between modules and the tool layer: a tool reports
 * `{ ok: false, reason: <code>, error: <sentence> }`, and the code is what a
 * caller branches on. Keeping them in one file is what stops two modules from
 * inventing different spellings of "the modpack is broken".
 */

/** Every stable failure code the plugin can report. */
export const REASONS = {
  /** The modpack directory does not exist or is not a directory. */
  missingRoot: 'missing-root',
  /** `metadata.json` is absent. */
  missingMetadata: 'missing-metadata',
  /** `metadata.json` declares a schemaVersion this build cannot read. */
  unsupportedSchema: 'unsupported-schema',
  /** `metadata.json` fields fail validation. */
  badMetadata: 'bad-metadata',
  /** `plugins.txt` is absent. */
  missingPluginsTxt: 'missing-plugins-txt',
  /** A `plugins.txt` line cannot be parsed. */
  badPluginLine: 'bad-plugin-line',
  /** A `plugins.txt` line points at a vendored tarball that is not there. */
  missingVendor: 'missing-vendor',
  /** A `cordis-patch/*.yml` fragment is not the YAML shape a patch entry needs. */
  badPatch: 'bad-patch',
  /** The target directory is not a profile (no `package.json`). */
  missingProfile: 'missing-profile',
  /** The target directory exists, is not a modpack, and is not empty. */
  notEmpty: 'not-empty',
  /** The target directory holds a different modpack. */
  nameMismatch: 'name-mismatch',
  /** The modpack targets a different DSH version. */
  dshVersionMismatch: 'dsh-version-mismatch',
  /** The modpack does not support this platform. */
  platformMismatch: 'platform-mismatch',
  /** `plan` found installed plugins that disagree with the pack. */
  conflicts: 'conflicts',
  /** A plugin failed to install. */
  installFailed: 'install-failed',
  /** A plugin failed to remove. */
  removeFailed: 'remove-failed',
  /** Merging configuration into the profile patch failed. */
  configMergeFailed: 'config-merge-failed',
  /** Taking the pre-change snapshot failed. */
  snapshotFailed: 'snapshot-failed',
  /** Re-planning after the writes found the profile still disagreeing. */
  verifyFailed: 'verify-failed',
  /** The caller aborted. */
  cancelled: 'cancelled',
  /** The plugin manager is not available in this composition. */
  noPluginManager: 'no-plugin-manager',
  /** A pack's post-install script is missing. */
  missingScript: 'missing-script',
  /** A post-install script exceeded its time budget. */
  postInstallTimeout: 'post-install-timeout',
  /** The user disabled the post-install tool. */
  postInstallDisabled: 'post-install-disabled',
  /** A tool was called with arguments it cannot accept. */
  badArguments: 'bad-arguments',
  /** Something threw where nothing was expected to. */
  internal: 'internal',
}

/**
 * A failure with a stable code.
 *
 * Modules throw this for conditions the tool layer turns into
 * `{ ok: false, reason, error }`. A tool never lets it reach the model as a
 * stack trace.
 */
export class ModpackError extends Error {
  /**
   * @param reason - one of {@link REASONS}.
   * @param message - a sentence for a human.
   * @param extra - additional fields merged into the tool's failure value.
   */
  constructor(reason, message, extra) {
    super(message ?? reason)
    this.name = 'ModpackError'
    this.reason = reason
    this.extra = extra
  }
}

/** Whether a value is one of the stable reasons. */
export function isReason(value) {
  return Object.values(REASONS).includes(value)
}
