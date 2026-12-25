/**
 * Plugin entry point.
 *
 * Contracts that shape this file:
 *
 *   1. Every registration belongs to this context and must be disposable. The
 *      Loader can unload or reload this plugin at any moment, and a leaked tool,
 *      route or skill would outlive it.
 *   2. Nothing here imports `@deepseek-ai/*` at module scope. The only optional
 *      import is schemastery, inside `schema.js`, and it degrades to "no
 *      settings page" rather than a crash (decision D1).
 *   3. `profileContext` is the source of truth for WHICH profile to operate on.
 *      Without it there is no sane default, so the tools are simply not
 *      registered — a packer that guesses the profile would be dangerous.
 *
 * Dispatch is by terse instruction (decision D3): the exposed surface is a small
 * set of tools with an explicit contract, not a DSL. Everything about HOW a
 * modpack is written lives in docs/v1-0*.md and is reachable through the tools.
 */
import { DEFAULTS, resolveConfig } from './defaults.js'
import { hasPluginManager } from './registry.js'
import { registerSkill } from './skill.js'
import { createTools } from './tools.js'
import { createRoutes } from './routes.js'
import { Config } from './schema.js'
import { ensureOpsCatalog } from './ops-catalog.js'

export const name = 'dsh-modpack'
export const VERSION = '0.3.10'

/** All three are optional: the packer works without a registry or a web server. */
export const inject = []

// The settings service reads `entry.fiber.runtime.Config` from the entry's
// module namespace, so `Config` must be re-exported here. There is deliberately
// no `export default`: the Loader's unwrapExports() prefers `exports.default`,
// which would hide the named `Config` (same reason as dsh-global-todo-connector).
export { Config }

/** Volatile config references handed to `apply` by the settings page. */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')
function isVolatileRef(value) {
  return typeof value === 'object' && value !== null && VOLATILE_WRITE in value
}

/** Unwrap volatile refs so the rest of the plugin sees plain values. */
function plainConfig(config) {
  const plain = {}
  for (const [key, value] of Object.entries(config ?? {})) {
    plain[key] = isVolatileRef(value) ? value.get() : value
  }
  return plain
}

/**
 * Read one Cordis service.
 *
 * Cordis exposes a provided service both as `ctx.<name>` and through
 * `ctx.get('<name>')`; the two are the same object. Reading only the property
 * form would break anywhere a context is handed in without the sugar (test
 * harnesses, sub-contexts built by hand), so both are tried.
 *
 * The property form can also THROW: cordis's proxy resolves `ctx.<name>` by
 * walking up the fiber tree only (locate(), vendor/cordis/src/reflect.ts), so a
 * service provided by a SIBLING fiber — the plugin-manager bundle and this
 * plugin are both children of the loader — is invisible to the walk, and the
 * trap raises `cannot get property "<name>" without inject` instead of
 * returning undefined (reproduced against the vendored cordis). `ctx.get()`
 * reads the root reflect store directly, which is global across fibers, and
 * catches it — strict form once the providing fiber is active, loose form
 * (`get(name, false)`) even while it is still starting or mid-dispose.
 *
 * @param ctx - the Cordis context.
 * @param name - the service name.
 * @returns the service, or undefined.
 */
function serviceOf(ctx, name) {
  try {
    const direct = ctx?.[name]
    if (direct !== undefined && direct !== null) return direct
  } catch {
    // `cannot get property "<name>" without inject` — the sibling-fiber case
    // above; fall through to the store, which does not walk fibers.
  }
  if (typeof ctx?.get === 'function') {
    try {
      const strict = ctx.get(name)
      if (strict !== undefined && strict !== null) return strict
    } catch { /* keep falling through */ }
    try {
      const loose = ctx.get(name, false)
      if (loose !== undefined && loose !== null) return loose
    } catch { /* tolerate a hostile get */ }
  }
  return undefined
}

