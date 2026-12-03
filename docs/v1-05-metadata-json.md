# v1-05 · `metadata.json`

> 整合包的身份与兼容性声明。唯一被 installer **在装任何东西之前**读取的文件。

## 1. 完整形态

```json
{
  "schemaVersion": 1,

  "name": "liziyu352-daily-driver",
  "displayName": "Liziyu352 的日常主力环境",
  "author": "Liziyu352",
  "authors": ["Liziyu352"],
  "repo": "https://github.com/Liziyu352/dsh-modpack-daily-driver",
  "version": "1.0.0",
  "description": "22 个插件：多模型、记忆库、待办、MCP 注册表，外加本地 ollama。",
  "license": "MIT",
  "icon": "icon.svg",

  "dsh": {
    "version": ">=0.2.3-0 <0.3.0",
    "built": "0.2.3-alpha.2",
    "profile": "web"
  },

  "platforms": ["linux-x64", "win32-x64", "darwin-arm64"],
  "publishedFrom": "linux-x64",

  "createdAt": "2026-12-01T14:30:00+08:00",
  "updatedAt": "2026-12-01T14:30:00+08:00",

  "variables": {
    "OLLAMA_HOST": "http://127.0.0.1:11434"
  },

  "counts": {
    "plugins": 22,
    "configured": 9,
    "vendored": 2,
    "postInstall": 1
  }
}
```

## 2. 字段定义

### 2.1 必需

| 字段 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `schemaVersion` | number | `=== 1` | 布局版本，见 `v1-01 §8` |
| `name` | string | `/^[a-z0-9][a-z0-9._-]{0,63}$/` | 机器名，profile 名 = 它（决策 D15） |
| `author` | string | 非空 | 主要作者 |
| `version` | string | 合法 SemVer | **整合包自己的**版本，不是 DSH 的 |
| `description` | string | 非空，建议 ≤ 200 字 | 一句话 |
| `dsh.version` | string | 合法 SemVer **range** | 兼容哪些 DSH |
| `platforms` | string[] | 非空，元素见 `v1-04 §3.1` | 适配平台 |

### 2.2 可选但有默认

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `displayName` | string | = `name` | 给人看的名字 |
| `authors` | string[] | `[author]` | 多作者 |
| `repo` | string | `null` | 仓库地址；用于 README 与自更新 |
| `license` | string | `null` | SPDX 标识符 |
| `icon` | string | `null` | 相对整合包根的路径；installer 不用，市场可用 |
| `dsh.built` | string | 打包时 DSH 版本 | 打包环境，纯信息 |
| `dsh.profile` | string | 打包来源 profile 名 | 「这个包是从哪种 profile 导出的」 |
| `publishedFrom` | string | 打包机器平台 | 与 `platforms` 不同：这是"我在哪打的包" |
| `createdAt` / `updatedAt` | string | ISO 8601 带时区 | |
| `variables` | object<string,string> | `{}` | 传给 post-install 的变量 |
| `counts` | object | 打包时自动算 | 纯信息，installer 不校验 |

### 2.3 刻意不加的字段

| 想加但不能 | 理由 |
|---|---|
| `plugins.txt` 的内容内联进来 | 重复 + diff 噪声。单一权威源是 `plugins.txt` |
| 每个插件的配置内联进来 | 同上，权威源是 `cordis-patch/` |
| 作者邮箱 / 社交账号 | 隐私，且 PII 该由 README/LICENSE 承载 |
| 打包机器的绝对路径 | 泄露信息；`dsh.built` 只记版本号 |

## 3. `dsh.version` 的取值

**必须是 range，且必须实际覆盖当前 DSH 版本**，否则 installer 直接 abort。

### 3.1 packer 怎么生成

DSH 的运行时版本 = `@deepseek-ai/dsh` 包的 `version`（当前 `0.2.3-alpha.2`）。

生成规则：

| 当前版本形态 | 生成的 range |
|---|---|
| `0.2.3-alpha.2`（prerelease） | `>=0.2.3-0 <0.3.0` |
| `0.2.3`（稳定） | `>=0.2.3 <0.3.0` |
| `0.2.0`（minor 的 .0） | `>=0.2.0 <0.3.0` |

**为什么用 `<0.3.0` 而不是 `^0.2.3`**：DSH 还在 0.x，0.3 会有破坏性变更；`^0.2.3` 在 semver 里对 0.x 的解释是 `>=0.2.3 <0.3.0`，两者等价，但显式写更清楚。

