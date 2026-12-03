# dsh-modpack v1 · 总览

> 状态：设计稿（v1）。实现以本文档为准；实现过程中与本文档不符之处，必须回头改本文档。
> 作者：Liziyu352 · 起草：2026-12-01

---

## 1. 背景

DeepSeek Harness 装好、插件配好之后，没有一种**统一、快速、完整**的方式把这套环境复制出去。

- 直接复制 `~/.dsh` 不行：里面有绝对路径、本机密钥、与机器绑定的状态，换台机器大概率起不来，还会把凭据泄露出去。
- 现有的"插件整合包"只是一张**插件清单**，帮你把包装上；但**配置**（谁被禁用、每个插件填了什么参数）没法带走。装完是"一堆默认配置"，不是"作者那套环境"。

目标：给 DSH 引入 **整合包（modpack）** 概念——像 Minecraft 整合包那样，把「装了哪些插件」「每个插件怎么配的」「除插件之外还要装什么」三件事一起版本化、分发、还原。

## 2. 目标与非目标

### 2.1 目标

| # | 目标 |
|---|---|
| G1 | 把当前 profile 的插件集合 + 插件配置导出成一个可提交到 git 的**纯文本整合包** |
| G2 | 在另一台机器（或另一个 profile）上，用一条命令把整合包**还原**成等价的运行环境 |
| G3 | 插件配置在导出时**自动脱敏**，保证整合包可以公开提交 |
| G4 | 非 npm 来源的插件（本地目录、git 源）也能随包分发 |
| G5 | 插件之外的准备工作（本地服务、MCP Server、字体、二进制）用**分平台的安装脚本**承载 |
| G6 | 所有能力都暴露为 **Tool**，LLM 能自己完成打包与安装 |
| G7 | 安装前能**预演**：算出会不会与已装插件冲突，冲突时给出三条出路 |

### 2.2 非目标（v1 明确不做）

| # | 非目标 | 原因 |
|---|---|---|
| N1 | 打包 `~/.dsh` 的会话、历史、缓存 | 数据体量大、含隐私、跨机无意义 |
| N2 | 打包 DSH 本体 | 整合包只描述"环境"，不含 runtime |
| N3 | 自动执行 post-install 脚本 | 有副作用，必须用户点头（见 `v1-04`） |
| N4 | 内嵌可视化配置编辑器 | v1 用"写文件 + 回路径"，v2 再做（决策 D8） |
| N5 | 插件版本的二进制 diff / 增量更新 | 整包重装已经足够快 |
| N6 | 自动 push 到 git | 远程副作用必须用户明确许可 |

## 3. 术语

| 术语 | 含义 |
|---|---|
| **整合包 / modpack** | 一个 git 仓库，根目录含 `metadata.json` + `plugins.txt`，可选 `cordis-patch/`、`post-install/`、`vendor/` |
| **bundle** | DSH 的插件包单位，`package.json` 里声明 `dsh.bundle`。整合包管理的对象 |
| **profile** | DSH 的运行时档案，`~/.dsh/profiles/<name>/`。默认 `web` |
| **entry / 插件条目** | `cordis.patch.yml` 里 `insert:` 下的一个 `{id, name, config}` 对象 |
| **packer** | 打包器：profile → 整合包 |
| **installer** | 安装器：整合包 → profile |
| **vendor** | 整合包里为非 npm 插件打包的 `.tar.gz` 制品 |

## 4. 总体架构

```
                    ┌─────────────────────────────────────────┐
                    │            ~/.dsh/profiles/web          │
                    │  package.json      (bundle 清单+版本)    │
                    │  cordis.patch.yml  (用户覆盖配置)        │
                    │  node_modules/<bundle>/cordis.patch.yml │
                    └───────────────┬─────────────────────────┘
                                    │
                      ┌─────────────┴─────────────┐
                      │        dsh-modpack        │
                      │  ┌─────────┐ ┌─────────┐  │
                      │  │ packer  │ │installer│  │
                      │  └────┬────┘ └────┬────┘  │
                      └───────┼───────────┼───────┘
                              │ 读本机     │ 写本机(需确认)
                              ▼           ▼
        ┌──────────────────────────────────────────────────┐
        │                  整合包 git 仓库                  │
        │  metadata.json          整合包身份与兼容性         │
        │  plugins.txt            插件清单 (SemVer+精确版本) │
        │  cordis-patch/<pkg>.yml 每个 bundle 的配置条目     │
        │  post-install/install-<platform>.<ext>             │
        │  vendor/<pkg>-<ver>.tar.gz  非 npm 插件制品        │
        └──────────────────────────────────────────────────┘
```

四个关注点，对应四份详细文档：

- **repo-structure** → `v1-01-repo-structure.md`
- **插件清单** → `v1-02-plugins-txt.md`
- **配置层** → `v1-03-cordis-patch.md`
- **post-install** → `v1-04-post-install.md`
- **元数据** → `v1-05-metadata-json.md`
- **packer** → `v1-06-packer.md`
- **installer** → `v1-07-installer.md`
- **Tools/Skill** → `v1-08-tools-skill.md`
- **实施计划** → `v1-09-plan.md`

## 5. 决策一览

以下决策由实现者（本 agent）在用户授权的"简单问题自行决策"范围内作出，逐条记录理由。**任何一条都可以被用户推翻，推翻后必须同步改文档。**