/**
 * A plain object the tool modules can read services off without knowing cordis.
 *
 * Spreading the context (`{ ...ctx }`) does NOT carry services: cordis hands
 * them out through a Proxy trap and prototype accessors, never as own
 * enumerable properties, so a spread silently drops every one of them. The
 * first symptom was `pluginManager unavailable` from a Host that was running
 * and serving — every version lookup then degraded to `^<installed>` with no
 * error anywhere.
 *
 * Reading through `ctx.get()` inside a getter also keeps the service LIVE: the
 * lookup happens on each access, so a service that composes after this plugin
 * still resolves.
 *
 * @param ctx - the Cordis context.
 * @returns an object whose properties are the services the tools use.
 */
export function servicesOf(ctx) {
  return {
    get profileContext() { return serviceOf(ctx, 'profileContext') },
    get pluginManager() { return serviceOf(ctx, 'pluginManager') },
  }
}

/**
 * The profile this plugin operates on.
 *
 * `profileContext.installAnchor` is an absolute path to the INSTALLATION's
 * `package.json` — not a directory. Passing a directory resolves nothing and
 * silently drops every bundle DSH itself provides (measured: 35 entries vs 30),
 * so the two are normalised here once instead of at each call site.
 *
 * @returns `{ name, dir, anchor, home, dshVersion, patchPath }` or null.
 */
function profileOf(ctx) {
  const context = serviceOf(ctx, 'profileContext')
  if (context === undefined || context === null) return null
  if (typeof context.dir !== 'string' || context.dir === '') return null
  const anchor = typeof context.installAnchor === 'string' ? context.installAnchor : ''
  return {
    name: typeof context.name === 'string' ? context.name : 'unknown',
    dir: context.dir,
    // An anchor that is a directory still works for the ancestor walk, so it is
    // passed through as-is rather than dropped.
    anchor,
    home: typeof context.home === 'string' ? context.home : undefined,
    dshVersion: typeof context.version === 'string' ? context.version : undefined,
    patchPath: typeof context.patchPath === 'string' ? context.patchPath : undefined,
  }
}

/**
 * @param ctx - the Cordis context.
 * @param config - raw plugin config, possibly holding volatile refs.
 */
