# v1-07 · Installer（安装器）

> 对应 `v1-00` 决策 D11、D12、D15。本文定义 **整合包 → profile** 的完整流程。这是**唯一会写本机**的部分。

## 1. 三阶段

```
inspect  →  plan  →  apply
（只读）    （只读）   （写，需确认）
```

| 阶段 | tool | 写盘 | 说明 |
|---|---|---|---|
| inspect | `modpack_inspect` | 否 | 解析整合包，报告"它要什么" |
| plan | `modpack_plan_install` | 否 | 对比本机，算出冲突与动作清单 |
| apply | `modpack_install` | **是** | 快照 → 装 → 合并配置 → 启用 → 验证 |

**必须**先 plan 后 apply。apply 内部会重跑一次 plan（防止 plan 和 apply 之间本机变了）。

## 2. inspect：解析整合包

按 `v1-01 §7` 的 V1–V8 校验，产出：

```ts
interface ModpackInspection {
  ok: boolean
  metadata: Metadata
  plugins: ParsedPlugin[]        // 来自 plugins.txt
  configs: {
    file: string                 // 相对路径
    entryId: string
    bundle: string
    redacted: string[]           // 键路径列表
  }[]
  postInstall: { file: string; platform: string; matched: boolean }[]
  vendor: { file: string; exists: boolean; bytes: number }[]
  errors: ModpackError[]
  warnings: ModpackError[]
}
```

**不读取** `cordis-patch/*.yml` 的完整内容 —— 只提取 `id` / `name` / 头注释。理由：内容可能很大（本机 27KB），而 inspect 的用途是"快速看一眼"。

## 3. plan：冲突判定

### 3.1 读本机现状

```js
const manifest = readProfileManifest(profileDir)     // package.json
const installed = manifest.dependencies ?? {}
const bundles  = manifest.dsh?.profile?.bundles ?? []
const currentPatch = readTextOrNull(join(profileDir, 'cordis.patch.yml'))
```

### 3.2 逐插件判定

对 `plugins.txt` 的每一项：

```
parsed.name 找到已装的吗？
  ├─ 没有 → action: "install"
  └─ 有    → 比较版本：
             installedVersion = 解析 installed[name] 或读 node_modules 的版本
             
             exact 为空？
               → action: "keep"（warn: unknown-target）
             
             satisfies(installedVersion, spec 的 range)？
               → true  → action: "keep"
               → false → action: "conflict"，记 conflict 详情
```

### 3.3 conflict 详情的形态

```ts
interface PluginConflict {
  name: string
  installedSpec: string        // 本机 package.json 里的写法
  installedVersion: string     // 实际版本
  requiredSpec: string         // 整合包要求的
  requiredRange: string        // 解析出的 range
  targetVersion: string        // 整合包的 exact
  reason: 'out-of-range' | 'unknown-installed'
}
```

### 3.4 plan 的产出

```ts
interface InstallPlan {
  ok: boolean
  conflicts: PluginConflict[]
  actions: (
    | { kind: 'install', name: string, spec: string, source: 'registry'|'vendor'|'git' }
    | { kind: 'keep',    name: string, version: string }
    | { kind: 'replace', name: string, from: string, to: string }
  )[]
  configPlan: { file: string, entryId: string, action: 'append'|'replace' }[]
  postInstall: { file: string, matched: boolean } | null
  targetProfile: string
}
```

## 4. 冲突：三个选项（决策 D12）

`plan` 发现 `conflicts.length > 0` 时，**不 abort**，而是返回三个选项。用户 m00001 §3.2 明确要求：

### 4.1 选项 1：备份并更改已有插件版本

**做什么**：

1. 把**冲突的那几个**插件当前的版本记录进快照（`v1-07 §5`）。
2. `installBundle(targetSpec)` —— pnpm 会把版本改过去。
3. 修改 `package.json` 里对应的 spec（这是 pnpm 自己做的）。
4. 配置层照常合并。

**风险**：降级/升级可能让别的插件不兼容（peer 依赖）。所以：

- 只对 **conflict 列表里** 的插件动手，**不**全量重装。
- 装完后 `plan` 重跑一遍，若出现**新的**冲突则回滚。
- 返回 `warnings`："插件 X 从 1.2.0 降到 1.1.0，可能影响依赖它的插件"。

### 4.2 选项 2：新建 profile（版本隔离）

**做什么**：

1. `profileName = metadata.name`（kebab-case，`v1-05 §2.1` 已保证合法）。
2. 若 profile 已存在 → 问用户"复用还是覆盖"。
3. 新建目录 `$DSH_HOME/profiles/<name>/`：
   - 复制**当前 profile 的 `cordis.patch.yml` 里与整合包无关的部分**？**不**。
   - 从模板初始化：`initProfile(dir, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])`。
   - **不继承**用户的任何配置 —— 这是"干净的新环境"。
