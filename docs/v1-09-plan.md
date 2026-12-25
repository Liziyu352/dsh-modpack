# v1-09 · 实施计划与目录布局

> 本文是把 v1-00 ~ v1-08 落成代码的路线图。

## 1. 包信息

```json
{
  "name": "dsh-modpack",
  "version": "0.1.0",
  "type": "module",
  "description": "Modpacks for DeepSeek Harness: export a configured plugin environment to a git repo, replay it elsewhere.",
  "license": "MIT",
  "author": "Liziyu352",
  "repository": { "type": "git", "url": "git+https://github.com/Liziyu352/dsh-modpack.git" },
  "engines": {
    "node": ">=22.19.0",
    "dsh": ">=0.2.3-0 <0.3.0"
  },
  "files": [
    "lib/", "skills/", "locale/", "icon.svg", "cordis.patch.yml",
    "README.md", "CHANGELOG.md", "LICENSE"
  ],
  "exports": {
    ".": "./lib/index.js",
    "./locale/*.json": "./locale/*.json",
    "./icon": "./icon.svg",
    "./package.json": "./package.json"
  },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" }
  },
  "scripts": {
    "test": "node test/run.mjs"
  }
}
```

**注意**：
- **没有 `dependencies`**，**没有 `devDependencies`**（决策 D1）。测试用 Node 内置 `node:test`。
- `exports` 里没有 `"./client"` —— v1 无 client 插件（决策 D10）。

## 2. 目录布局

```
dsh-modpack/
├── package.json
├── cordis.patch.yml           ← bundle 声明（insert 一个 entry）
├── icon.svg
├── README.md
├── CHANGELOG.md
├── LICENSE
├── docs/                      ← 本设计文档
│   ├── v1-00-overview.md
│   ├── v1-01-repo-structure.md
│   ├── v1-02-plugins-txt.md
│   ├── v1-03-cordis-patch.md
│   ├── v1-04-post-install.md
│   ├── v1-05-metadata-json.md
│   ├── v1-06-packer.md
│   ├── v1-07-installer.md
│   ├── v1-08-tools-skill.md
│   └── v1-09-plan.md
├── lib/
│   ├── index.js               ← apply() 入口
│   ├── defaults.js            ← DEFAULTS + 排除表 + 敏感键规则
│   ├── errors.js              ← ModpackError 与错误码
│   ├── semver.js              ← 最小 SemVer：parse / satisfies / rangeOf
│   ├── yaml.js                ← 最小 YAML：parse / serialize / locateEntry
│   ├── tar.js                 ← 最小 tar.gz writer
│   ├── fsx.js                 ← 文件读写封装（含 dry-run 支持）
│   ├── profile.js             ← 读 profile（只读）
│   ├── profile-writer.js      ← 写 profile（唯一会写本机的模块）
│   ├── registry.js            ← 调 pluginManager.*，包成统一形态
│   ├── redact.js              ← 脱敏
│   ├── plugins-txt.js         ← 解析/序列化 plugins.txt
│   ├── metadata.js            ← 解析/序列化 metadata.json + 校验
│   ├── packer.js              ← packer 主流程
│   ├── installer.js           ← installer 主流程
│   ├── config-merge.js        ← cordis.patch.yml 文本级合并
│   ├── post-install.js        ← 脚本查找/执行
│   ├── routes.js              ← web 路由
│   ├── tools.js               ← 所有 tool 定义
│   └── skill.js               ← skill 注册
├── skills/
│   └── dsh-modpack.md
├── locale/
│   ├── en.json
│   └── zh.json
└── test/
    ├── run.mjs
    ├── semver.test.mjs
    ├── yaml.test.mjs
    ├── plugins-txt.test.mjs
    ├── redact.test.mjs
    ├── config-merge.test.mjs
    ├── packer.test.mjs
    └── installer.test.mjs
```

## 3. 分层规则（硬性）

| 层 | 允许 import | 说明 |
|---|---|---|
| `semver.js` / `yaml.js` / `tar.js` / `fsx.js` | 只有 node 内置 | 纯工具，零依赖 |
| `plugins-txt.js` / `metadata.js` / `redact.js` | 上面四个 + `errors.js` | 纯逻辑，**不碰 IO** |
| `profile.js` | `fsx.js` + node 内置 | **只读** |
| `profile-writer.js` | `fsx.js` + `config-merge.js` + node 内置 | **唯一可写 profile** |
| `packer.js` | 上面全部 + `registry.js` | |
| `installer.js` | 上面全部 + `profile-writer.js` | |
| `tools.js` | 所有 + `packer.js` + `installer.js` | 薄，只做参数校验与转调 |
| `index.js` | `tools.js` / `skill.js` / `routes.js` | 只做注册 |

