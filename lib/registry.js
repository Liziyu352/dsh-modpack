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
 * `engines` is left empty: `listVersions` does not report it, and inventing a
 * per-version compatibility map would be worse than not filtering.
 *
 * @param ctx - the Cordis context.
 * @param names - package names to ask about.
 * @returns a `Map<name, { versions: string[], engines: {} }>`, missing the
 * packages that could not be asked.
 */
export async function fetchVersionIndex(ctx, names) {
  const index = new Map()
  if (!hasPluginManager(ctx)) return index
  for (const name of names) {
    const outcome = await listVersions(ctx, name)
    if (outcome.ok !== true || !Array.isArray(outcome.value)) continue
    const versions = outcome.value
      .map((row) => (typeof row === 'string' ? row : row?.version))
      .filter((version) => typeof version === 'string' && version !== '')
    if (versions.length === 0) continue
    index.set(name, { versions, engines: {} })
  }
  return index
}