4. 全部安装在这个新 profile 里。
5. 返回："用 `dsh <name>` 启动隔离环境"。

**为什么隔离 profile 从 base+web-app 起**：这是 DSH 的 `web` 模板（`PROFILE_TEMPLATES.web`），保证能启动。

**用户怎么进去**：`dsh <profileName>`（launcher 支持，见 `apps/cli/src/args.ts` 的 `dsh <name>` 缩写）。

### 4.3 选项 3：取消

`apply` 直接返回 `{ applied: false, cancelled: true }`。同时返回冲突详情与"去哪里手动改"（`~/.dsh/profiles/web/package.json`）。

**UI 呈现**：用 `ctx.userQuestions.ask` 弹一个三选一。

```json
{
  "id": "conflict-resolution",
  "header": "插件版本冲突",
  "question": "有 3 个插件已安装的版本不满足整合包要求：\n\n- dsh-mnemon 已装 0.5.30，整合包要求 ^0.5.50\n- ...\n\n你想怎么处理？",
  "options": [
    { "label": "备份并更改已有插件版本", "description": "把冲突插件改成整合包要求的版本，其他插件不动" },
    { "label": "新建 profile 并安装（版本隔离）", "description": "在 ~/.dsh/profiles/<name>/ 建一个干净环境，用 dsh <name> 启动" },
    { "label": "取消", "description": "什么都不改，我给你手动配置的路径" }
  ]
}
```

## 5. 快照与回滚（决策 D11）

### 5.1 快照什么

apply **开始前**，把以下文件复制到 `<profile>/.dsh-modpack-snapshots/<ts>/`：

| 文件 | 必需 |
|---|---|
| `package.json` | 是 |
| `pnpm-lock.yaml` | 是（存在才复制） |
| `cordis.patch.yml` | 是（存在才复制） |

**不**快照 `node_modules` —— 太大，且 pnpm 自己能恢复（有 lockfile）。

### 5.2 回滚条件

以下任一发生即回滚：

| 触发 | 回滚范围 |
|---|---|
| 任一 `installBundle` 返回 `application: 'failed'` | 全部 |
| 合并配置时抛错 | 全部 |
| 重跑 plan 发现新冲突 | 全部 |
| 用户取消（`exec.signal` 中断） | 全部 |

**回滚动作**：把快照文件复制回去，然后 `pnpm install`（用恢复的 lockfile）把 `node_modules` 修回来。

### 5.3 不回滚的情况

- post-install 失败（`v1-04 §5.2`）。
- 某个插件装成功了，另一个失败了——**这些都不留着**，全部回滚。全有或全无。

### 5.4 快照的清理

`modpack_prune_snapshots(days)` 删除 N 天前的快照。**不自动删**，避免用户想回滚时发现没了。

## 6. apply：步骤序列

```text
1. 重跑 plan（本机可能变了）
   └─ 若 conflicts 非空且未指定 resolution → 返回三选项，不写盘

2. 生成快照（§5.1）

3. [resolution === 'isolate' 时] 创建新 profile，切换到它

4. 装插件（顺序：registry → vendor → git）
   for (action of actions.filter(a => a.kind === 'install')) {
     const spec = resolveSpec(action)        // vendor 转绝对路径
     const r = await pluginManager.installBundle(spec, { saveExact: true })
     if (r.application === 'failed') → 回滚并 abort
     if (r.pendingBuilds?.length) → 记下，事后一并问用户
   }

5. 处理 pendingBuilds（若有）
   └─ 用 userQuestions 问"这些包的安装脚本需要批准：[列表]"
      ├─ 用户同意 → installBundle 重跑，带 approvedBuilds
      └─ 用户拒绝 → 记 warning，继续

6. 合并 cordis-patch/ 到目标 profile 的 cordis.patch.yml（§7）

7. 启用被禁用的？—— 不。installBundle 默认已 enable；
   配置层里的 disabled:true 会在下次启动时生效。

8. 验证：重跑 plan，确认 conflicts 为 0
   └─ 不为 0 → 回滚并 abort

9. 返回结果
```

### 6.1 为什么 `saveExact: true`

用户 m00001 §2.2 说 exact 版本是"install 在新安装插件时的默认版本"。`saveExact` 让 `package.json` 里写死版本，而不是写 `^x.y.z`。

**但注意**：我们传的 spec 是**整合包里的 range**，不是 exact。所以实际效果是 `package.json` 里写 `^0.5.50`。

**决策**：用 `saveExact: false`（默认），让 range 进 `package.json`。理由：整合包的 range 已经表达了"作者认为能跑的范围"，写死 exact 会让后续 `dsh plugin update` 变得别扭。

