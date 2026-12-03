# v1-01 · 整合包仓库结构

> 对应 `v1-00` 决策 D2。本文定义整合包仓库的**磁盘布局**与**各文件职责**。

## 1. 目录树

```text
my-modpack/                        ← 整合包仓库根目录
├── metadata.json                  必需 · 整合包身份与兼容性
├── plugins.txt                    必需 · 插件清单
├── cordis-patch/                  可选 · 每 bundle 一个配置文件
│   ├── _profile.yml               可选 · profile 级（无对应 bundle 的）覆盖
│   ├── dsh-global-todo-connector.yml
│   ├── dsh-better-sidebar.yml
│   └── ...
├── post-install/                  可选 · 分平台安装脚本
│   ├── install-linux-x64.sh
│   ├── install-darwin-arm64.sh
│   └── install-windows.ps1
├── vendor/                        可选 · 非 npm 插件的制品
│   └── dsh-global-todo-connector-0.9.0.tar.gz
├── README.md                      推荐 · 给人看的说明
├── LICENSE                        推荐
└── .gitignore                     推荐 · 见 §6
```

### 1.1 为什么是根目录而不是 `.dsh-modpack/`

- 用户 clone 下来第一眼就该看到"这是什么"：`metadata.json` + `plugins.txt` 在根目录，任何人打开都知道是 DSH 整合包。
- 根目录的 `README.md` / `LICENSE` / `.gitignore` 是 git 仓库的常规要求，嵌进子目录会别扭。
- 缺点：整合包仓库不能同时是别的仓库。接受——整合包本来就该是**独立仓库**。

### 1.2 `cordis-patch/` 为什么是目录而不是单个大 YAML

- **粒度对齐 bundle**：DSH 的 profile patch 是"按 entry id 整体替换"，一个 bundle 往往只有一个 entry。按 bundle 分文件后，diff 是"这个插件改了什么"，天然可 review。
- **降冲突概率**：两个人各自改了不同插件，git merge 不打架。单文件方案每行都在同一个文件里。
- **按需加载**：installer 可以只读需要的文件；LLM 想查某个插件配置时只读一个小文件，而不是 27KB 的大文件。

## 2. 各文件职责速查

| 文件 | 必需 | 谁写 | 谁读 | 详见 |
|---|---|---|---|---|
| `metadata.json` | 是 | packer / 人 | installer / 插件市场 | `v1-05` |
| `plugins.txt` | 是 | packer / 人 | installer | `v1-02` |
| `cordis-patch/*.yml` | 否 | packer / 人 | installer | `v1-03` |
| `post-install/install-*` | 否 | LLM / 人 | **人**（installer 只展示） | `v1-04` |
| `vendor/*.tar.gz` | 否 | packer | installer | `v1-06 §4` |
| `README.md` | 否 | 人 | 人 | — |

## 3. 最小可用整合包

一个只有两个 npm 插件、无自定义配置的整合包，`git ls-files` 只有两个文件：

```
metadata.json
plugins.txt
```

这是**合法的**。installer 在 `cordis-patch/` 缺失时不做任何配置合并，在 `post-install/` 缺失时静默跳过。

## 4. 文件编码与换行

| 项 | 规定 |
|---|---|
| 编码 | UTF-8，无 BOM |
| 换行 | `\n`（`post-install/*.ps1` 也写 `\n`，PowerShell 能读） |
| 缩进 | `metadata.json` 2 空格；`cordis-patch/*.yml` 2 空格 |
| 行尾空格 | 禁止（packer 会 trim） |
| 文件末尾 | 单个 `\n` |

## 5. 命名规范

### 5.1 `cordis-patch/` 文件名

文件名 = **npm 包名的安全化转写**：

| 包名 | 文件名 |
|---|---|
| `dsh-global-todo-connector` | `dsh-global-todo-connector.yml` |
| `@michengai/dsh-archive-manager` | `@michengai__dsh-archive-manager.yml` |
| `@liziyu352/dsh-desktop-web` | `@liziyu352__dsh-desktop-web.yml` |

规则：`/` → `__`；其余字符保持。**不转小写**（npm 包名大小写敏感，虽然罕见）。

