# v1-04 · post-install 脚本

> 对应 `v1-00` 决策 D9、D14。本文定义**插件之外**的准备工作怎么随整合包分发。

## 1. 为什么需要它

整合包装的是 **DSH 插件**。但一套环境往往还需要：

- 一个本地服务（`ollama serve`、某个 MCP server 的二进制）
- 一个系统依赖（`libfprint`、`ffmpeg`、字体）
- 一个 MCP Server 的注册（写 `~/.dsh/mcp-registry/` 下的配置）
- 一份模型权重下载

这些**都不是插件**，`plugins.txt` 表达不了。

## 2. 形态

`post-install/` 目录下，按平台命名：

```
post-install/
├── install-linux-x64.sh
├── install-darwin-arm64.sh
└── install-windows.ps1          ← 不带架构 = 所有 windows
```

**约定**：
- 文件名 = `install-<platform>.<ext>`，`platform` 见 `v1-01 §5.2`。
- 内容**完全自由**：就是一段普通的 shell / PowerShell 脚本。
- **必须**在文件头注释里写清楚"这个脚本做什么、需要什么权限、能不能重复跑"。这是给人看的，也是给审查整合包的人看的。

## 3. 平台匹配优先级

installer 拿到当前 `<os>-<arch>`（如 `linux-x64`），按以下顺序找**第一个**存在的文件：

| 优先级 | 形态 | 例（当前 linux-x64） |
|---|---|---|
| 1 | `install-<os>-<arch>.<ext>` | `install-linux-x64.sh` |
| 2 | `install-<os>.<ext>` | `install-linux.sh` |
| 3 | `install-<arch>.<ext>` | `install-x64.sh` |
| 4 | `install-all.<ext>` | `install-all.sh` |
| 5 | 无 | 跳过，不报错 |

**只取第一个**，不叠加。理由：叠加会让"执行了哪些"变得难以预测，调试噩梦。

若优先级 1 和 2 同时存在，installer **warn**（"两个都匹配，只用了 1"），让人知道有这个歧义。

### 3.1 `os` 与 `arch` 的取值（决策 D14）

| 维 | 取值 |
|---|---|
| os | `windows` / `linux` / `darwin` |
| arch | `x64` / `arm64` / `arm` / `ia32` |

从 `process.platform` 映射：`win32→windows`，其余原样。从 `process.arch` 直接取。

**不用 Node 的 `win32`**：用户在 m00001 里给的示例就是 `install-windows-x64.ps1`，`windows` 对人更直观。

## 4. 谁写这个脚本

三条路径，按优先级：

| 来源 | 触发 |
|---|---|
| **LLM 生成** | packer 的 session 模式下，LLM 根据插件清单推测"还需要什么"，写脚本 |
| **用户直接改** | 打包完，用户在编辑器/git 里改文本 |
| **手写** | 用户自己新建文件 |

**installer 永远只做两件事**：找到它、把内容与路径回给用户。**不执行**（决策 D9）。

## 5. 执行（显式、可审计）

Tool `modpack_run_post_install` 存在，但必须同时满足：

1. 调用参数里 `confirm: true`；
2. 通过 `ctx.userQuestions.ask()` 拿到用户的 `approve`（不是默认选项）。

执行方式：

| 平台 | 命令 |
|---|---|
| linux / darwin | `bash <path>`（用 `bash` 而非 `sh`，脚本可能用了 bash 特性） |
| windows | `powershell -ExecutionPolicy Bypass -File <path>` |

参数（都从 `metadata.json` 的 `variables` 传进去）：

- 环境变量：`DSHMODPACK_NAME` / `DSHMODPACK_VERSION` / `DSHMODPACK_ROOT`（整合包根目录绝对路径）
- CLI 参数：`--modpack-root <root>` —— 与环境变量冗余传一份；bash 之外的语言读 argv 比读环境变量顺手。
- 工作目录 = 脚本所在目录（整合包根下无所谓层级，因为根目录同时从两处给出）。
- CLI 参数：`--modpack-root <path> --dry-run`（若脚本支持）

### 5.1 超时与取消

- 默认 10 分钟超时，`modpack_run_post_install` 可配。
- `exec.signal` 传给 `spawn`，用户取消即终止（子进程收到 SIGTERM，安装器用 Node 自己的 spawn，不经过 ctx.subprocess）。
- 输出**流式收集**，结束后返回完整 stdout/stderr（截断到 32KB）+ 退出码。

### 5.2 失败不阻断

post-install 失败**不会**让 `modpack_install` 回滚已装的插件。理由：插件已经装好、配置已经合并，把这一切撤销代价太大，而 post-install 往往是"可选增强"。

**做法**：返回结果里把 post-install 标记为 `deferred` / `failed`，并附上"你可以稍后手动跑：`bash <path>`"。

## 6. 脚本模板（packer 生成时用）

### 6.1 bash

```bash
#!/usr/bin/env bash
# dsh-modpack post-install
# modpack: <name> <version>
# platform: <platform>
# purpose: <一句话>
# requires: <需要的工具/权限>
# idempotent: yes | no
set -euo pipefail

MODPACK_ROOT="${DSHMODPACK_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"

echo "==> dsh-modpack: ${DSHMODPACK_NAME:-<name>} ${DSHMODPACK_VERSION:-}"
# TODO: 在这里写实际步骤
#
# 例：
#   command -v ollama >/dev/null || curl -fsSL https://ollama.com/install.sh | sh
#   ollama pull qwen2.5-coder:7b
```

### 6.2 PowerShell

```powershell
# dsh-modpack post-install
# modpack: <name> <version>
# platform: <platform>
# purpose: <一句话>
# requires: <需要的工具/权限>
# idempotent: yes | no
$ErrorActionPreference = 'Stop'

$ModpackRoot = if ($env:DSHMODPACK_ROOT) { $env:DSHMODPACK_ROOT } else { Split-Path -Parent $PSScriptRoot }

Write-Host "==> dsh-modpack: $env:DSHMODPACK_NAME $env:DSHMODPACK_VERSION"
# TODO: 在这里写实际步骤
```

## 7. README 里的说明（packer 自动生成）

`README.md` 里插入一段：

```markdown
## 安装后步骤

本整合包带有需要**手动执行**的安装后脚本。它们会改动你的系统，请先阅读再运行：

- `post-install/install-linux-x64.sh` — 安装 ollama 并拉取 qwen2.5-coder:7b

```bash
bash post-install/install-linux-x64.sh
```
```

**关键是让人先读**。这是用户自己的底线（"涉及副作用的操作必须先说明"），产物设计上必须贯彻。

## 8. 安全提示（写进 Skill）

LLM 生成 post-install 时必须遵守：

| 禁止 | 理由 |
|---|---|
| `sudo` 无提示地跑 | 用户可能不是 sudoer，或不想提权 |
| `curl ... \| sh` 不校验 | 供应链风险 |
| 覆盖用户已有配置 | 例如无条件 `>` 重定向到 `~/.bashrc` |
| 下载到系统目录 | 用 `$HOME` 或整合包目录 |
| 网络请求不设超时 | 卡住用户 |

**推荐**：
- 幂等（`command -v x || install`）
- 明确打印每一步在干什么
- 失败时打印"如何手动完成"
