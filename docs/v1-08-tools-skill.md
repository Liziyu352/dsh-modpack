# v1-08 · Tools 与 Skill

> 所有能力以 Tool 形式暴露给 LLM，并配一份 Skill 教它怎么用。

## 1. Tool 清单

### 1.1 Packer 侧

| Tool | 读 | 写 | 作用 |
|---|---|---|---|
| `modpack_pack` | profile | 整合包 | 入口。建目录、算清单、决定 session/inline |
| `modpack_inspect_plugins` | profile + registry | — | **批量**查插件信息、算 SemVer range |
| `modpack_pack_plugins_txt` | — | 整合包 | 写 `plugins.txt` |
| `modpack_pack_configs` | profile patch | 整合包 | 写 `cordis-patch/`（含脱敏） |
| `modpack_summarize_configs` | 整合包 | — | 只返回统计，**不返回内容** |
| `modpack_pack_metadata` | — | 整合包 | 写 `metadata.json` |
| `modpack_write_post_install` | — | 整合包 | 写 post-install 脚本 |
| `modpack_finalize` | 整合包 | — | 自查 V1–V7 |

### 1.2 Installer 侧

| Tool | 读 | 写 | 作用 |
|---|---|---|---|
| `modpack_inspect` | 整合包 | — | 解析 + 校验（V1–V8） |
| `modpack_plan_install` | 整合包 + profile | — | 算冲突与动作清单 |
| `modpack_install` | 整合包 + profile | **profile** | 执行（唯一写本机者） |
| `modpack_run_post_install` | — | 系统 | 显式执行脚本 |
| `modpack_prune_snapshots` | — | profile | 清理旧快照 |

### 1.3 通用

| Tool | 作用 |
|---|---|
| `modpack_effective_config` | 算某个插件三层合并后的最终配置（只读，帮 LLM 看清全貌） |

## 2. 统一约定

### 2.1 参数 schema

DSH 的 `defineTool` 接受两种 schema。**dsh-modpack 用原始 JSON Schema**（不是 `ParameterSchemaSpec`），因为：

- 不 import `@deepseek-ai/dsh-tools`（决策 D1）；
- `tools.register` 对原始 JSON Schema 一样接受（已核对 `packages/core/tools/src/index.ts:128`）。

```js
{
  name: 'modpack_plan_install',
  description: '...',
  parameters: {
    type: 'object',
    properties: {
      root: { type: 'string', description: '整合包仓库根目录绝对路径' },
      profile: { type: 'string', description: '目标 profile 名，默认 web' },
    },
    required: ['root'],
    additionalProperties: false,
  },
  output: {
    schema: { type: 'object', properties: { ... }, additionalProperties: true },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  },
  timeoutMs: 20_000,
  isConcurrencySafe: () => true,
  async execute(args, exec) { ... },
}
```

### 2.2 返回值约定

对齐用户现有插件（`dsh-global-todo-connector/lib/tools.js`）：

```js
// 成功
{ ok: true, value: ... }
// 失败（不 throw）
{ ok: false, reason: '<machine-readable>', error: '<human-readable>', ...extra }
```

**永不向调用方 throw**。理由：throw 会让 LLM 看到难读的栈信息，而结构化错误能让它自己决定重试还是换路。

例外：`exec.signal` 中断时 throw —— 这是取消，不是业务失败。

### 2.3 只读边界

| Tool 组 | 对本机 | 对整合包 |
|---|---|---|
| packer（除 `modpack_pack`） | **只读** | **读写** |
| `modpack_pack` | 只读 + 在 `$DSH_HOME/workspaces/` 建目录 | 读写 |
| `modpack_inspect` / `plan_install` | **只读** | 只读 |
| `modpack_install` | **写**（唯一例外，需确认） | 只读 |
| `modpack_run_post_install` | **写**（需双重确认） | 只读 |

**这是用户 m00001 §3 的硬要求**。实现上：所有 tool 里有且只有一个模块 `lib/profile-writer.js` 能写 profile，且它只在 `install` 路径被 import。

## 3. 每个 tool 的详细设计

### 3.1 `modpack_pack`