**例外**：`exact` 非空且 range 为空（`plugins.txt` 只写了一个裸包名）时，用 `spec@exact` 装。

### 6.2 `installBundle` 的 `already-installed` 问题

DSH 的 `installBundle` 在**启用 HMR** 时，若同名包已装会抛 `already-installed`。

**处理**：installer 在装之前**先查** `plan.actions` —— 已装且版本满足的插件根本不在 `install` 列表里（它们走 `keep`）。所以正常情况下不会踩到。

若仍踩到（race condition），回退为 `pluginManager.updateBundle(name, version)`。

## 7. 合并配置（文本级，保留注释）

见 `v1-03 §6`。实现要点：

### 7.1 定位 entry

用最小 YAML 解析器扫 `cordis.patch.yml`，产出：

```ts
interface LocatedEntry {
  id: string
  startLine: number   // `- insert:` 或 `- id:` 的起行
  endLine: number     // 该 entry 的最后一行的下一行
}
```

扫描方式：按顶格 `- ` 切块，每块找 `id:`。

### 7.2 替换 / 追加

| 情况 | 操作 |
|---|---|
| 目标里有同 `id` 的块 | 用新块**替换**该行区间 |
| 目标里没有 | 在文件末尾追加（前面补一个空行） |
| 目标文件不存在 / 为空 | 直接用新内容（带一个文件头注释） |

### 7.3 变量替换

合并前对每个 config 做 `${VAR}` 替换（`v1-05 §5.1`）。

### 7.4 幂等性

同一整合包装两次，第二次 `plan` 应该产出"全部 keep、配置全部 replace 成同样的内容"。**结果文件应逐字节相同**（除了注释里可能有时间戳——所以**不要在生成的 YAML 里写时间戳**）。

## 8. vendor 的解析

`plugins.txt` 里的 `./vendor/x.tar.gz` → 绝对路径：

```js
const abs = resolve(modpackRoot, spec.replace(/^\.\//, ''))
const r = await pluginManager.installBundle(abs, {})
```

DSH 的 `inspect` 对 tarball 会检查 `existsSync(parsed.path)`，所以**必须**转绝对路径（相对路径会相对 profile 目录解析，而不是整合包目录）。

## 9. 隔离 profile 的细节（决策 D15）

### 9.1 建 profile

```js
const dir = join(dshHome, 'profiles', metadata.name)
if (existsSync(join(dir, 'package.json'))) {
  // 已存在 → 问用户
  return userQuestions.ask({ ... "profile 已存在，复用还是覆盖？" })
}
await initProfile(dir, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])
```

`initProfile` 是 DSH 的内部函数（`packages/boot/app-boot/src/profile.ts:198`），**不在 Service 上暴露**。所以 dsh-modpack 需要**自己实现等价逻辑**：

```
mkdir -p <dir>
写 package.json: { name:"dsh-profile-<name>", private:true, dependencies:{}, dsh:{profile:{bundles:[base, web-app]}} }
写空 cordis.patch.yml
写 pnpm-workspace.yaml: nodeLinker: hoisted / autoInstallPeers: false
```

这正是 `initProfile` 做的事（已核对源码）。**逐字段对齐**，否则 pnpm 行为不一致。

### 9.2 装完怎么启动

返回值里给：

```
启动隔离环境：dsh <profileName>
```

不自动切换用户当前会话的 profile（那需要重启 DSH）。

## 10. 结果形态

```ts
interface InstallResult {
  ok: boolean
  applied: boolean
  mode: 'in-place' | 'isolated'
  profile: string
  installed: { name: string, spec: string, version?: string }[]
  kept: { name: string, version: string }[]
  replaced: { name: string, from: string, to: string }[]
  configs: { file: string, entryId: string, action: 'append'|'replace' }[]
  redacted: { plugin: string, key: string }[]      // 需要用户手动补的
  postInstall: { file: string, executed: boolean, exitCode?: number } | null
  snapshot: string                                  // 快照目录绝对路径
  warnings: string[]
  errors: ModpackError[]
  nextSteps: string[]                               // "重启 DSH 生效" / "补 3 个密钥"
}
```

## 11. 安装后要用户做的事

installer 必须**主动**把这些端上来，而不是让用户自己发现：

1. **被脱敏的配置项** → 列表 + 每个项的 `cordis-patch` 文件路径。
2. **没跑 post-install** → 路径 + 一行命令。
3. **需要重启** → 绝大多数插件变更需要重启 DSH 才生效。
4. **快照位置** → "后悔了就 `cp` 回来"。

这四条写进 `nextSteps`，tool 的 render 里也呈现。
