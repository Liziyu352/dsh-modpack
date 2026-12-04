/**
 * Adapter over `ctx.pluginManager`.
 *
 * dsh-modpack never runs `pnpm` itself. The Host owns a plugin-manager service
 * that already knows the profile's package manager, its registry fallbacks, its
 * install-time rollback (`restoreFiles`) and its compatibility preflight; going
 * around it would produce profiles the Host cannot load. This module is the one
 * place that talks to it, so the packer's and installer's own logic stays
 * testable without a running Host (docs/v1-09 §3).
 *
 * Every method accepts a `signal` and forwards it, so a cancelled pack stops
 * between plugins rather than after all of them.
 */

/** Services `installer` and `packer` need from the Host. */
export const REQUIRED_SERVICES = ['pluginManager', 'profileContext']

/** True when the running Host exposes everything a mutation needs. */
export function hasPluginManager(ctx) {
  return typeof ctx?.pluginManager?.installBundle === 'function'
    && typeof ctx?.pluginManager?.inspect === 'function'
}

/**
 * Ask the Host what a spec names, without installing it.
 *
 * @returns the `PluginSpecInspection` union, unchanged — callers branch on
 * `status` themselves rather than getting a lossy summary.
 */
export async function inspectSpec(ctx, spec, options) {
  if (!hasPluginManager(ctx)) {
    return { status: 'refused', problem: 'unknown', reason: 'the profile plugin manager is not available in this Host' }
  }
  try {
    return await ctx.pluginManager.inspect(spec, options?.registry === undefined ? {} : { registry: options.registry })
  } catch (error) {
    // `inspect` raising means the Host could not answer at all (no pnpm, bad
    // profile); report it in the same shape so the caller has one code path.
    return { status: 'refused', problem: 'unknown', reason: String(error?.message ?? error) }
  }
}

/**
 * Install one bundle through the Host.
 *
 * @param options.exact - when true, `saveExact` makes `package.json` record the
 * resolved version with no range. The installer passes `false` on purpose
 * (decision H8): a profile's own dependencies stay ranges, so the user keeps
 * receiving patch updates; the modpack's `plugins.txt` is what pins.
 * @returns the `ChangeResult`, or a synthesized failure when the call threw.
 */
export async function installSpec(ctx, spec, options) {
  if (!hasPluginManager(ctx)) {
    return {
      changed: false,
      application: 'failed',
      stage: 'install',
      target: spec,
      error: { message: 'the profile plugin manager is not available in this Host' },
    }
  }
  try {
    return await ctx.pluginManager.installBundle(spec, {
      enabled: options?.enabled !== false,
      saveExact: options?.exact === true,
      ...(options?.registry === undefined || options.registry === null ? {} : { registry: options.registry }),
      ...(options?.expected === undefined ? {} : { expected: options.expected }),
      ...(options?.approvedBuilds === undefined ? {} : { approvedBuilds: options.approvedBuilds }),
    })
  } catch (error) {
    return {
      changed: false,
      application: 'failed',
      stage: 'install',
      target: spec,
      error: { message: String(error?.message ?? error) },
    }
  }
}

/** Remove one installed bundle through the Host. */
export async function removeSpec(ctx, name) {
  if (!hasPluginManager(ctx)) {
    return { changed: false, application: 'failed', stage: 'remove', target: name, error: { message: 'plugin manager unavailable' } }
  }
  try {
    return await ctx.pluginManager.removeBundle(name)
  } catch (error) {
    return { changed: false, application: 'failed', stage: 'remove', target: name, error: { message: String(error?.message ?? error) } }
  }
}

/** Turn one plugin id on or off without reinstalling it. */
export async function setEnabled(ctx, id, enabled) {
  try {
    return await ctx.pluginManager.setPluginEnabled(id, enabled)
  } catch (error) {
    return { changed: false, application: 'failed', stage: 'enable', target: id, error: { message: String(error?.message ?? error) } }
  }
}