```ts
参数：
  outputRoot: string      必填  整合包仓库目录绝对路径
  name?: string           默认  basename(outputRoot)
  mode?: 'session' | 'inline'   默认 'session'
  redact?: 'auto' | 'all' | 'none'   默认 'auto'
  vendorGit?: boolean     默认 false
  linkMode?: 'auto' | 'vendor'   默认 auto（link: 依赖是否允许写成 registry spec）
  profile?: string        默认 当前 profile

返回：
  { ok: true, value: {
      mode: 'session' | 'inline',
      root: string,
      // mode=session:
      sessionId?: string, workspace?: string,
      // mode=inline:
      files?: string[],
      plugins: { name, spec, exact, source }[],
      warnings: string[]
  }}
```

流程见 `v1-06 §2`。

### 3.2 `modpack_inspect_plugins`

**批量**，一次处理整个清单。

```ts
参数：
  profile?: string
  names?: string[]        省略 = 全部第三方插件

返回：
  { ok: true, value: {
      plugins: {
        name: string
        installedSpec: string        // profile package.json 里的写法
        installedVersion: string
        source: 'registry' | 'git' | 'path' | 'tarball'
        // registry 源才有：
        compatibleRange?: string     // 算出的 SemVer range
        latestCompatible?: string
        declaredDshRange?: string    // 插件自己声明的 engines.dsh
        incompatibleNewerVersions?: { version, reason }[]
      }[]
    } }
```

**为什么批量**：LLM 若逐个调会浪费 20+ 次往返。

**内部实现**：
- registry 源 → `ctx.pluginManager.listVersions(name)`（一次拿全部版本 + `engines`）。
- path 源 → 读 `<path>/package.json`。
- git 源 → 不查（省一次网络），直接 `installedVersion`。

### 3.3 `modpack_summarize_configs`

**这个 tool 是"省 token"的关键。**

```ts
参数：
  root: string
  verbose?: boolean      默认 false

返回（verbose=false）：
  { ok: true, value: {
      totalFiles: 9,
      totalBytes: 14320,
      totalEntries: 9,
      files: [
        { file: 'cordis-patch/dsh-better-sidebar.yml', bytes: 1420, lines: 48,
          entryIds: ['better-sidebar'], redactedKeys: 0 },
        ...
      ]
    } }

返回（verbose=true）：
  同上 + 每个文件的完整内容
```

**LLM 默认拿 verbose=false**，只在需要判断某个插件配置是否合理时才 `verbose=true` 或走 `modpack_effective_config`。

### 3.4 `modpack_pack_configs`

```ts
参数：
  root: string
  redact?: 'auto' | 'all' | 'none'
  only?: string[]        只导这些插件（调试用）

返回：
  { ok: true, value: {
      written: { file, entryId, bundle, redacted: string[] }[],
      skipped: { entryId, reason }[],
      warnings: string[]
    } }
```

### 3.5 `modpack_install`

```ts
参数：
  root: string                   必填
  profile?: string               默认 'web'
  resolution?: 'backup' | 'isolate' | 'cancel'   冲突时必填
  force?: boolean                越过平台/DSH 版本检查
  dryRun?: boolean               默认 false —— 等价于只跑 plan
  runPostInstall?: boolean       默认 false

返回：见 v1-07 §10
```

**必须**在 `resolution` 缺失且有冲突时**不写入任何东西**，只返回三选项。

### 3.6 `modpack_run_post_install`

```ts
参数：
  root: string
  confirm: true                  必填
  timeoutMs?: number             默认 600_000
```

**内部**：先 `userQuestions.ask` 拿 approve，再执行。

## 4. Skill

### 4.1 形态

按用户现有插件的做法（**不走** `ctx.skills.register`，而是包内 `skills/` 目录 + 由 DSH 的 filesystem skill provider 发现）？

**决策 D16**：走 `ctx.skills.register()` **内存注册**。

理由：
- 插件包里的 `skills/` 目录需要用户配置 skill 搜索路径才生效，不是所有 profile 都有；
- `ctx.skills.register()` 是 DSH 官方 API（`packages/skill/skill/src/index.ts:442`），一次注册全局可见；
- 用户现有插件不走它是因为当时可能没有这个 API 或图省事，不代表它是更好的做法。

