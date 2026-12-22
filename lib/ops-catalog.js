/**
 * ops-ptc 预设下的工具目录接入。
 *
 * 为什么需要它：`dsh-ops` 的 `ops-ptc` 预设装了一条 surface lock，把「既不是
 * `ops_` 名字、也不是宿主官方文件工具、又没有 v2 目录条目」的第三方 host
 * 工具全部从模型工具面藏起来（单一权威依据：dsh-ops `docs/动态工具目录.md`
 * 「作用域锁」一节）。dsh-modpack 的 15 个工具正好全中，所以在 ops-ptc 会话里
 * 它们会凭空消失。文档明说：写 v2 目录条目是第三方插件重新可达的唯一途径。
 *
 * 做法与 dsh-chat-cleaner 的 `lib/ops-catalog.js` 一致（同一套公开机制）：
 *
 *   1. 把 15 条 `kind: "host"`、`target` 指向真实工具名的 v2 目录文档原子写到
 *      `$DSH_HOME/catalogs/dsh-modpack.json`——自己的命名空间，绝不碰向导默认的
 *      `ops-tools.user.json`（向导重跑会整份覆盖它）；
 *   2. 仅当 `dsh-ops` 的 `ops-ptc.toolIndexFile` 还没配置时，用
 *      `settings.update('dsh-ops', …)` 把它指向这个文件——这正是 dsh-ops 官方
 *      目录向导（`lib/settings/wizard-actions.js`）用的同一条公开路径；
 *      已经配置成别的文件时绝不抢占，只在日志里提示可能需要手工合并。
 *
 * 代价（hack H13，docs/v1-09 §10；设计见 docs/v1-08 §8）：动到另一个插件的配置命名空间；settings.update
 * 写的是当前 profile 的 `cordis.patch.yml`。被否决的替代：让用户手写 YAML（违背
 * 「装好即用」）；把工具改挂 /api 路由绕过工具面（绕开宿主权限边界）。
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve as resolvePath, sep } from 'node:path'
import { randomBytes } from 'node:crypto'

/** 目录文档在 DSH home 下的相对路径（无 `..` 段、留在 home 内——`toolIndexFile` 解析闸同款约束）。 */
export const CATALOG_RELATIVE = 'catalogs/dsh-modpack.json'

/** 与 dsh-ops `parseToolIndex` 同款的语法（不合规会整份拒载，所以写入前先自检）。 */
const ID_RE = /^[a-z][a-z0-9._-]{0,63}$/u
const TARGET_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/u
const NON_PRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u

/**
 * 每个工具在目录里的名字与一句话描述。
 *
 * 目录行会原样进模型系统提示（`- <id>: <name> — <description>`），所以 `name`
 * 最多 80 字、`description` 最多 96 字，必须是单行可打印文本且没有首尾空白——
 * 这些是 dsh-ops 解析闸的硬限制，超一条整份文档被拒载。
 */
export const CATALOG_COPY = {
  modpack_pack: ['整合包·打包', '把当前 DSH profile 的插件与配置打包成整合包目录（含 vendor 包、配置片段、post-install 骨架）。'],
  modpack_finalize: ['整合包·自检', '校验整合包目录自洽性：metadata、plugins.txt、cordis-patch、vendor、post-install。只读。'],
  modpack_inspect_plugins: ['整合包·列插件', '列出整合包 plugins.txt 的插件，或当前 profile 已安装的插件。只读。'],
  modpack_summarize_configs: ['整合包·配置摘要', '总结整合包配置：文件清单、覆盖条目、被脱敏的键（不返回具体值）。'],
  modpack_effective_config: ['整合包·生效配置', '合并 bundle 默认与 profile 覆盖后，查看某个 entry 当前实际生效的配置。只读。'],
  modpack_pack_metadata: ['整合包·重写 metadata', '只重新生成整合包的 metadata.json（版本、平台、DSH 版本区间、计数）。'],
  modpack_write_post_install: ['整合包·写脚本骨架', '在整合包里写一份 post-install 脚本骨架（按平台），内容需人工补充。'],
  modpack_inspect: ['整合包·读整合包', '读取整合包目录并返回结构摘要（metadata、插件、配置、脚本）。只读。'],
  modpack_plan_install: ['整合包·安装计划', '计算把整合包装进某个 profile 的安装计划与冲突。只读。'],
  modpack_install: ['整合包·安装', '把整合包安装到指定 DSH profile：安装插件、写配置并给出后续步骤。'],
  modpack_uninstall: ['整合包·卸载', '把整合包从 profile 移除：卸载其插件、删除它写入的配置条目。先快照。'],
  modpack_init_profile: ['整合包·建空 profile', '新建一个空的 DSH profile 目录，用于隔离测试安装。'],
  modpack_run_post_install: ['整合包·跑 post-install', '执行整合包的 post-install 脚本（需用户看过脚本内容并确认）。'],
  modpack_snapshots: ['整合包·快照列表', '列出或清理安装整合包时自动生成的 profile 快照。'],
  modpack_registries: ['整合包·列 npm registry', '列出当前 profile 可用的 npm registry（默认源与回退源）。只读。'],
}

/** 工具名顺序（目录条目的稳定顺序）。 */
export const CATALOG_TOOLS = Object.keys(CATALOG_COPY)

/** 一行是否是可进入目录文本的合法单行。 */
function printableLine(text) {
  return typeof text === 'string' && text.trim() === text && text.length >= 1
    && text.length <= 96 && !NON_PRINTABLE.test(text)
}

/**
 * 生成并自检目录条目；任何一条不合规直接抛（写入前拦截，不留半份烂目录）。
 * @param toolNames - 要写进目录的工具名；省略则用 CATALOG_TOOLS。
 */