**约束**：`profile-writer.js` **只能被 `installer.js` import**。这条要在 CI 里检查（一个 grep 就够）。

## 4. 关键子模块的最小实现

### 4.1 `semver.js`（约 200 行）

需要实现：

| 函数 | 说明 |
|---|---|
| `parse(v)` | → `{major, minor, patch, prerelease[], build}` 或 `null` |
| `compare(a, b)` | 大小比较（含 prerelease 规则） |
| `satisfies(v, range, opts)` | range 匹配；`opts.includePrerelease` |
| `rangeFromVersions(versions, { dshVersion })` | 见 `v1-02 §3.1` 的生成规则 |

支持的 range 语法（够用）：

```
x.y.z           精确
^x.y.z          caret
~x.y.z          tilde
>=x.y.z <x.y.z  比较器链（空格分隔）
x || y          或
*               任意
```

**不支持**：`1.2.x`、`1.x`、hyphen range（`1.0.0 - 2.0.0`）。遇到时退回精确匹配并 `warn`。

### 4.2 `yaml.js`（约 350 行）

**parse**：只支持 cordis.patch.yml 用到的子集

```
document   := lines
line       := empty | comment | sequence | mapping
sequence   := '- ' (scalar | mapping-inline | nested)
mapping    := key ':' (scalar | nested-block | inline-flow)
scalar     := '...' | "..." | bare
flow       := [] | {} | [a, b] | {a: b}
```

**必须支持**：block sequence of mappings、嵌套 mapping、单引号字符串（含 `''` 转义）、空串、布尔、数字、null、`[]`、`{}`。

**不支持**：锚点 `&` / 别名 `*`、标签 `!`、多文档 `---`、复杂 flow 嵌套。遇到时 `throw ModpackError('unsupported-yaml', { line })`。

`locateEntry` 额外提供（见 `v1-07 §7.1`）。

**serialize**：按 `v1-03 §4.1` 的引号规则。

### 4.3 `tar.js`（约 180 行）

`createTarGz(srcDir, outPath, { prefix, exclude })`：

- 递归遍历（不跟符号链接，遇到 `symlink` 记 `warn`）
- 每文件写 512 字节 ustar 头 + 内容 + padding
- 100 字符以上路径 → `throw('path-too-long')`
- 最后两个 512 字节全零块
- 整体过 `zlib.gzipSync`

### 4.4 `registry.js`

把 `ctx.pluginManager` 的能力包成**稳定的内部接口**，隔离 DSH 契约变动：

```js
export async function inspectPlugin(spec)      // → pluginManager.inspect
export async function listVersions(name)       // → pluginManager.listVersions
export async function installBundle(spec, o)   // → pluginManager.installBundle
export async function registries()             // → pluginManager.registries
```

**为什么隔离**：`pluginManager` 在 0.2.x 里改过方法签名；集中一处便于适配。

## 5. 实施顺序

按依赖倒序排，每一步都能独立验证：