**代价**：skill 内容在 JS 里是字符串，不太好改。**补偿**：内容从 `skills/dsh-modpack.md` 读（打包进 `files`），运行时读文件再注册。这样既好改又不依赖路径配置。

### 4.2 Skill 内容

```markdown
---
name: dsh-modpack
description: 打包当前 DSH 插件环境为「整合包」仓库，或在另一台机器/另一个 profile 上安装整合包。用于分享/备份/复现一套配好的 DeepSeek Harness 环境。
---

# dsh-modpack

整合包 = 一个 git 仓库，含插件清单、插件配置、平台相关的 post-install 脚本。

## 什么时候用

- 用户说"把我的环境导出/备份/分享出去" → **打包**
- 用户说"装这个整合包"、"复现某个环境" → **安装**
- 用户给了一个含 `metadata.json` + `plugins.txt` 的仓库 → **安装**

## 打包

1. 先 `modpack_pack`，默认 `mode: 'session'`：会问用户要不要新开一个会话。
   - 用户同意 → tool 直接返回 `sessionId`，**你的工作结束了**，新会话里的 LLM 会继续。
   - 用户拒绝 → 用 `mode: 'inline'` 重调。
2. inline 模式下：
   - `modpack_inspect_plugins` 一次拿全部插件信息
   - `modpack_pack_plugins_txt`
   - `modpack_pack_configs`
   - `modpack_pack_metadata`
   - 视情况 `modpack_write_post_install`
   - `modpack_finalize` 自查

## 关于配置体积（重要）

`cordis-patch/` 可能有几十 KB。**非必要不要读**。

- 想知道有哪些配置 → `modpack_summarize_configs`（不含内容）
- 想知道某个插件最终生效配置 → `modpack_effective_config`
- 只有需要改某个具体插件配置时才读那一个文件

## 安装

1. `modpack_inspect` 看一眼（校验 + 摘要）
2. `modpack_plan_install` 算冲突
3. 有冲突 → **必须问用户**选 backup/isolate/cancel，不要自己决定
4. `modpack_install` 带 `resolution`
5. 把返回的 `nextSteps` 原样告诉用户（要重启、要补密钥、post-install 没跑）

## 禁止

- 不要执行 post-install 脚本，除非用户明确要求且你已把内容给他看过
- 不要 git commit / push
- 不要改用户 profile 里与整合包无关的配置
- 不要在 `redact: 'none'` 时把配置内容打印到对话里
```

### 4.3 注册

```js
ctx.inject(['skills'], skillsCtx => skillsCtx.effect(() => {
  const body = readFileSync(new URL('./skills/dsh-modpack.md', import.meta.url), 'utf8')
  const { frontmatter, content } = splitFrontmatter(body)
  return skillsCtx.skills.register({
    name: 'dsh-modpack',
    description: frontmatter.description,
    content,
    source: 'plugin',
    invocation: { modelInvocable: true, userInvocable: true },
  })
}, 'dsh-modpack:skill'))
```

## 5. 系统提示词注入

除了 Skill，还要在系统提示里放一句**极短**的路标，让模型知道有这个能力：

```js
ctx.inject(['systemPrompt'], p => p.effect(() => p.systemPrompt.section({
  name: 'dsh-modpack',
  order: 900,
  text: 'This profile supports **modpacks**: `modpack_pack` exports the installed plugin set plus its configuration into a git repository; `modpack_install` replays one. Load the `dsh-modpack` skill before doing either.',
}), 'dsh-modpack:prompt'))
```

**只放一句**。详细的都在 Skill 里。

## 6. Web 路由

两条，职责分开：

```js
ctx.inject(['webServer'], w => w.effect(() => {
  // 1. 设置页要的运行时事实：哪个 profile、打了多少插件、DSH 版本、平台。
  //    浏览器端没有 profileContext，这些只能问 Host。
  w.webServer.register({ kind: 'exact', path: '/api/dsh-modpack/status', auth: 'required', handler })
  // 2. install / plan 的完整结果页（tool render 会截断）。
  w.webServer.register({ kind: 'exact', path: '/api/dsh-modpack/report', auth: 'anonymous', handler })
}), 'dsh-modpack:routes'))
```

