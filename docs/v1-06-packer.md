# v1-06 · Packer（打包器）

> 对应 `v1-00` 决策 D5、D10、D13。本文定义 **profile → 整合包** 的完整流程。

## 1. 职责边界

| 做 | 不做 |
|---|---|
| 读本机 profile 的 `package.json` / `cordis.patch.yml` | 改动本机 profile 的任何文件（**只读**） |
| 查 npm registry 算兼容 range | 上传 / push / 发邮件 |
| 把非 npm 插件打成 tarball | 执行 post-install |
| 写整合包仓库（唯一允许写的目录） | 写 `$DSH_HOME` 以外的位置（除 packer 工作区） |
| 生成 `metadata.json` / `plugins.txt` / `cordis-patch/` / `post-install/` | 替用户决定 git 提交信息 |

## 2. 两种模式

用户 m00001 §3.1 明确要求二选一：

### 2.1 Session 模式（推荐，默认）

**触发**：调用 `modpack_pack` 时 `mode` 未指定或 `mode: "session"`。

**流程**：

```
1. 读 profile → 算出「第三方插件清单」（见 §3）
2. ctx.userQuestions.ask 询问：
   "是否新建一个 Session 来生成整合包？"
   [是，新建 Session]  [否，直接生成文件]
3. 用户选「是」：
   3a. 目标工作区 = $DSH_HOME/workspaces/dsh-modpack-packer
   3b. 若不存在 → 创建；若存在 → 再问一次「使用已有的 dsh-modpack-packer 工作区？」
   3c. ctx.sessionController.create({ cwd: <工作区绝对路径> })
   3d. 向新会话注入一条初始消息（见 §2.3）
   3e. 本次 tool 调用**立即返回** { mode:'session', sessionId, workspace }
4. 用户选「否」：
   4a. 走 inline 流程（§2.2）
```

**为什么新开 Session**：打包要读 npm registry、要判断每个插件需要什么 post-install、要写 README —— 这些都吃 token。放在用户当前会话里会把上下文顶爆。新会话有独立上下文。

### 2.2 Inline 模式

**流程**：

```
1. 读 profile → 第三方插件清单
2. 直接生成 plugins.txt / cordis-patch/ / metadata.json
3. 生成 post-install 模板（只有骨架，内容留给用户/LLM 后补）
4. 返回 { mode:'inline', root, files:[...], warnings:[...] }
```

优点：不弹窗、不建会话、一次调用完事。缺点：post-install 只有空骨架。

**决策 D10**：inline 模式下**不**弹编辑器 UI（v1 不做 client 插件），而是把文件写到磁盘并**返回每个文件的绝对路径 + 前 40 行预览**。用户用自己习惯的编辑器改。

### 2.3 Session 模式注入的初始消息

注入的不只是"清单"，还有**指令**，让新会话里的 LLM 知道该怎么干：

```text
你要为一个 DeepSeek Harness profile 生成「整合包」。

整合包根目录：<root>
DSH 版本：0.2.3-alpha.2

已安装的第三方插件（共 N 个）：
  - dsh-mnemon@0.5.56
  - dsh-global-todo-connector@link:/home/liziyu352/...
  - dsh-context-fold@git+https://...#7afc...
  ...

请按顺序：
1. 调用 modpack_inspect_plugins 拿到每个插件的信息（不要自己逐个读文件）
2. 调用 modpack_pack_plugins_txt 生成 plugins.txt
3. 调用 modpack_pack_configs 生成 cordis-patch/
4. 调用 modpack_pack_metadata 生成 metadata.json
5. 阅读 plugins.txt，判断是否还需要插件之外的东西（本地服务、MCP server、
   模型权重），若有则调用 modpack_write_post_install 写脚本
6. 最后调用 modpack_finalize 自查

注意：
- 对所有插件的 cordis-patch 采取「非必要不读」策略：先用 modpack_summarize_configs
  拿到体积和条目数，只有需要判断内容时才读单个文件。
- 不要执行任何 post-install 脚本。
- 不要 git commit / push。
```

**这段文本由 packer 生成**，把"当前 profile 的实际数据"填进去。**不调用** `ctx.sessions.create` 之外的东西 —— 会话里的 LLM 自己会调 tool。

### 2.4 为什么由 JS 生成清单而不是让 LLM 读

用户 m00001 §3.1：「这一步由 JS 脚本进行，不要让 LLM 全读一遍，不然 token 消耗量极大」。

本机的 profile 有 28 个依赖、34 个 bundle、27KB patch。全读 = 几万 token。而"读 package.json 的两段、读每个 patch 文件的 YAML"是**确定性工作**，JS 做又快又准。