| ID | 决策 | 理由 | 详见 |
|---|---|---|---|
| **D1** | 插件**零运行时依赖**：不 `import '@deepseek-ai/*'`，semver / YAML / tar 全部自带最小实现 | 用户现有插件（dsh-global-todo-connector）已证明这条路可跨 0.2.x 存活；减少 profile 里的依赖树；`@deepseek-ai/*` 在精简 profile 里可能不存在 | `v1-09` |
| **D2** | 整合包 = git 仓库，**根目录**必须有 `metadata.json` 与 `plugins.txt` | 一眼能认出这是整合包；无需 `.dsh-modpack/` 这种隐藏目录 | `v1-01` |
| **D3** | `plugins.txt` 每行 `<spec> ␣#␣<精确版本>`，`<spec>` 用 SemVer range | 用户明确要求 requirements.txt 风格 + SemVer + 精确版本注释 | `v1-02` |
| **D4** | 注释分隔符取**行内最后一个「前面是空白」的 `#`** | 天真的 `split('#')[0]` 会被 git 源的 `#<commit>` 打断（本机 4 个插件踩中）。详见 `v1-02 §2` | `v1-02` |
| **D5** | 非 npm 插件默认打 `vendor/<pkg>-<ver>.tar.gz`；git 源**默认保留 URL**（不去打包），可用 `--vendor-git` 改变 | git 源公开可获取且 commit 定死了内容，重打 tarball 反而丢失可审计性；本地 `link:` 目录在别处根本不存在，必须打包 | `v1-06` |
| **D6** | `cordis-patch/` 按 **bundle 包名**分文件，内容是该 bundle 在最终生效配置里的**完整 entry**（含 `id`/`name`/`config`/`disabled`） | 与 DSH 的"按 id 整体替换、不深合并"语义严格对齐，安装时只需 concat | `v1-03` |
| **D7** | **只导出被用户显式覆盖过的 entry**；未被覆盖的 bundle 不产生文件 | profile patch 里没有 = 用的就是 bundle 默认值；导出反而会把默认值固化，日后插件升级带不动新默认 | `v1-03` |
| **D8** | 脱敏命中即**置为空字符串 `""`**，并在文件头注释列出被脱敏的**键路径** | 空串是所有插件的合法输入（表示"未配置"）；`<redacted>` 可能被某些插件当成真值 | `v1-03` |
| **D9** | post-install 脚本**永不被自动执行**；installer 只返回内容与路径，执行需要显式 `runPostInstall: true` + 二次确认 | 脚本是任意代码，属于"有副作用的操作" | `v1-04` |
| **D10** | v1 **不做内嵌编辑器 UI**；inline 模式把文件写出来并返回绝对路径 | client 插件成本高，且用户有"三处座位"硬规范，v1 先把核心链路做对 | `v1-06` |
| **D11** | 本机写入只发生在 `modpack_install` 的 apply 阶段，且**先快照后写入**，失败自动回滚 | 用户要求 tool 对本机只读；安装是唯一例外，必须有回滚 | `v1-07` |
| **D12** | 冲突处理给**三选项**，默认不自动选 | 用户 m00001 §3.2 明确要求 | `v1-07` |
| **D13** | packer 的 Session 模式在 `$DSH_HOME/workspaces/dsh-modpack-packer` 建工作区，不存在则创建、存在则先询问 | 用户 m00001 §3.1 明确要求 | `v1-06` |
| **D14** | 平台词汇用 `windows`/`linux`/`darwin` + `x64`/`arm64`/`arm`/`ia32`，**不用** Node 的 `win32` | 与用户给的示例 `install-windows-x64.ps1` 一致；`win32` 对用户不直观 | `v1-04` |
| **D15** | 整合包的 profile 隔离用**新建 profile 目录**实现，profile 名 = 整合包名 kebab-case | 与 MC"版本隔离"同构；profile 是 DSH 原生的一等概念 | `v1-07` |

## 6. 一次典型生命周期

```
作者机器                                  使用者机器
────────                                  ──────────
~/.dsh/profiles/web
   │  modpack_pack
   ▼
my-modpack/  ──── git push ────▶  git clone
   metadata.json                       │
   plugins.txt                         │  modpack_inspect
   cordis-patch/*.yml                  │  modpack_plan_install   ← 只看不写
   vendor/*.tar.gz                     │  (有冲突 → 三选项)
                                       ▼
                                  modpack_install
                                       │  快照 → 装包 → 合并配置 → 启用
                                       ▼
                                  ~/.dsh/profiles/web  或  ~/.dsh/profiles/my-modpack
```

## 7. 与 DSH 的集成点

| 能力 | 用到的 DSH 契约 |
|---|---|
| 注册工具 | `ctx.tools.register(defineTool(...))`（也接受原始 JSON Schema） |
| 读插件清单 | `ctx.profileContext.dir` + `package.json` 文件读取 |
| 装插件 | `ctx.pluginManager.installBundle(spec, opts)` / `inspect` / `listVersions` |
| 读/写 profile patch | 文件系统（`cordis.patch.yml`） |
| 新建会话 | `ctx.workspaceRegistry.create(path)` + `ctx.sessionController.create({cwd})` |
| 问用户 | `ctx.userQuestions.ask({questions, agent, signal})` |
| 教模型用法 | `ctx.skills.register({name, description, content, invocation})` |
| 暴露 web 结果页 | `ctx.webServer.register({kind:'prefix', path, handler})` |

以上契约在 DSH `0.2.3-alpha.2` 上已逐一核对（见 `v1-08 §4`）。