保留名 `_profile.yml` 表示"该 entry 的 `name` 不在任何已装 bundle 里"（用户手写的 patch 条目）。

### 5.2 `post-install/` 文件名

`install-<platform>.<ext>`：

| platform 值 | ext |
|---|---|
| `linux-x64` / `linux-arm64` / `linux-arm` | `sh` |
| `darwin-x64` / `darwin-arm64` | `sh` |
| `windows-x64` / `windows-arm64` | `ps1` |

也接受**不带架构**的宽匹配：`install-linux.sh`、`install-windows.ps1`。installer 的匹配优先级见 `v1-04 §3`。

### 5.3 `vendor/` 文件名

`<pkg-scope>__<pkg-name>-<version>.tar.gz`，`/` → `__`，但**开头的 `@` 要去掉**：

```
vendor/dsh-global-todo-connector-0.9.0.tar.gz
vendor/liziyu352__dsh-desktop-web-1.4.2.tar.gz
```

**为什么和 `cordis-patch/` 不是同一条规则**（HACK H9）：pnpm 用 tarball 的**文件名**推导依赖别名，而别名不允许以 `@` 开头。实装时验证过：

```
pnpm add './vendor/@scope__thing-1.0.0.tar.gz'
→ ERR_PNPM_INVALID_DEPENDENCY_NAME
  Refusing to place a dependency under .../.pnpm/@scope__thing-1.0.0.tar.gz@file+vendor+@scope__thing-1.0.0.tar.gz/node_modules
  with the invalid alias "@scope__thing-1.0.0.tar.gz"

pnpm add './vendor/scope__thing-1.0.0.tar.gz'
→ + @scope/thing 1.0.0                       （同样内容，只是文件名不带 @）
```

对照实验确认**与 tarball 内容无关**：把同一个 scoped 包打成两种文件名，带 `@` 的失败、不带的成功；反过来把无 `@` 的包内容塞进 `@` 文件名里也一样失败。所以去掉 `@` 不是美观问题，而是**装得上与装不上的分界**。

`@` 只影响 vendor 目录里的**文件名**；`cordis-patch/` 的文件名不参与任何工具链解析，因此保留 `@` 便于人工对照包名。

## 6. 推荐 `.gitignore`

```gitignore
# 打包过程中的临时目录
.dsh-modpack-tmp/
# 安装快照（不应提交）
.dsh-modpack-snapshots/
# 操作系统垃圾
.DS_Store
Thumbs.db
```

**注意**：`vendor/*.tar.gz` **不要**忽略——它是整合包的一部分。但如果单个 tarball 超过 GitHub 100MB 硬限制，packer 应改成"写进 `plugins.txt` 的 git URL 而非 vendor"。

## 7. 校验规则（installer 启动时必查）

按顺序检查，任一条失败即 `abort` 并给出**具体到文件行**的错误：

| # | 检查 | 失败时 |
|---|---|---|
| V1 | `metadata.json` 存在且是合法 JSON | `missing-metadata` / `bad-metadata` |
| V2 | `metadata.json` 的 `schemaVersion` 是 1 | `unsupported-schema` |
| V3 | 必需字段齐全：`name, author, version, dsh.version` | `bad-metadata` + 缺哪个字段 |
| V4 | `plugins.txt` 存在 | `missing-plugins-txt` |
| V5 | `plugins.txt` 每行可解析（见 `v1-02 §4`） | `bad-plugin-line` + 行号 |
| V6 | `vendor/` 里被 `plugins.txt` 引用的 `.tar.gz` 都存在 | `missing-vendor` + 路径 |
| V7 | `cordis-patch/*.yml` 都能被 YAML 解析 | `bad-patch-yaml` + 文件名 |
| V8 | `metadata.json` 的 `platforms` 包含当前 `<os>-<arch>` | `unsupported-platform`（可 `--force` 越过） |

V1–V7 是硬错误；V8 是**软错误**（默认 abort，但用户可显式强制）。

## 8. 版本演进

`schemaVersion` 唯一定义在 `metadata.json`。v1 只认 `1`。

未来若改布局（例如 `cordis-patch/` 改成 `patches/<id>.yml`），必须 bump 到 `2`，并在 installer 里保留 v1 的读取器至少一个大版本。