所以：**JS 做数据提取，LLM 只做判断**（"这个插件还需要什么"、"README 怎么写"）。

## 3. 第三方插件的判定

从 profile 的 `package.json` 读：

```js
const manifest = JSON.parse(readFile(join(profileDir, 'package.json')))
const deps = manifest.dependencies ?? {}          // name -> spec
const bundles = manifest.dsh?.profile?.bundles ?? []  // 有序的 bundle 名单
```

### 3.1 排除规则

从 `bundles` 里排除：

1. `@deepseek-ai/dsh-base`（基础 bundle，用户明确说排除）
2. `@deepseek-ai/dsh-web-app`（web 外壳，用户明确说排除）

**只排除这两个**。用户特意强调「没错，experimental plugin 也算」—— 所以 `@deepseek-ai/dsh-experimental-terminal-bundle`、`@deepseek-ai/dsh-deepseek-chat-import` **要保留**。

### 3.2 为什么用 `bundles` 而不是 `dependencies`

`dependencies` 里可能有**不是 bundle** 的包（被某个 bundle 依赖的普通库）。`bundles` 是 DSH 真正会加载的插件名单。

**但**：`bundles` 里的包可能在 `dependencies` 里没有（例如 `@deepseek-ai/*` 由 installation 提供，不在 profile 的 deps 里）。所以：

```js
for (const name of bundles) {
  if (EXCLUDED.has(name)) continue
  const spec = deps[name] ?? resolveInstallationSpec(name)   // 后者给 installation 版本
  ...
}
```

`resolveInstallationSpec` 的做法：在 DSH installation 的 `node_modules/<name>/package.json` 读 `version`。

### 3.3 已禁用但仍在 `bundles` 里的

照常导出（`v1-02 §5`），配置层带 `disabled: true`。

## 4. 非 npm 插件的处理（决策 D5）

判据：`deps[name]` 的形态

| spec 形态 | 判定 | 处理 |
|---|---|---|
| `1.2.3` / `^1.2.3` / `latest` / `latest` 之类 | registry | 查 registry 算 range |
| `link:/abs/path` 或 `file:/abs/path` | 本地目录 | 先查 registry：能证明与已发布版本等价 → **远程包**；否则 **打包成 tarball**（修订见 v1-10） |
| `git+https://...` / `github:user/repo` | git | **保留 URL**（默认） |
| `https://.../x.tgz` | 远程 tarball | 原样保留 URL |

### 4.1 本地目录 → tarball

> **修订（见 [v1-10](v1-10-link-plugins.md)）**：这一节的无条件 tarball 化已被推翻。
> 正确的顺序是先问 registry：能证明本地副本与已发布版本内容等价时用远程包，
> 否则才 tarball。理由有三条，都在 v1-10 里给了实测证据：
> ① `link:` 多打在作者的开发目录上，里面有 `.env`、运行产物、测试脚本，
> 而 vendoring 用的是**黑名单**（只排 4 个目录名 + 3 个后缀），
> npm 用的是 `files` **白名单**——实测同一个包两边文件集相差 8 个；
> ② 版本号相等不代表文件集相等；
> ③ 远程包本身就是脱敏后的产物，降级顺带消掉泄露面。
> 本节余下内容保留，作为"无法证明等价时"的分支。

```
源目录：/home/liziyu352/dsh-global-todo-connector
      ↓
排除：node_modules/  .git/  *.log  .dsh-modpack-tmp/
      ↓
tar -czf vendor/dsh-global-todo-connector-0.9.0.tar.gz \
    --exclude=node_modules --exclude=.git --transform 's,^,package/,' -C <源目录> .
      ↓
plugins.txt 写：./vendor/dsh-global-todo-connector-0.9.0.tar.gz  # 0.9.0
```

**关键点**：
- 必须有顶层 `package/` 目录，这是 npm tarball 的规范形态，`pnpm add ./x.tar.gz` 认。
- 版本从源目录的 `package.json` 读（**不是**从 `node_modules` 读 —— link 依赖的目标目录才是权威）。
- 若源目录没有 `package.json` → `abort('not-a-package')`。
- 若源目录有 `prepare` / `prepack` 脚本 → **warn**，因为它们没跑过，tarball 里可能是未构建的源码。

#### 4.1.0 已实装：先问 registry，证明不了才 tarball（0.3.0）

上面那段"修订"已落地为 `lib/link-resolve.js`。判据（`decideLink`）是**两项独立证明**，
缺一即 vendor —— 版本号相等不算证据：