| # | 步骤 | 产出 | 验证方式 |
|---|---|---|---|
| 1 | 脚手架 | `package.json`、`cordis.patch.yml`、`lib/index.js`（空 apply） | 装进 profile，`dsh` 能启动不报错 |
| 2 | `semver.js` + 测试 | 纯函数 | `node test/run.mjs` |
| 3 | `yaml.js` + 测试 | 纯函数，用本机真实 `cordis.patch.yml` 做 round-trip | 解析→序列化→再解析，deepEqual |
| 4 | `plugins-txt.js` + 测试 | 纯函数，含 git `#commit` 用例 | 用本机真实 deps 做样例 |
| 5 | `redact.js` + 测试 | 纯函数 | 用本机 patch 里真实的 `password` / `hub.token` |
| 6 | `profile.js`（只读） | 读 package.json / patch | 对真实 profile 跑 |
| 7 | `registry.js` | 包装 pluginManager | 对真实 profile 跑 `listVersions('dsh-mnemon')` |
| 8 | `packer.js` + inline 模式 | 端到端打包 | 打到临时目录，人工检查产物 |
| 9 | `finalize` 自查 | 校验器 | 对第 8 步产物跑 |
| 10 | `tar.js` | 非 npm 打包 | 打 `dsh-global-todo-connector`，`tar -tzf` 检查 |
| 11 | `metadata.js` | 解析/生成 | |
| 12 | `installer.js` 的 `inspect` + `plan`（只读） | 只读链路 | 对第 8 步产物跑，不写盘 |
| 13 | `config-merge.js` + `profile-writer.js` | 写盘链路 | **在临时 profile** 上测 |
| 14 | `installer.js` 的 apply | 端到端安装 | 临时 profile |
| 15 | 冲突三选项 + 隔离 profile | | 故意造版本冲突 |
| 16 | `post-install.js` | 查找 + 执行 | 假脚本 dry-run |
| 17 | `tools.js` 全部注册 | LLM 可用 | 在 DSH 里实际调用 |
| 18 | `skill.js` + `skills/*.md` | 模型知道怎么用 | 问模型"能打包吗" |
| 19 | `routes.js` | 结果页 | 浏览器打开 |
| 20 | README / CHANGELOG / locale | 发布材料 | |

> 落地差异：这张表是设计期的模块切分，实现时合并了两处 —— `metadata.js`
> 并进 `packer.js`（metadata 只被打包侧读写），`post-install.js` 并进
> `installer.js`（查找）与 `packer.js` 的 `matchPostInstall()`（阶梯匹配）。
> `lib/` 里没有这两个文件；按名称找实现请搜函数而不是文件。

**关键安全点**：第 13–15 步**必须在临时 profile（`~/.dsh/profiles/modpack-test/`）上做**，绝不碰 `web`。

## 6. 测试策略

### 6.1 单元测试（`node:test`）

纯函数全覆盖：semver / yaml / plugins-txt / redact / config-merge。

### 6.2 集成测试（不写真实 profile）

```
test/fixtures/
├── profile-min/          package.json + patch（3 个插件）
├── profile-full/         模拟本机的 28 个依赖
├── modpack-min/          最小合法整合包
├── modpack-broken/       各类校验失败
└── tmp/                  运行时生成
```

集成测试在 `test/fixtures/tmp/` 里造 profile 与整合包，**不碰 `$DSH_HOME`**。

### 6.3 真实环境测试（手动）

合并前人工跑一次：

1. 在 `web` profile 上 `modpack_pack` 到 `/tmp/test-pack`。
2. `modpack_inspect` + `modpack_plan_install`（**只读**）。
3. 新建 `modpack-test` profile，`modpack_install` 进去。
4. `dsh modpack-test` 能启动。

## 7. 发布前检查清单

- [ ] `engines.dsh` 写的是 `>=0.2.3-0 <0.3.0`
- [ ] 没有 `dependencies` / `devDependencies`
- [ ] `files` 列全（`lib/`、`skills/`、`locale/`、`icon.svg`、`cordis.patch.yml`）
- [ ] `exports` 含 `./locale/*.json` 与 `./icon`
- [ ] `locale/en.json` + `locale/zh.json` 里 `meta.title` / `meta.description` / `meta.detail` 齐全
- [ ] `cordis.patch.yml` 里 insert 的 entry **有 id**
- [ ] `README.md` 有安装说明
- [ ] `CHANGELOG.md` 有 `0.1.0` 条目
- [ ] 没有 `console.log` 遗留在 lib 里（用 `ctx.logger`）
- [ ] 没有明文密钥（grep `sk-`、`ghp_`、`AKIA`）

## 8. 已知风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| DSH 0.2.x 的 `pluginManager` 签名变动 | 安装全挂 | `registry.js` 隔离层 + 每次升级先跑集成测试 |
| 自写 YAML 解析器踩到本机 patch 的某个写法 | 打包/安装失败 | 用本机真实 27KB patch 做 round-trip 测试（第 3 步） |
| 自写 tar writer 的 ustar 边界 | 某些包打不出来 | v1 显式拒绝 >100 字符路径，不静默出错 |
| 文本级 patch 合并破坏用户注释 | 数据损失 | 只动定位到的行区间；快照保底 |
| 版本隔离建 profile 时 `initProfile` 行为不一致 | 新 profile 起不来 | 逐字段对齐源码；集成测试里实际启动一次 |
| npm registry 不可达 | range 退化 | 退化为 `^exact` + warn，不 abort |