**一条 path 一条 route**：Host 的 exact 表按 path 建键，同 path 注册两次会抛 duplicate；方法分派在 handler 里做。

**`/status` 必须是 `auth: 'required'`**：它由设置页同源 fetch（带 cookie），没有任何理由放行匿名。它只读，且只回本 profile 的事实。

**`/report` 是 `auth: 'anonymous'` + 白名单**：`root` 参数必须在进程内的**已注册 root 集合**里（由 `modpack_inspect` / `modpack_install` 写入），否则 403。这是防目录遍历的手段 —— 白名单，不是路径检查，任何编码技巧都绕不过"这个目录从没被这个进程问过"。

## 7. 注册入口

```js
// lib/index.js
export const name = 'dsh-modpack'
export const inject = []
export const VERSION = '0.1.0'

export function apply(ctx, config) {
  ctx.inject(['tools'], toolCtx => toolCtx.effect(() => {
    for (const def of createTools(ctx, config)) toolCtx.tools.register(def)
  }, 'dsh-modpack:tools'))

  ctx.inject(['skills', 'systemPrompt'], sc => sc.effect(() => { /* ... */ }, 'dsh-modpack:skill'))

  ctx.inject(['webServer'], w => w.effect(() => { /* ... */ }, 'dsh-modpack:routes'))
}

export const Config = { /* schemastery-free: plain defaults */ }
export const DEFAULTS = { ... }
```

**不 import 任何 `@deepseek-ai/*`**（决策 D1）。

## 8. `ops-ptc` 预设的工具目录接入（`lib/ops-catalog.js`）

**问题**：`dsh-ops` 的 `ops-ptc` 预设装了一条 surface lock，把「既不是 `ops_`
名字、也不是宿主官方文件工具、又没有 v2 目录条目」的第三方 host 工具全部从
模型工具面藏起来（单一权威依据：dsh-ops `docs/动态工具目录.md`「作用域锁」）。
用户在 ops-ptc 会话里看到的就是"插件工具不存在"——不是工具没注册，是锁住了。

**做法**（与 `dsh-chat-cleaner` 用同一套公开机制）：

1. `catalogDocument()` 生成 15 条 `kind: "host"`、`target` = 真实工具名的 v2
   目录，原子写入 `$DSH_HOME/catalogs/dsh-modpack.json`（自己的命名空间，绝不
   写向导默认的 `ops-tools.user.json`）。
2. 仅当 `settings.describe()` 的 `dsh-ops` 行里 `ops-ptc.toolIndexFile` 为空时，
   用 `settings.update('dsh-ops', { 'ops-ptc': { toolIndexFile: 'catalogs/dsh-modpack.json' } })`
   把它指过去——这正是 dsh-ops 官方目录向导走的那条公开路径。已配置成别的文件
   时绝不抢占，只提示合并。
3. 关闭方式：设置页的 `opsCatalog` 开关（默认开），或把 `toolIndexFile` 改回去。

**约束**（写入前自检，不合规直接抛，不留半份烂目录）：`id` / `target` 符合
`^[a-z][a-z0-9._-]{0,63}$` 且 target 不是 `run_code` 或 `ops_*` 前缀；`name` ≤ 80、
`description` ≤ 96，单行可打印且无首尾空白；文件写入用临时文件 + rename + realpath
边界复核。

**代价（hack H13，`v1-09 §10`）**：改写了另一个插件（`dsh-ops`）的配置命名空间
并往用户 DSH home 写一个目录文件；被否决的替代方案是让用户手写 YAML（违背
"装好即用"）或把工具改挂 `/api` 路由绕开工具面权限（绕开宿主权限边界）。

**测试**：`test/run.mjs` 的 `ops-catalog:` 两条——登记工具清单与目录条目一一对应；
写目录 + 仅认领未配置的 `ops-ptc` 行、不抢别人的、`opsCatalog: false` 时连文件都不写。