| 证明 | 来源 | 缺了它为什么不行 |
|---|---|---|
| 发布版的 `gitHead` | `pnpm view <name> version gitHead versions --json` | npm 允许用 `--ignore-scripts` / 换一台机器发布，tag 指向的提交与本地 HEAD 无必然关系 |
| 本地 `git HEAD` + `git status --porcelain` 为空 | `git -C <dir> rev-parse HEAD` / `status --porcelain` | 本地可能领先/落后于发布点，或带着未提交的改动——那是不存在于任何发布版的代码 |

三种真实样本的判定（实测）：

| 插件 | registry 回答 | git | 结论 |
|---|---|---|---|
| `@liziyu352/dsh-desktop-web` | 0.2.0，gitHead `ca1d651` | HEAD `ca1d651`，干净 | **registry**：写 `@liziyu352/dsh-desktop-web@^0.2.0` |
| `dsh-global-todo-connector` | `ERR_PNPM_FETCH_500`（npmmirror 对不存在的包回 500，不是 404） | HEAD `5d8f979`，干净 | **vendor**：无法判定 |
| `dsh-modpack` | 0.2.1，gitHead `88d2430` | HEAD `0d0895f`，13 处改动 | **vendor**：工作树有未提交改动 |

**`pnpm view` 的两个必要参数**：`--config.fetch-retries=0`（否则"包不存在"被当可重试失败，
无限退避到超时：实测 12057ms timedOut vs 1452ms 返回）与 `--config.fetch-timeout=5000`。

**"无法判定"不是错误**：超时、500、`fetch failed` 都落到 `status: 'unknown'`，结果是 vendor
（保守方向），`why` 里写明 registry 说了什么。判定行同时进 `metadata.json` 的
`linkResolutions`（tarball 自身说不出里面是什么，这是读者唯一的记录）与 `modpack_pack` 的
返回值。

`linkMode: 'vendor'` 跳过整个 registry 探测——作者已经知道要归档时，问一次 registry 只是
多等 1.5 秒。

#### 4.1.1 符号链接（v1.1）

`link:` 依赖 `dsh.profile.bundles` 里那条指向的，就是**本机某个真实目录**；包内出现符号链接是常态而不是例外。三种情形必须分开处理：

| 情形 | 处理 | 理由 |
|---|---|---|
| 指向**包内**的文件（`lib/alias.js -> real.js`） | **展开成真实字节**归档 | 读者能复现，扁平化后归档自包含 |
| 指向**包外**的文件（`/etc/hostname`） | **拒绝** + warn | 归档它的字节等于把作者没发布的文件塞进别人的 profile；归档链接本身又让整合包依赖打包机的文件系统 |
| **悬空**链接 | 拒绝 + warn | 没有字节可归档 |

实现是 `lib/fsx.js` 的 `resolveLink(root, absolute)`：`realpathSync` 后判 `isInside(root, real)`。
**判 `isInside` 时两边都要 `realpath`** —— 用未解析的父目录去比已解析的子路径，会在父目录本身是软链接时报 false，而 `link:` 依赖正好制造这种情形。

目录型软链接（`shared -> lib`）**不展开**（会在 tar 里产生前缀重复的整个子树），只 warn。

### 4.2 为什么 git 源默认保留 URL

- git 源**公开可获取**，tarball 反而让整合包变大且**不可审计**（二进制 blob）。
- commit 锚点定死了内容，等价于 lockfile。
- 若仓库将来被删，tarball 也救不了（用户仍要更新），所以"自包含"是伪需求。

`--vendor-git` 开关存在，给"git 源可能是私有仓库、使用者未必有权限"的场景。

### 4.3 私有 git 仓库

若 `git ls-remote` 失败（需要认证），packer **必须**：

1. 不静默降级；
2. `warn`："`<pkg>` 的 git 源无法匿名访问，使用者需要自己的凭据；建议改用 `--vendor-git` 或改用手写 post-install 引导"。

## 5. 配置导出

见 `v1-03`。packer 的职责是：

1. 读 `<profile>/cordis.patch.yml`；
2. 解析成 entries（保留每条的**原始行区间**，用于后续可能的文本替换）；
3. 对每个 entry，找它的 `name` 对应的 bundle：
   - 找到 → 写到 `cordis-patch/<safeName>.yml`
   - 找不到 → 写到 `cordis-patch/_profile.yml`
4. 脱敏（`v1-03 §5`）；
5. 序列化 + 头注释。

### 5.1 脱敏在序列化前还是后

**序列化前**，在 JS 对象上做。理由：序列化后是文本，正则匹配容易误伤（比如一个字符串值里含 `"password:"`）。

## 6. 打 tarball 的实现（零依赖）

Node 22+ 有 `zlib`，`tar` 格式本身很简单。最小实现：