## 9. 与用户既有规范的对照

| 规范（来自 USER.md / 既有插件） | 本文档如何落实 |
|---|---|
| 插件配置界面只允许在三处座位 | v1 **不做配置界面**（决策 D10），天然合规 |
| 零外部依赖（现有插件做法） | 决策 D1，全自写 |
| 涉及远程/副作用必须先说明等许可 | `modpack_install` 前必须 plan；post-install 双重确认；不自动 git push |
| 密码/凭据不明文 | 脱敏（`v1-03 §5`）+ `redact:'none'` 时明确警告 |
| hack 必须标注 | §10 下方列出所有偏离"教科书做法"的地方 |
| 修 bug 要有单一权威依据 | 所有 DSH 契约都在文档里标了源码位置 |

## 10. 已标注的 hack

按用户要求（"任何 hack 必须在某处标明"），这里集中列出 v1 设计里**非常规**的做法：

| # | hack | 为什么 | 在哪标注 |
|---|---|---|---|
| H1 | 自写 YAML 解析器只支持子集 | 零依赖 + 只需读 cordis.patch.yml | `lib/yaml.js` 文件头 + 本文 §4.2 |
| H2 | 自写 tar writer 拒绝 >100 字符路径 | 避免实现 PAX 扩展 | `lib/tar.js` 文件头 + 本文 §8 |
| H3 | `plugins.txt` 的 `#` 分隔符要"右侧找" | git spec 自带 `#commit` | `v1-02 §2.1` + `lib/plugins-txt.js` 注释 |
| H4 | 脱敏用空串而非占位符 | 空串是合法"未配置"值 | `v1-03 §5.3` |
| H5 | 配置合并是文本级而非 parse-dump | 保留用户注释 | `v1-03 §6.1` |
| H6 | 用 `ctx.skills.register()` 而非包内 `skills/` 目录 | 不依赖用户配置搜索路径（**与用户既有插件做法不同**） | `v1-08 §4.1`，决策 D16 |
| H7 | 跨平台平台词汇自定义（`windows` 而非 `win32`） | 用户的示例这么写，且更直观 | `v1-04 §3.1`，决策 D14 |
| H8 | 装插件时 `saveExact: false`（与"exact 是默认版本"的直觉相反） | 让 range 进 package.json 更合理 | `v1-07 §6.1` |
| H9 | `vendor/` 文件名去掉开头的 `@`（与 `cordis-patch/` 不一致） | pnpm 从文件名推导依赖别名，`@` 开头的别名被 `ERR_PNPM_INVALID_DEPENDENCY_NAME` 拒绝（实测） | `v1-01 §5.3` |
| H10 | 用 `git HEAD == 远程 gitHead` + 工作树干净，**代理**"本地副本与已发布版本内容等价" | 逐文件哈希比对要先下载并解包 npm tarball，v1 不值；代价是"作者本地 dirty 但内容恰好与远程一致"时会被判成 vendor——多打一次包，**没有正确性损失**，因为默认方向本来就是 vendor | `v1-10 §4.4` |
| H11 | vendor tarball 的每个成员 mtime 钉成常量 `499162500` | 不钉就会用 `Date.now()`，同一份源码两次打包字节不同（实测 43 个成员 mtime 全变），git 里变成无法审阅的二进制 diff，也无法用 sha256 自证产物身份。npm 自己也把 mtime 钉死 | `v1-10 §3.6` |
| H12 | vendor 时用**文件名黑名单** + **内容正则**两道检查，且都只报不改 | 黑名单漏得掉改名后的凭据（`config.json` 里带 token），内容正则会误报（一条测试用的假 key 也会被点名）。两者都只 warn：改源码可能弄坏插件，而"悄悄改动过的文件"比"被点名的文件"更难信任 | `v1-10 §5.3` |
| H13 | 往 `$DSH_HOME/catalogs/` 写自己的 v2 工具目录，并只在 `ops-ptc.toolIndexFile` 未配置时经 `settings.update('dsh-ops', …)` 认领它 | `ops-ptc` 预设的 surface lock 藏起第三方工具，v2 目录条目是重新可达的唯一途径（dsh-ops `docs/动态工具目录.md`）。代价是动了另一个插件的配置命名空间；不抢占已有配置，关闭开关在设置页 | `v1-08 §8` |
