# v1-02 · `plugins.txt` 语法

> 对应 `v1-00` 决策 D3、D4、D5。本文是**唯一**权威的 `plugins.txt` 语法定义。

## 1. 角色

`plugins.txt` 是整合包的**插件清单**，等价于 Python 的 `requirements.txt`。它回答两个问题：

1. 这个整合包**依赖哪些插件**？
2. 每个插件**装在哪个版本默认最合适**？

它**不**回答"怎么配"——那是 `cordis-patch/` 的事。

## 2. 行格式

```
<spec>  # <exactVersion>
```

拆成三段：

| 段 | 内容 | 例 |
|---|---|---|
| `<spec>` | pnpm 能接受的包 spec，通常是 `name` 或 `name@range` | `dsh-mnemon@^0.5.0` |
| 分隔符 | **一个 `#`，其左侧至少一个空白** | `  # ` |
| `<exactVersion>` | 打包时本机实际装的**精确版本** | `0.5.56` |

### 2.1 为什么分隔符不能简单写 `split('#')[0]`

用户原始描述是「直接拿 `#` 做分隔符执行 `split()`，然后对第一段做 `trim()`」。**这在 v1 里行不通**，因为本机就有 4 个插件的 spec 里自带 `#`：

```
dsh-context-fold      = git+https://github.com/yyfdfsyyf-source/dsh-context-fold.git#7afcba205a51ff89927d4f92765b07d115ce92f9
dsh-our-free-model    = git+https://github.com/Ebony-Vinyl/dsh-our-free-model.git#bc1dde596471919bc44e08955982412daa7ec28f
```

`split('#')[0]` 会把 git 的 commit 锚点砍掉，得到一个**永远装不上正确版本**的 spec。

**v1 规则**：从右往左找**第一个「自身是 `#` 且左侧字符是空白」的位置**，在此处切分。等价正则：

```js
// 贪婪匹配：让 spec 尽可能长，注释尽可能短
const m = /^(.+?)\s+#\s*(.*)$/.exec(line)
```

若 `#` 左侧紧邻非空白（如 `.git#abc123`），它不是分隔符。

### 2.2 整行注释与空行

| 形态 | 处理 |
|---|---|
| 空行 | 跳过 |
| `#` 开头（**列 0**，前面无空白） | 整行注释，跳过 |
| `  # 注释`（缩进的 `#`） | **也是整行注释**，跳过 —— 左侧无 spec |
| `pkg  # `（注释为空） | `exactVersion` 记为空，合法（表示"没有建议版本"） |
| 行尾 `\r` | 剥掉（CRLF 容忍） |

## 3. `<spec>` 的合法形态

`<spec>` 直接喂给 `pnpm add`，所以它必须能被 `@deepseek-ai/dsh-plugin-manager` 的 `parseInstallSpec` 接受。四种：

### 3.1 registry 包

```
dsh-mnemon@^0.5.0
dsh-mnemon                 # 无 range = latest
@michengai/dsh-archive-manager@1.5.0
```

**SemVer range 规则**（用户要求：「匹配插件声明了适配此 DeepSeek Harness 版本的所有版本」）：

packer 从 npm registry 拿到 `versions` 列表与每个版本的 `engines.dsh`，筛出**声明兼容当前 DSH 版本**的那些，再取它们的并集区间：

| 场景 | 生成的 range |
|---|---|
| 所有兼容版本是 `0.5.0 0.5.1 ... 0.5.56` 连续 | `^0.5.0`（取最小兼容版本，caret） |
| 兼容版本只有 `1.2.3` 一个 | `1.2.3`（精确） |
| 兼容版本的 major 跨了（`0.9.1`、`1.0.0`） | `>=0.9.1 <2.0.0` |
| 一个版本都没声明 `engines.dsh`（= 不限制） | 全部视为兼容 → `^<minVersion>` |
| 版本带 prerelease（`0.5.0-beta.1`） | 只在**没有稳定版兼容**时才纳入，且用 `>=x.y.z-a <x.y.(z+1)` 精确卡住 |

**降级规则**：若拿不到 registry（离线、私有源），回退为 `^<exactVersion>`。

### 3.2 本地目录（vendor）

```
./vendor/dsh-global-todo-connector-0.9.0.tar.gz
./vendor/@liziyu352__dsh-desktop-web-1.4.2.tar.gz
```

- 必须以 `./vendor/` 开头（相对整合包根）。
- packer 用 `tar -czf` 把**整个包目录**打进去（含 `node_modules` 之外的源码、`lib/`、`package.json`）；不打 `node_modules`（由 pnpm 装）。
- installer 解析成**绝对路径**后喂给 `installBundle`（DSH 的 `inspect` 对 tarball 的 `path` 型 spec 支持绝对路径）。

### 3.3 git 源（默认保留 URL）

```
dsh-context-fold@git+https://github.com/yyfdfsyyf-source/dsh-context-fold.git#7afcba205a51ff89927d4f92765b07d115ce92f9
```

packer **默认**这样导出，理由：git 源公开可获取、commit 定死了内容、可审计。用 `--vendor-git` 才改成 3.4 的 tarball 形态。

**要求**：git spec 必须 pin 到 40 位完整 commit（`#<40hex>`）。若本机装的是分支/tag（`#main`），packer 会解析成 commit 再写；解析失败则保留原样并 `warn`。

### 3.4 git 源的 vendor 形态（`--vendor-git`）

```
./vendor/dsh-context-fold-0.2.1.tar.gz
```

### 3.5 混合与顺序

`plugins.txt` 的**行序即安装序**。packer 排布规则：