/** The registries the Host is configured to ask, in order. */
export async function listRegistries(ctx) {
  if (!hasPluginManager(ctx)) return { ok: false, reason: 'plugin manager unavailable' }
  try {
    return { ok: true, value: await ctx.pluginManager.registries() }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
}

/**
 * Whether an installed dependency is a bundle at all.
 *
 * A modpack can only list bundles — a plain library cannot be composed into a
 * profile. The Host exposes this through `listBundles`, whose entries name every
 * bundle the profile both depends on and can install.
 */
export async function listBundles(ctx) {
  if (!hasPluginManager(ctx)) return { ok: false, reason: 'plugin manager unavailable' }
  try {
    return { ok: true, value: await ctx.pluginManager.listBundles() }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
}

/** Every plugin the Host knows about, with its enabled state. */
export async function listPlugins(ctx) {
  if (!hasPluginManager(ctx)) return { ok: false, reason: 'plugin manager unavailable' }
  try {
    return { ok: true, value: await ctx.pluginManager.listPlugins() }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
}

/** Published versions of an installed registry package. */
export async function listVersions(ctx, name) {
  if (!hasPluginManager(ctx)) return { ok: false, reason: 'plugin manager unavailable' }
  try {
    return { ok: true, value: await ctx.pluginManager.listVersions(name) }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
}

/**
 * Normalize a `ChangeResult` into the flat shape the tools report.
 *
 * `ChangeResult` is rich and stage-dependent; a tool result wants one boolean
 * and one reason. Keeping the mapping here means every tool reports failure the
 * same way.
 */
export function summarizeChange(result) {
  const ok = result?.application === 'applied' || result?.application === 'overridden'
  const needsRestart = result?.application === 'restart-required'
  const reasons = []
  if (result?.error !== undefined && result.error !== null) {
    const message = typeof result.error === 'string' ? result.error : result.error.message ?? String(result.error)
    if (message !== '') reasons.push(message)
  }
  if (Array.isArray(result?.pendingBuilds) && result.pendingBuilds.length > 0) {
    reasons.push(`packages with unreviewed install scripts: ${result.pendingBuilds.join(', ')}`)
  }
  if (result?.unmet !== undefined) reasons.push(`expected-package check failed: ${result.unmet}`)
  if (result?.failedAt !== undefined) reasons.push(`unreachable: ${result.failedAt}`)
  return {
    ok,
    needsRestart,
    stage: result?.stage,
    changed: result?.changed === true,
    application: result?.application,
    target: result?.target,
    version: result?.version,
    bundle: result?.bundle,
    reasons,
    raw: result,
  }
}

/**
 * Ask the registry for the published versions of several packages.
 *
 * This is what turns "the version installed here" into "the range that still
 * installs a working version": `resolvePluginSpec` needs the published list to
 * decide `^1.4.2` versus `>=1.4.2 <2.0.0`. A package whose lookup fails is
 * simply absent from the result — the packer then degrades to `^<installed>`
 * and records a warning, which is the behaviour docs/v1-06 §10 asks for.
 *
 * `listVersions` answers `PluginVersionList`, which is an OBJECT with a
 * `status` discriminant, not an array. Reading it as an array made this
 * function return an empty Map for every package — so every range silently
 * degraded to `^<installed>` and the range table in docs/v1-02 §3.1 never ran
 * (docs/v1-10 §3.2). Two filters are needed, not one:
 *
 *   - `status !== 'listed'` means the Host refused or could not ask. A refusal
 *     is the normal answer for a `git:` install, so it is skipped silently.
 *   - `bundle: false` versions cannot replace a bundle at all, and versions
 *     carrying an `incompatible` verdict would be refused when installed. Both
 *     would widen the range into something that does not install, so they are
 *     dropped instead of being turned into a `engines` entry — the Host has
 *     already evaluated `engines.dsh` against the running DSH, and its verdict
 *     is better evidence than re-parsing the range here.
 *
 * `engines` therefore stays empty and exists only so `resolvePluginSpec` has one
 * shape to read. `bundle` is checked as `=== false` rather than `!== true`: a
 * Host that stopped reporting the field must not make every range collapse.
 *
 * @param ctx - the Cordis context.
 * @param names - package names to ask about.
 * @returns a `Map<name, { versions: string[], engines: Record<string, string> }>`,
 * missing the packages that could not be asked.
 */
export async function fetchVersionIndex(ctx, names) {
  const index = new Map()
  if (!hasPluginManager(ctx)) return index
  for (const name of names) {
    const outcome = await listVersions(ctx, name)
    if (outcome.ok !== true) continue
    const listing = outcome.value
    if (listing === null || typeof listing !== 'object' || listing.status !== 'listed') continue
    const rows = Array.isArray(listing.versions) ? listing.versions : []
    const versions = []
    for (const row of rows) {
      if (row === null || typeof row !== 'object') continue
      if (typeof row.version !== 'string' || row.version === '') continue
      // A version without `dsh.bundle` cannot compose; one the Host marked
      // incompatible would be refused at install time.
      if (row.bundle === false) continue
      if (row.incompatible !== undefined && row.incompatible !== null) continue
      versions.push(row.version)
    }
    // The list holds versions NEWER than the installed one (`newerVersions`
    // filters `semver.gt`), so it can never contain the version the author is
    // actually running. Computing a range from it alone would therefore exclude
    // that version: installed 0.5.0 with 0.5.1 and 0.5.56 published yields
    // `^0.5.1`, and the reader gets a release the pack was never tested on.
    // The installed version is the single authority for "this works", so it is
    // put back into the list before the range is computed.
    const installed = typeof listing.installed === 'string' ? listing.installed : ''
    if (installed !== '' && !versions.includes(installed)) versions.push(installed)
    if (versions.length === 0) continue
    index.set(name, { versions, engines: {} })
  }
  return index
}