export function apply(ctx, config = {}) {
  const logger = ctx.logger?.('dsh-modpack')
  const profile = profileOf(ctx)

  if (profile === null) {
    // Not launched by `dsh`, or launched without a profile. Packing needs a
    // profile to read; installing needs one to write. Guessing would be worse
    // than being absent.
    logger?.info?.('dsh-modpack: no profileContext; tools are not registered')
    return
  }

  // The schema is published when lib/schema.js is imported, not here: cordis
  // snapshots `plugin.Config` into `runtime.Config` while REGISTERING the plugin
  // (`vendor/cordis/src/registry.ts:326`), which happens before apply() is
  // called. Building it here would always be one step too late, and the Host's
  // only symptom would be an entry that quietly has no settings page.
  if (Config === undefined) {
    logger?.info?.('dsh-modpack: @deepseek-ai/schemastery is not resolvable from the installation; the settings page stays hidden')
  }

  /**
   * The config as it stands right now.
   *
   * Read on EVERY access, from the object cordis handed to `apply`, because a
   * volatile field is a live reference: `settings.mutate` writes through it, so
   * `.get()` returns the value the page just saved. Snapshotting the object once
   * (the previous shape of this function) froze the page's edits out: the write
   * succeeded, the form redrew with the new value, and every tool kept using the
   * value from startup. There is no event to subscribe to — the reference IS the
   * subscription.
   */
  const live = () => resolveConfig(plainConfig(config))

  // The tools read `config` through this object rather than a snapshot, so a
  // settings change lands on the next tool call.
  const configRef = {
    get vendorGit() { return live().vendorGit },
    get redact() { return live().redact },
    get saveExact() { return live().saveExact },
    get allowPostInstall() { return live().allowPostInstall },
    get opsCatalog() { return live().opsCatalog },
    get snapshotDays() { return live().snapshotDays },
  }

  // ops-ptc 预设的 surface lock 藏起第三方工具，v2 目录条目是它们重新可达的
  // 唯一途径（见 lib/ops-catalog.js 文件头）。后台执行，失败只记日志，不影响启动。
  void ensureOpsCatalog({ ctx, home: profile.home, config: configRef, log: logger })
    .catch((error) => logger?.warn?.(`dsh-modpack: ops catalog setup failed: ${error?.message ?? error}`))

  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.effect(() => {
      let disposers = []
      try {
        const definitions = createTools(servicesOf(ctx), configRef, { profile })
        disposers = definitions.map((definition) => toolCtx.tools.register(definition))
        logger?.info?.(`dsh-modpack: registered ${definitions.length} tools`)
      } catch (error) {
        logger?.error?.(`dsh-modpack: tool registration failed: ${error?.message ?? error}`)
      }
      return () => {
        for (const dispose of disposers) {
          try {
            dispose?.()
          } catch {
            /* a failed cleanup must not mask the next one */
          }
        }
        disposers = []
      }
    }, 'dsh-modpack:tools')
  })

  // The skill teaches the model the workflow. Registering it here (rather than
  // shipping a `skills/` directory) means it is available without the user
  // editing any skill search path — decision D16 / HACK H6.
  ctx.inject(['skills'], (skillCtx) => {
    skillCtx.effect(() => {
      let dispose
      try {
        dispose = registerSkill({ ...skillCtx, logger })
        logger?.info?.('dsh-modpack: skill registered')
      } catch (error) {
        logger?.error?.(`dsh-modpack: skill registration failed: ${error?.message ?? error}`)
      }
      return () => {
        try {
          dispose?.()
        } catch {
          /* ignore */
        }
      }
    }, 'dsh-modpack:skill')
  })

  // HTTP routes back the settings page's live preview of what a pack would
  // contain. Optional: without a web server the tools still work.
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      let disposers = []
      try {
        const routes = createRoutes({ ctx, profile, config: configRef, logger })
        disposers = routes.map((route) => webCtx.webServer.register(route))
        logger?.info?.(`dsh-modpack: registered ${routes.length} routes`)
      } catch (error) {
        logger?.error?.(`dsh-modpack: route registration failed: ${error?.message ?? error}`)
      }
      return () => {
        for (const dispose of disposers) {
          try {
            dispose?.()
          } catch {
            /* ignore */
          }
        }
        disposers = []
      }
    }, 'dsh-modpack:routes')
  })

  // Teach the model when these tools are the right answer. Without this the
  // tools exist but the model has no reason to reach for them over `cp -r`.
  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.effect(() => {
      const dispose = promptCtx.systemPrompt.section({
        name: 'dsh-modpack:guidance',
        order: 3046,
        text: [
          'dsh-modpack（整合包打包/安装）：',
          '- 用户要「把我的插件环境导出/分享/搬过去」，用 modpack_pack 生成整合包；要装别人的整合包，先 modpack_inspect 再 modpack_plan_install，最后 modpack_install。',
          '- 不要用 cp/rsync 手抄 profile：cordis.patch.yml 里既有明文口令也有 DSH 自带的 bundle，抄过去会泄密且重复。',
          '- 装之前若 plan_install 报 conflicts，必须把三选一（保留本地 / 覆盖为整合包版本 / 跳过该插件）交给用户决定，不要自行选择。',
          '- modpack_install 永不自动执行 post-install 脚本；要跑得单独调 modpack_run_post_install，并先让用户看过脚本内容。',
          `- 当前默认：git 源${'保留 URL'}、脱敏=${'auto'}、写入 range（saveExact=false）。这些可在设置里改。`,
        ].join('\n'),
      })
      return () => dispose?.()
    }, 'dsh-modpack:guidance')
  })
}