1. 先所有 `@deepseek-ai/*` 之外的普通包，按**字母序**；
2. 再 vendor 包（本地目录依赖常常是"别的包要用它"，靠后没关系，因为 pnpm 自己会解析依赖图）；
3. 再 git 包；
4. 最后是**被显式禁用的插件**（`disabled: true`）——见 §5。

## 4. 解析算法（伪代码）

```js
export function parsePluginsTxt(text) {
  const out = []
  const errors = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].replace(/\r$/, '')
    const line = raw.trim()
    if (line === '') continue
    if (line.startsWith('#')) continue          // 整行注释

    const m = /^(.+?)\s+#\s*(.*)$/.exec(line)
    const spec = (m ? m[1] : line).trim()
    const exact = m ? m[2].trim() : ''

    if (spec === '') { errors.push({ line: i + 1, code: 'empty-spec' }); continue }
    if (/\s/.test(spec)) { errors.push({ line: i + 1, code: 'spec-has-space', spec }); continue }

    out.push({
      line: i + 1,
      spec,                     // 原样，喂给 pnpm
      name: packageNameOf(spec),// 去掉 range / 路径 / git 锚点后的包名
      exact,                    // 可能为空串
      vendor: spec.startsWith('./vendor/'),
      git: /^git\+|\.git#/.test(spec),
    })
  }
  return { plugins: out, errors }
}

/** 'dsh-mnemon@^0.5.0' -> 'dsh-mnemon'
 *  '@a/b@1.0.0'         -> '@a/b'
 *  'git+https://x/y.git#abc' -> 'y'（取 repo basename，去 .git 与 #fragment）
 *  './vendor/x-1.0.0.tar.gz' -> null（文件名不是包名，见下） */
export function packageNameOf(spec) { /* 见实现 */ }
```

**关于返回 `null` 的两种情形（v1.1 修正）**：

- **git spec 能推出名字**，但推出来的名字**只是仓库名，不保证是包名**。反例：`github.com/lhh010/dsh-file-trace` 实际的 `package.json` 里叫 `@dsh-external/dsh-file-trace`。所以 `packageNameOf` 给出的是**候选名**，installer 必须再用「spec 字符串是否已在 `dependencies` 里逐字出现」来校正（见 `lib/installer.js` 的 `dependencyKeyFor`）。
- **path / tarball spec 一律返回 `null`**：`./vendor/x-1.0.0.tar.gz` 这个名字里没有任何包名信息，猜出来的任何东西都会在 `package.json` 里留下一个查不到的键。真实名字只能从 tarball 里的 `package/package.json` 读（`packageNameFromTarball`）。

**写入算法**：

```js
export function formatPluginsTxt(entries) {
  const head = [
    '# dsh-modpack plugin manifest',
    '# <spec>  # <exact version installed when this pack was built>',
    '# The spec uses SemVer; the comment is the version to install by default.',
    '',
  ]
  const body = entries.map(e => e.exact ? `${e.spec}  # ${e.exact}` : e.spec)
  return [...head, ...body].join('\n') + '\n'
}
```

## 5. 被禁用的插件怎么表达

一个插件可能"装着但被关掉"（profile patch 里 `disabled: true`）。它**仍然在 `package.json` 的 bundles 里**（否则启动时读不到它，也就读不到它的 patch）。

**v1 决策**：`plugins.txt` 里**照常列出**它，配置层（`cordis-patch/<pkg>.yml`）里写 `disabled: true`。

这样做的理由：
- 保持"`plugins.txt` = 装哪些包"的语义纯粹，不掺"装完还关不关"。
- installer 装完自动 enable 时，`cordis-patch` 里的 `disabled: true` 会在下一轮 patch 合并时把它关掉，最终状态正确。
- 代价：`enable` 到 `disable` 之间有一次短暂亮起。v1 接受。

可选语法糖（v2 待定）：`pkg  # 1.0.0  @disabled` —— v1 **不实现**，遇到 `@disabled` 后缀会当作 exactVersion 的一部分而报 `bad-version`，宁可显式失败。

## 6. 校验规则（写入前 packer 自查 / 读取时 installer 复查）

| # | 规则 | 违反 |
|---|---|---|
| P1 | 每个 `<spec>` 非空、无空白 | `spec-has-space` |
| P2 | `name` 能解析出来 | `unparsable-spec` |
| P3 | `exact` 若非空必须是合法 SemVer | `bad-version` |
| P4 | `<spec>` 里的 range 若非空必须是合法 SemVer range | `bad-range` |
| P5 | 无重复 `name` | `duplicate-plugin` + 两处行号 |
| P6 | vendor 引用必须实际存在 | packer 直接报错；installer 见 `v1-01 §7 V6` |
| P7 | git spec 的 commit 若是 40 位以外，`warn` 不 `error` | — |

## 7. 兼容性判定：installer 怎么用 `exactVersion`

安装时对每个已装插件做三态判定（详见 `v1-07 §3`）：

```
已装版本 installedVersion
  ├─ 整合包 exact 为空        → 不检查，直接用已装版本（warn "unknown target"）
  ├─ installedVersion 满足 spec 的 range → OK
  └─ 不满足                   → 冲突（进入三选项流程）
```

**注意**：判定用 **range**（`spec` 里的那部分），不是 `exact`。`exact` 只在"用户选了「备份并改版本」"时作为目标版本。

理由：range 表达的是"作者认为在 DSH 0.2.3 上能跑的所有版本"，比单个 exact 更宽容；exact 是"作者当时用的那个"，作为默认回退。