**为什么 prerelease 要写 `-0` 下界**：`semver.satisfies('0.2.3-alpha.2', '>=0.2.3 <0.3.0')` 在**默认**模式下是 `false`（prerelease 不在普通 range 内）。DSH 用的是 `satisfies(v, range, { includePrerelease: true })`，那样 `>=0.2.3` 也能匹配 alpha.2；但为了**别的**只看字符串的工具也能判对，写成 `>=0.2.3-0`。

### 3.2 installer 怎么判

```js
if (!satisfiesRange(currentDshVersion, metadata.dsh.version)) abort('unsupported-dsh', {...})
```

判定用 `includePrerelease: true`，与 DSH 自己的 `evaluatePluginCompatibility` 保持一致。

**允许 `--force`**：越过版本检查，但会在返回值里 `warn`（"你的 DSH 版本不在声明范围内，可能崩"）。

## 4. `platforms` 与 `publishedFrom`

两者常被混淆，必须区分：

| 字段 | 语义 | 例 |
|---|---|---|
| `platforms` | **能在哪装**（installer 会检查） | `["linux-x64","win32-x64"]` |
| `publishedFrom` | **在哪打的包**（纯信息） | `"linux-x64"` |

### 4.1 packer 怎么决定 `platforms`

它**没法自动知道**整合包在哪些平台能跑——这取决于插件本身有没有平台限制（`dsh.bundle.platforms`）和 post-install 覆盖了哪些平台。

所以 packer 的默认行为：

```
platforms = ∪(每个 bundle 的 dsh.bundle.platforms)  若所有 bundle 都声明了
          ∪(post-install 目录里出现的平台)
          ∪{publishedFrom}
```

若某个 bundle 没声明 `platforms`（= 所有平台），则**无法推断**，packer 退化为：

```
platforms = ["<publishedFrom>"]  且 warn "平台范围无法推断，只声明了打包机平台"
```

让用户自己改。

### 4.2 installer 怎么判定

记当前平台 `p`：

| 情况 | 行为 |
|---|---|
| `metadata.platforms` 包含 `p` | 通过 |
| 不含 `p`，但 `--force` | 通过 + `warn` |
| 不含 `p`，无 `--force` | `abort('unsupported-platform')`，并在错误里列出整合包声明了哪些平台 |

## 5. `variables`

键值对，传给 post-install 脚本（作为环境变量）**和** `cordis-patch/` 的占位符替换。

### 5.1 占位符语法

`cordis-patch/*.yml` 里可以写 `${VAR}`：

```yaml
- insert:
    - id: some-plugin
      name: some-plugin
      config:
        host: '${OLLAMA_HOST}'
```

installer 在合并前做**纯文本替换**。找不到的变量**保持原样**并 `warn`。

**为什么需要这个**：作者打自己环境时 `OLLAMA_HOST` 是 `http://127.0.0.1:11434`，但使用者可能在别的端口。作者在 `metadata.json` 里声明"这是一个变量"，使用者装之前改一处即可。

**不支持**：表达式、默认值、嵌套。v1 保持简单。

## 6. 校验规则

| # | 规则 | 错误码 |
|---|---|---|
| M1 | 合法 JSON | `bad-metadata` |
| M2 | `schemaVersion === 1` | `unsupported-schema` |
| M3 | 必需字段齐全且类型正确 | `bad-metadata` + 字段名 |
| M4 | `name` 匹配 `/^[a-z0-9][a-z0-9._-]{0,63}$/` | `bad-name` |
| M5 | `version` 是合法 SemVer | `bad-version` |
| M6 | `dsh.version` 是合法 SemVer range | `bad-dsh-range` |
| M7 | `platforms` 非空且元素合法 | `bad-platforms` |
| M8 | `platforms` 含当前平台（可 `--force`） | `unsupported-platform` |
| M9 | `dsh.version` 覆盖当前 DSH（可 `--force`） | `unsupported-dsh` |

## 7. 与插件市场的互操作

`metadata.json` 的字段**刻意**与常见插件集市（dshmarket 等）的 `plugin.json` 保持可映射：

| modpack | 市场常见 | 备注 |
|---|---|---|
| `name` | `name` | |
| `displayName` | `title` | |
| `description` | `description` | |
| `version` | `version` | |
| `author` | `author` | |
| `repo` | `repository` | |
| `icon` | `icon` | |

v1 **不**实现市场对接，但字段对齐为将来留路。