export function catalogEntries(toolNames = CATALOG_TOOLS) {
  const entries = []
  for (const name of toolNames) {
    const copy = CATALOG_COPY[name]
    if (copy === undefined) throw new Error(`dsh-modpack: catalog copy missing for tool ${name}`)
    const [title, description] = copy
    if (!ID_RE.test(name)) throw new Error(`dsh-modpack: catalog id invalid: ${name}`)
    if (!TARGET_RE.test(name) || name === 'run_code' || name.startsWith('ops_')) {
      throw new Error(`dsh-modpack: catalog target invalid: ${name}`)
    }
    if (!printableLine(title) || title.length > 80) throw new Error(`dsh-modpack: catalog name invalid: ${title}`)
    if (!printableLine(description) || description.length > 96) {
      throw new Error(`dsh-modpack: catalog description invalid: ${description}`)
    }
    entries.push({ id: name, name: title, description, kind: 'host', target: name })
  }
  return entries
}

/** 完整 v2 目录文档文本（末尾换行，与向导的写法一致）。 */
export function catalogDocument(toolNames = CATALOG_TOOLS) {
  return `${JSON.stringify({ version: 2, tools: catalogEntries(toolNames) }, null, 2)}\n`
}

/** DSH home：profileContext 给的优先，否则 DSH_HOME，再退到 ~/.dsh。 */
export function resolveDshHome(home) {
  if (typeof home === 'string' && home !== '') return resolvePath(home)
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv !== '') return resolvePath(fromEnv)
  return join(homedir(), '.dsh')
}

/**
 * 原子写：0700 目录 + 临时文件 + rename + realpath 边界复核。
 * 半份目录会被解析闸整份拒载并让整行降级，所以写入必须 all-or-nothing。
 */
function writeAtomic(absolute, text, root, mode) {
  const directory = dirname(absolute)
  mkdirSync(directory, { recursive: true, mode })
  const realRoot = realpathSync(root)
  const realDirectory = realpathSync(directory)
  if (realDirectory !== realRoot && !realDirectory.startsWith(`${realRoot}${sep}`)) {
    throw new Error('dsh-modpack: catalog target escapes the DSH home')
  }
  const tmp = join(directory, `.tmp-${randomBytes(4).toString('hex')}`)
  writeFileSync(tmp, text)
  renameSync(tmp, absolute)
}

/** 读一个服务：优先属性访问，再退到 `ctx.get(name)`（与 index.js 的 serviceOf 同义）。 */
function serviceOf(ctx, name) {
  const direct = ctx?.[name]
  if (direct !== undefined && direct !== null) return direct
  return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
}

/** dsh-ops 当前配置里的 ops-ptc.toolIndexFile（经 settings 服务；服务缺席视为未配置）。 */
export function configuredToolIndexFile(ctx) {
  try {
    const all = serviceOf(ctx, 'settings')?.describe?.({ redactSecrets: true })
    const row = (all ?? []).find((item) => item?.ns === 'dsh-ops')
    const value = row?.value
    const file = value?.['ops-ptc']?.toolIndexFile
    return typeof file === 'string' && file.trim() !== '' ? file.trim() : undefined
  } catch {
    return undefined
  }
}

/**
 * 确保目录落盘、且 ops-ptc 行指向它。幂等：文件内容一致就跳过写；行已配置就绝不改
 * （含配置成别的文件的情况——那是用户自己的目录，只能提示合并，不能抢）。
 *
 * @param options.ctx - Cordis 上下文（要能拿到 `settings` 服务）。
 * @param options.home - DSH home（`profileContext.home`）；缺省退到 DSH_HOME/~/.dsh。
 * @param options.config - 解析后的插件配置（读 `opsCatalog`）。
 * @param options.log - logger（可缺省）。
 * @param options.toolNames - 写进目录的工具名，缺省 CATALOG_TOOLS。
 * @returns `{ file, written, configured, note }` —— 供日志与路由展示。
 */
export async function ensureOpsCatalog({ ctx, home, config, log, toolNames = CATALOG_TOOLS } = {}) {
  const state = { file: CATALOG_RELATIVE, written: false, configured: false, note: null }
  if (config?.opsCatalog === false) {
    state.note = 'opsCatalog disabled by config'
    return state
  }
  const root = resolveDshHome(home)
  const absolute = join(root, CATALOG_RELATIVE)
  try {
    const document = catalogDocument(toolNames)
    const same = existsSync(absolute) && readFileSync(absolute, 'utf8') === document
    if (!same) {
      writeAtomic(absolute, document, root, 0o700)
      state.written = true
    }
  } catch (error) {
    state.note = `catalog write failed: ${error?.message ?? error}`
    log?.warn?.(`dsh-modpack: ${state.note}`)
    return state
  }
  const configured = configuredToolIndexFile(ctx)
  if (configured === CATALOG_RELATIVE) {
    state.configured = true
    return state
  }
  if (configured !== undefined) {
    state.note = `ops-ptc.toolIndexFile already points at ${configured}; merge catalogs manually if needed`
    log?.info?.(`dsh-modpack: ${state.note}`)
    return state
  }
  try {
    const settings = serviceOf(ctx, 'settings')
    if (settings?.update === undefined) throw new Error('settings service unavailable')
    await settings.update('dsh-ops', { 'ops-ptc': { toolIndexFile: CATALOG_RELATIVE } })
    state.configured = true
  } catch (error) {
    state.note = `catalog written but the ops-ptc row still reads the bundled catalog: ${error?.message ?? error}`
    log?.warn?.(`dsh-modpack: ${state.note}`)
  }
  return state
}