```js
// lib/tar.js —— 约 230 行
// 只支持：写入普通文件、目录；POSIX ustar 头。
// **不写符号链接成员**：调用方（packer）在归档前就把链接展开成它指向的字节，
// 所以写进 tar 的永远只有普通文件 —— 这样任何 tar 实现都能原样解开。
export function createTar(entries)   // entries: { path, content, mode?, mtime?, type? }
export function readTar(buffer)      // → { entries, warnings }
```

**为什么不用 `tar` 命令**：Windows 上不一定有；跨平台一致性；不需要外部进程。

**为什么不用 `tar-stream` / `tar` npm 包**：决策 D1，零依赖。

**代价**：要自己处理 ustar header 的 checksum、长文件名（`prefix` 字段或 PAX 扩展）。**v1 限制**：文件名超过 100 字符时**报错**（`path-too-long`），让用户改名。绝大多数 npm 包不会踩到。

### 6.1 读取 tarball（installer 用）

installer **不需要解包**——它把 tarball 路径直接喂给 `installBundle`，由 pnpm 解。所以只需要写，不需要读。

## 7. 生成的产物一览

一次 `mode: "inline"` 的打包产出：

| 文件 | 来源 |
|---|---|
| `metadata.json` | §3 + `v1-05` |
| `plugins.txt` | §3 + §4 + `v1-02` |
| `cordis-patch/*.yml` | §5 |
| `post-install/install-<platform>.<ext>` | 模板（§8） |
| `vendor/*.tar.gz` | §4.1 |
| `README.md` | 模板（§9） |
| `.gitignore` | 模板 |
| `LICENSE` | **不生成** —— 许可证是作者的法律选择，不能替 |

## 8. post-install 模板生成

即使没有可推测的内容，**也生成一份**骨架，因为：

- 用户往往事后才想起"我还需要装 X"；
- 骨架里有正确的 shebang、变量、注释格式，省得他查文档。

内容只包含 §6 的模板 + `# TODO: 在这里写实际步骤`。**不编造步骤**。

若 `platforms` 有多个，为每个平台各生成一份？**不**。只生成**当前平台**的一份，其余留给用户/LLM。理由：不知道别的平台要装什么，编造会导致使用者踩坑。

## 9. README 模板

```markdown
# <displayName>

<description>

- **DSH 版本**：`<dsh.version>`（打包于 `<dsh.built>`）
- **平台**：<platforms 逗号分隔>
- **插件数**：<counts.plugins>

## 安装

```bash
dsh plugin add <repo>        # 或
```

在 DSH 里让 LLM 调用：
```
modpack_install root=<本地路径>
```

## 插件清单

见 `plugins.txt`。

## 需要手动补的配置

以下配置项在打包时被脱敏，需要你自己填：

- `<pkg>` → `config.xxx.secretKey`

## 安装后步骤

见 `post-install/`。

## 许可证

<license or "未声明">
```

## 10. 失败与中断

| 情况 | 行为 |
|---|---|
| 目标目录非空且不含 `metadata.json` | `abort('not-empty')` —— 不覆盖别人的仓库 |
| 目标目录含 `metadata.json` 且 `name` 不同 | `abort('name-mismatch')` |
| 目标目录含 `metadata.json` 且 `name` 相同 | **覆盖**（这是重新打包），但先备份到 `.dsh-modpack-tmp/backup-<ts>/` |
| 重新打包后 `vendor/` 里残留旧 tarball | 新 `plugins.txt` 不再引用的 `*.tar.gz` 一并删除（`stale-vendor-removed`）；非 tarball 文件不动 |
| 打包中被打断 | 就地留下半成品 + `.dsh-modpack-tmp/`；**不自动清理**（用户可能想救） |
| npm registry 不可达 | 该插件 range 退化为 `^<exact>` + `warn`；不 abort |

## 11. Packer 的 tool 清单

拆分（而不是一个大 tool），让 LLM 能分步、能重试：

| tool | 作用 |
|---|---|
| `modpack_pack` | 入口：建目录、算清单、决定模式（session/inline） |
| `modpack_inspect_plugins` | 查每个插件的 registry 信息、算 range（**批量，不逐个读文件**） |
| `modpack_pack_plugins_txt` | 写 `plugins.txt` |
| `modpack_pack_configs` | 写 `cordis-patch/`（含脱敏） |
| `modpack_summarize_configs` | 只返回"每个文件多少行、几个 entry、脱敏了几个键"，**不返回内容** |
| `modpack_pack_metadata` | 写 `metadata.json` |
| `modpack_write_post_install` | 写 post-install 脚本 |
| `modpack_finalize` | 自查：跑 `v1-01 §7` 的 V1–V7 |

详见表驱动见 `v1-08`。
