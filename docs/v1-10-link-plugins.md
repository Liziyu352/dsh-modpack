# v1-10 · 软链接插件：实测流程、已有缺陷与下游加固方案

> 对应 `v1-06` 决策 D5 的修订提案。本文来自一次真实打包实践：`@liziyu352/dsh-desktop-web`
> 以 `link:` 方式装在本机 web profile 里，用它当样本把「`link:` 依赖如何进整合包」这条路走了一遍，
> 并核对了打包产物与 npm 已发布版本的关系。
>
> **立场：下游加固，不动上游。** 插件作者的 `package.json` 是公开 API，
> 不能为了让整合包好处理而要求对方改文件。凡是本文提到的"上游事实"，
> 都只用来**判断下游该怎么容忍**，不作为对上游的修改请求。

---

## 0. 三句话结论

1. **现在 `link:` 一律 vendor 成 tarball，从不问 npm** —— 而 vendoring 用的是黑名单
   （4 个目录名 + 3 个后缀），**实测会把 `.env`、`desktop-autoweb.url`、`secrets.yml`
   这类凭据文件原样打进整合包**。这是本文最严重的一条，与「要不要降级为远程包」无关，
   必须单独修（§3.1、§5.3）。
2. **用户设想的"版本相同就用远程包"方向对，但判据不够**：版本号相等既不保证内容相同
   （实测同一版本两边文件集差 8 个），也覆盖不了"本地改动未提版本号"的常见情形。
   正确的判据是**能不能证明等价**（`gitHead` + 工作树干净），证明不了就用本地包（§4）。
3. **顺带发现三个已存在的缺陷**：`fetchVersionIndex()` 对 `listVersions` 的返回形状
   判断错了 → 索引恒为空 → `v1-02 §3.1` 那张 SemVer range 表**从未真正跑起来过**（P0）；
   `listVersions` 对 `link:` 安装**必然拒绝**，所以查 npm 不能走它（P0，设计使然）；
   vendor 的 tar 成员 mtime 取的是"此刻"，**同源码两次打包字节不同**（P1，§3.6）。

---

## 1. 样本：本机真实的 link 安装长什么样

### 1.1 package.json 里的三条形态

`~/.dsh/profiles/web/package.json` 共 38 条 bundle，依赖分成四类：

```jsonc
{
  "dependencies": {
    // ① link：指向本机一个绝对路径
    "@liziyu352/dsh-desktop-web": "link:/home/liziyu352/dsh-desktop-web",
    "dsh-global-todo-connector": "link:/home/liziyu352/dsh-global-todo-connector",
    "dsh-modpack": "link:/home/liziyu352/dsh-modpack",

    // ② git：钉一个完整 commit
    "@dsh-external/dsh-file-trace": "github:...#a0f2d69...",

    // ③ registry：裸版本号
    "dsh-context-fold": "0.1.2",

    // ④ 安装自带的（dsh.profile.bundles 里有、dependencies 里没有）
    //    —— planPlugins 里 `provided = dependency === undefined`，
    //       thirdPartyOnly 时跳过；另外 EXCLUDED_BUNDLES 排除 dsh-base 与 dsh-web-app
  }
}
```

`link:` 记录的是**绝对路径**，不是版本。这是它与 registry 依赖的根本差别：
`package.json` 本身不携带任何"这个包是哪个版本"的信息，版本只能去目标目录里读
（`lib/profile.js:169` `installedVersion()` 正是这么做的：先读已装 manifest，
读不到才退回 spec 文本，而 `link:` 文本里没有 semver，所以返回 null）。

### 1.2 node_modules 里的实际形态

```
node_modules/
  dsh-modpack -> ../../../../dsh-modpack                          （无 scope）
  dsh-global-todo-connector -> ../../../../dsh-global-todo-connector
  @liziyu352/
    dsh-desktop-web -> ../../../../../dsh-desktop-web             （有 scope，多一层）
```

`readlink -f node_modules/@liziyu352/dsh-desktop-web` → `home/liziyu352/dsh-desktop-web`。

**这里有个容易踩的点**：scoped 包多一层目录，相对路径的 `../` 数量不同
（无 scope 4 个、有 scope 5 个）。任何"自己数 `../` 拼路径"的代码都会在这个地方错一次。
`lib/profile.js` 没有这么做——它用 `resolve(profileDir, shape.target)`
直接基于 manifest 里的绝对路径，这条是对的。

### 1.3 Windows 上的差异（未实测，仅按资料记录）

`link:` 在 pnpm 里跨平台行为不同：POSIX 是真符号链接（`lrwxrwxrwx`），
Windows 上是 **junction**（目录联接）或需要开发者模式才能建符号链接。
判据不能用 `lstat().isSymbolicLink()` 一刀切——junction 在 Node 里
`isSymbolicLink()` 返回 true，但 `readlink()` 拿到的是 `\\?\C:\...` 形态。
`lib/fsx.js:186` `resolveLink()` 用 `realpathSync` 而不是 `readlinkSync`，
所以这一点上它是安全的；但 `isInside()`（`lib/fsx.js:259`）对父目录也做
`realpath` 的注释正好解释了为什么——**当父目录本身是被链接进来的时候，
只 resolve 子路径会误判**。这条在 Windows 上同样成立。

---

## 2. 当前代码怎么处理 `link:`（实测确认）

调用链（`modpack_pack` 一次打包）：

```
lib/tools.js:199   fetchVersionIndex(ctx, registryCandidates(planPlugins(...).entries))
                     ↑ 先问 registry
lib/tools.js:1099  planPlugins(profileDir, ...)         → entries
lib/packer.js:170  registryCandidates(entries)          → 只挑 shape === 'registry'
lib/packer.js:185  resolvePluginSpec(entry, ...)        → { spec, pin, shape }
lib/packer.js:224     case 'path' / 'file' / 'link' / 'portal'
lib/packer.js:232       spec = `./vendor/${safeFileName(name)}-${version}.tar.gz`, shape='vendor'
lib/tools.js:1133  if (resolved.shape === 'vendor') vendorDirectory(root, entry)
lib/packer.js:505  vendorDirectory()                    → 写 vendor/*.tar.gz
```

### 2.1 结论：`link:` 永远被打成 tarball，从不查询 npm

两处代码决定了这件事，且两处都是**有意的**（v1-06 §4.1、决策 D5）：

- `lib/packer.js:170` `registryCandidates()` 的筛选条件是 `entry.shape === 'registry'`，
  `link` 不在其中 → 这个包根本不会出现在待查列表里。
- `lib/packer.js:224-233` 的 `switch` 里，`link` 与 `path`/`file`/`portal` 共用一个分支，
  无条件返回 `shape: 'vendor'`。

代码注释给的理由是对的：*"A local directory becomes a vendored tarball, with the file
name kept deterministic so a re-pack produces the same plugins.txt. `link:` and `file:`
differ only in how the package manager links the result; both name a directory on the
packing machine, which the reader cannot reach."*

**这个理由在"该包从未发布过"时完全成立**。问题出在另一半情况：该包已经发布到 npm，
而打包机用的是本地开发副本——此时把它打成 tarball 反而是**下策**（见 §4.2 的实测差异）。

---

## 3. 发现的缺陷（按严重度排序）

### 3.1 【P0·安全】vendoring 会把凭据文件打进整合包，脱敏完全不管它

**实测复现**：

```bash
# 造一个含运行时凭据文件的插件目录（这就是一个普通作者的开发目录的样子）
mkdir -p /tmp/leakprobe/fakeplugin && cd /tmp/leakprobe/fakeplugin
printf 'API_KEY=sk-live-abcdef123456\n'                  > .env
printf 'http://127.0.0.1:3080/?token=SUPER_SECRET_LAUNCH_TOKEN\n' > desktop-autoweb.url
printf 'token=hunter2\n'                                 > secrets.yml
printf '{"name":"fake-plugin","version":"1.0.0"}\n'      > package.json
printf 'module.exports=1\n'                              > index.js
```

```js
// 直接调 packer 的 vendorDirectory，再解包查内容
const out = vendorDirectory('/tmp/leakprobe/pack', {
  name: 'fake-plugin', targetDir: '/tmp/leakprobe/fakeplugin', version: '1.0.0',
})
const r = readTar(gunzipSync(readFileSync(out.absolute)))
```

实测输出：

```
entries: 5
   package/.env                    29 bytes
   package/desktop-autoweb.url     55 bytes
   package/index.js                17 bytes
   package/package.json            59 bytes
   package/secrets.yml             14 bytes

sensitive hits: 3
  !!! .env                 = API_KEY=sk-live-abcdef123456
  !!! desktop-autoweb.url  = http://127.0.0.1:3080/?token=SUPER_SECRET_LAUNCH_TOKEN
  !!! secrets.yml          = token=hunter2
```

**三个凭据文件一个不少，全部原样进包。**

**为什么会这样**：

- `lib/packer.js:46` 的 `VENDOR_SKIP` 只排除 **4 个目录名**：
  `.git`、`node_modules`、`.dsh-modpack-tmp`、`.DS_Store`。
- `lib/packer.js:49` 的 `VENDOR_SKIP_SUFFIX` 只排除 **3 个后缀**：
  `.log`、`.tgz`、`.tar.gz`。
- `lib/redact.js` 的脱敏函数 `redactValue()` **只被 `exportPatchFragments()`
  调用**（`lib/packer.js:402`），作用范围是 **`cordis.patch.yml` 里的配置值**。
  vendored tarball 的**文件内容**完全不过脱敏。

**这不是理论风险。** `desktop-autoweb.url` 就是
`@liziyu352/dsh-desktop-web` 的真实产物文件名（`index.js:168` `URL_FILE`），
里面是带 `?token=` 的启动 URL——那个 token 等于该实例的登录凭据。
它落在 `$DSH_HOME` 而不是包目录，所以**这一次**没被打进去；
但任何把运行产物写在包目录里的插件都会被原样打包，而 `link:` 的包目录
通常就是作者的开发目录，里面有 `.env`、`dist/` 构建产物、调试脚本是常态。

另一个角度：npm 发布时这些问题不存在——`files` 字段是**白名单**，
没写进去的就不发。`dsh-desktop-web` 的 `files` 15 项，`test/`、`.env`、
`desktop-autoweb.url` 都不在里面。**vendoring 用的是黑名单，npm 用的是白名单。**

### 3.2 【P0·功能】`fetchVersionIndex()` 对返回值形状判断错，索引恒为空

`lib/registry.js:199`：

```js
export async function fetchVersionIndex(ctx, names) {
  const index = new Map()
  if (!hasPluginManager(ctx)) return index
  for (const name of names) {
    const outcome = await listVersions(ctx, name)
    if (outcome.ok !== true || !Array.isArray(outcome.value)) continue   // ← 这里
    ...
  }
}
```

`listVersions` 返回的是 `PluginVersionList`，定义在
`packages/boot/plugin-manager/lib/types/types.d.ts:272`：

```ts
export type PluginVersionList = {
    readonly status: 'listed';
    readonly installed: string;
    readonly registry: Registry;
    readonly attempts: readonly RegistryAttempt[];
    readonly versions: readonly PluginVersion[];
    readonly omitted: number;
} | {
    readonly status: 'refused';
    readonly problem: 'not-updatable' | 'not-found' | 'network' | 'unknown';
    readonly reason: string;
    readonly attempts: readonly RegistryAttempt[];
};
```

它是一个**对象**，不是数组。`Array.isArray(outcome.value)` 永远为 `false`
→ `continue` 永远执行 → **`index` 永远是空 `Map`**。

后果链：
1. `fetchVersionIndex` 返回空 Map；
2. `lib/tools.js:1130` `options.index?.get(entry.name) ?? null` 永远是 `null`；
3. `lib/packer.js:188` `registryRange()` 里 `options.fetched === null` 分支生效；
4. 每一条 registry 依赖都走 `warn("… registry unavailable, falling back to ^<fallback>")`，
   range 恒为 `^<已装版本>`。

**也就是说 `v1-02 §3.1` 承诺的"从已发布历史算兼容 range"从未生效过**，
所有 registry 依赖一直在用 `^<installed>`。这个缺陷被"降级路径本身是合理的"掩盖了——
它产生的 `plugins.txt` 看起来完全正常，只是永远偏保守。

用 mock Host 实测复现（把 `listVersions` 桩成返回真实形状）：

```js
const ctx = { pluginManager: { installBundle(){}, inspect(){}, listVersions: async () => ({
  ok: true,
  value: { status: 'listed', installed: '0.5.0', registry: '…', attempts: [],
           versions: [{ version: '0.5.0',  tags: ['latest'], prerelease: false, bundle: true },
                      { version: '0.5.56', tags: [],          prerelease: false, bundle: true }],
           omitted: 0 },
}) } }
await fetchVersionIndex(ctx, ['dsh-mnemon'])
// → index size: 0   has entry: false
```

插件确实返回了 `0.5.0` 与 `0.5.56` 两个版本，`index` 却是空的。

修法分两步，第二步不能省：

```js
const outcome = await listVersions(ctx, name)
if (outcome.ok !== true || outcome.value?.status !== 'listed') continue   // ① 形状
const versions = outcome.value.versions                                   // PluginVersion[]
  .filter((row) => row.bundle === true && row.incompatible === undefined) // ② 可用性
  .map((row) => row.version)
```

② 之所以必要，是因为 `PluginVersion`（`packages/boot/plugin-manager/lib/types/types.d.ts:256`）
不只有 `version`，还带三个与"能不能用"直接相关的布尔/对象：

```ts
export interface PluginVersion {
    readonly version: string;
    readonly tags: readonly string[];
    readonly prerelease: boolean;
    readonly deprecated?: string;
    /** Whether the version declares a `dsh.bundle`; a version that does not cannot replace a bundle. */
    readonly bundle: boolean;
    /** Present when the version's `engines.dsh` or DSH peers reject the running DSH version. */
    readonly incompatible?: IncompatiblePlugin;
}
```

`bundle: false` 的版本**装了也不能 compose**（没有 `dsh.bundle` 就不成其为 bundle）；
`incompatible` 有值的版本会在加载时被 DSH 拒绝。把这两类算进 range 会产出一个
"看起来更宽、装上去报错"的 range——比现在恒用 `^<installed>` 更糟。

另外注意 `fetchVersionIndex` 现在把 `engines` 写成恒空 `{}`
（`index.set(name, { versions, engines: {} })`），所以 `registryRange()` 里
"satisfies 检查"那一段目前对所有版本都返回 true。修 ① 之后这条也要一并补齐，
否则 range 只会按版本号拼接，不看 `engines.dsh`——那仍然不是 `v1-02 §3.1` 描述的行为。
`incompatible` 字段正好可以作为 `engines` 的来源（它已经是 Host 算好的结论，
不需要下游自己解析 `engines.dsh` 的 range 语义）。

按上面两步改完，喂同一份桩数据会得到：

```
{ versions: ['0.5.0', '0.5.56'], engines: {} }     ← bundle:true 且无 incompatible 的版本
refused 的返回 → null                              ← 正确落回降级路径
```

`rangeFromVersions(['0.5.0','0.5.1','0.5.56'], …)` 实测输出 `^0.5.0`，
与 `v1-02 §3.1` 表格第一行完全一致——**说明 range 计算的实现本身是对的，
唯一坏掉的是喂给它的那段索引**。这条很重要：修的时候不要去改 `semver.js`。

### 3.3 【P0·设计冲突】`listVersions()` 对 link 安装的包一律拒绝

用户设想的方案是"先调 npm 查有没有同名包"。如果打算用 `ctx.pluginManager.listVersions`
做这次查询，**它一定会失败**。原因在 `packages/boot/plugin-manager/src/index.ts:187`
的 `updateRefusal()`：

```ts
function updateRefusal(bundle, name) {
  if (bundle === undefined || !bundle.installed || bundle.availability !== 'profile'
      || bundle.official || bundle.source === undefined) {
    return `${name} is not a third-party package installed in this profile`
  }
  ...
  const parsed = parsedForRegistry(bundle.source)
  // A protocol in the saved range, such as an `npm:` alias, names another package
  if (parsed.kind !== 'registry' || parsed.name !== bundle.name || parsed.range?.includes(':') === true) {
    return `${bundle.name} is installed neither from a registry under its own name nor from a Git commit`
  }
  return { kind: 'registry', bundle, installed, parsed }
}
```

`bundle.source` 对 link 安装是 `"link:/home/..."`，`parsedForRegistry` 解出 `kind !== 'registry'`
→ 直接返回字符串（拒绝原因）→ `listVersions` 返回
`{ status: 'refused', problem: 'not-updatable', reason: '… is installed neither from a registry under its own name nor from a Git commit' }`。

**这是设计使然，不是 bug**：`listVersions` 的语义是"比我装的这个更新了哪些版本"
（`types/index.d.ts:154` 注释：*"Read the published versions newer than an installed
registry package's version"*），对 link 安装没有"已装版本"可比，所以它合理地拒绝。

**结论：查 link 包的 npm 版本，必须绕开 `listVersions`。** 可用的路子在 §5。

### 3.4 【P1】vendored tarball 的文件集 ≠ npm 已发布 tarball 的文件集

用 `dsh-desktop-web` 实测两个文件集：

```
npm 发布（files 白名单）        35 个文件
modpack vendoring（黑名单）     43 个文件
```

多出来的 8 个：

```
+ .gitignore
+ test/anchor.test.mjs
+ test/browser-crypto.test.mjs
+ test/copy.test.mjs
+ test/forwarder.test.mjs
+ test/gateway.test.mjs
+ test/lifecycle.test.mjs
+ test/settings.test.mjs
```

少掉的 0 个（npm 的 35 个 modpack 都能拿到）。

**这个差异本身不致命**（多几个测试文件不影响运行），但它决定了 §4 的判据：
**"版本号相同"不等于"内容相同"**。同一版本号下，vendor 出来的包比 registry 的包大、
文件更多；如果哪天作者在 `files` 里漏了一个运行必需的入口文件、
而它恰好在 `test/` 之外被黑名单放过，两边就会真的不一致。
用版本号相等来判定"可以降级为远程包"，是在赌两边的文件集相同——而实测证明它们不同。

（顺带记录：两者 tar 字节必然不同，而这与文件集差异无关。
modpack 用自己实现的 ustar（`lib/tar.js:127` `createTar`，`lib/packer.js:573` 再 `gzipSync`），
npm 用 pax + 自己的 gzip 参数，头字段、块填充、压缩级别都不一样。实测同一份源码：

| | 文件数 | gzip 后字节 | sha1 |
|---|---|---|---|
| npm `0.2.0` | 35 | 111 107 | `8336b3210a64ae9ee73105bcd28e24ed76dfd8c5` |
| modpack vendoring | 43 | 125 753 | `bb979771d4eaa3c9699153c6da0833800805d67f` |

字节数与哈希都不同，但**这不能说明内容不同**——文件集本身就差了 8 个。
所以判据不能是"tar 相等"，只能是"解包后逐文件比对 path + 内容哈希"：
本次实测的 43 条 `path → sha256(content)` 组合归一化后
sha256 为 `c077938f2759a40f11e20001c677d34f5c90e98ea318f41e57622cf9acedd416`，
这才是可以跨实现比较的那个量。**比较 tar 字节或 shasum 一律无效。**）

### 3.5 【P2】`safeFileName()` 的规则只对目录名安全

`lib/fsx.js:254`：

```js
export function safeFileName(name) {
  return String(name).replace(/^@/, '').replace(/\//g, '__')
}
```

`@liziyu352/dsh-desktop-web` → `liziyu352__dsh-desktop-web`。
packer（`lib/packer.js:232`、`:525`）与 patch 导出（`lib/packer.js:384`）共用这一条，
注释明确说"One naming rule, shared with the spec"——这条是对的。

但要注意：它**没有处理 Windows 保留名**（`CON`、`PRN`、`AUX`、`NUL`、`COM1`…）
和大小写不敏感文件系统上的碰撞（`Foo` 与 `foo` 撞车）。
v1-09 的 hack 清单里没有这一条，属未登记的潜在问题。

### 3.6 【P1】同一份源码两次 vendor，字节不同——且没有任何地方记录过这个哈希

`lib/packer.js` 的 `vendorDirectory()` 组装 `tarEntries` 时**只传 `path` 与 `content`**，
不传 `mtime`；`lib/tar.js:127` 的 `headerFor()` 于是走默认分支
`writeNumber(block, entry.mtime ?? Math.floor(Date.now() / 1000), 136, 12)` ——
**每个成员的时间戳都是"打包的这一刻"**。

实测（同一份 `/home/liziyu352/dsh-desktop-web`，间隔 1.2 秒打两次）：

```
run1 bytes: 125753  sha1: 2ea9b7ac037ea1f2c50294cd94d9378519abd05c
run2 bytes: 125752  sha1: 4ea25acd31ebb30d07f90d7c6a0dfc09d07482ff
IDENTICAL: false
```

解包后逐成员对比：**43 个成员的 content 完全相同，43 个成员的 mtime 全部不同**
（`1796397001` → `1796397002`）。也就是说内容没变，只是头里的时间在走。

对比 npm 的做法（同一份源码发出来的 `0.2.0` tarball）：

```
gzip: FLG 0x00, MTIME 0, XFL 2, OS 255
tar : 35 members, 全部 mtime = 499162500, uid/gid = 0, uname/gname = ''
      无 pax headers
```

npm 把 mtime 钉成一个常量、把 uid/gid 归零、把 gzip 的 MTIME 置 0——
**同一份源码在任何机器、任何时间打出来的字节都一致**（这正是 `shasum` 能当身份用的原因）。

**这件事本身不破坏安装**（pnpm 不看 mtime），但有两个真实后果：

1. **`vendor/*.tar.gz` 的 sha256 算了却从没被写进任何产物。**
   `vendorDirectory()` 的返回值里有 `sha256: sha256(gzipped)`（`lib/packer.js:580`），
   但 `packPack` 只取 `vendored.length` 计数（`lib/tools.js:1171`、`:1191`），
   `metadata.json` 里没有逐插件的哈希。于是整合包**无法自证"读者拿到的 tarball
   就是作者打的那个"**——`plugins.txt` 只钉版本号，而 vendor 的版本号来自作者的
   `package.json`，两者对不上时没有任何检测手段。
2. **同一份 profile 打两次包，只要动过任何文件就必然产生不同的 vendor 字节**，
   git 里表现为二进制 diff，-review 时看不出"到底改了什么"。

建议（两句代码的量）：

```js
// vendorDirectory 里，把 mtime 钉成常量（npm 用 1985-07-01）
const FIXED_MTIME = 499162500
tarEntries.push({ path: `package/${file.path}`, content: bytes, mtime: FIXED_MTIME })
```

并把 `sha256` 写进 `metadata.json` 的逐插件记录（与 §5.4 的 `linkResolutions` 同一个位置）。
做完这两步，vendor 的 tarball 就有了和 npm 一样的可复现性与可比对性。

（注：gzip 层还有两处无害差异，实测 Node `gzipSync` 的头是
`FLG 0x00, MTIME 0, XFL 0, OS 3`，npm 的是 `FLG 0x00, MTIME 0, XFL 2, OS 255`——
压缩级别与"哪台机器压的"不同，MTIME 都是 0。
所以**只修 tar 层的 mtime 就足够做到"同源码同字节"**，不必换压缩实现。）

---

## 4. 方案的判据：版本相同该不该降级

用户提的方案（原意）：**link 式插件先解析元数据与绝对路径，调 npm 查同名包；
不存在或版本不同 → 用本地包；否则 → 按远程包存。**

方向是对的，但"版本不同"这一个判据有三个漏洞：

### 4.1 漏洞一：link 的是开发副本，版本号常与已发布版本相同而内容不同

典型场景：作者改了代码但没 `npm version`（`package.json` 仍是 `0.2.0`），
本地 `git status` 是 dirty。此时版本号相等，但本地有未发布的修复。
按版本号判据会降级为远程包，**丢掉本地改动**。

反过来更常见：本地版本号**落后**于 npm 上跳过的补丁版
（`0.2.0` vs 已发布 `0.2.3`），按判据会用本地包——这通常是对的（作者就是想在本地测旧版），
但如果作者只是忘了 pull，也是错的。

### 4.2 漏洞二：版本相同不代表文件集相同（§3.4 已证）

### 4.3 漏洞三：link 目录没有 `gitHead` 可比

npm 的 packument 里每个版本带 `gitHead`（实测 `0.2.0` 的
`gitHead = ca1d651f911d305e148466c41a27bbe3da0dec6c`，与本地 `git rev-parse HEAD` 完全一致）。
这是**比版本号强得多的判据**——但只在本地目录是干净 git 工作树时可用：

```
本地是 git 仓库  → git rev-parse HEAD == gitHead 且 git status 干净  → 内容等价
本地是 git 仓库  → HEAD != gitHead 或工作树 dirty                    → 内容不同
本地不是 git 仓库                                                    → 无法判断
```

### 4.4 建议的判据（按优先级，全部可降级）

```
1. 本地目录有 .git 且工作树干净
     ├─ HEAD == 远程 gitHead        → 远程（强证据，内容等价）
     └─ 否则                         → 本地（vendor）
2. 本地无 .git / 工作树 dirty
     ├─ 计算本地文件集与内容哈希，与远程 tarball 解包结果逐一比对
     │    ├─ 完全一致              → 远程
     │    └─ 否则                  → 本地（vendor）
     └─ 比对不可能完成（离线 / tarball 取不到）→ 本地（vendor），并 warn
3. 远程根本没有这个包               → 本地（vendor），静默（这是正常情况）
```

**默认方向必须是"用本地包"**。理由：整合包的用途是**复现打包机上的环境**；
远程包只是个更小的表达方式，一旦判错，用户拿到的就不是作者测过的那个环境。
把它当成优化而不是正确性来源——优化失败就退回正确的那条路。

### 4.5 这个仓库自己就是一个活样本

`dsh-modpack` 正好演示了 §4.1 与 §4.3 都不是假想（实测于本文写作时）：

```
本地：  package.json version = 0.2.0
        git HEAD            = 0d0895f   （且工作树有未提交改动）
        git 里没有 88d2430 这个提交

npm：   dist-tags.latest    = 0.2.1
        0.2.1 的 gitHead    = 88d243086912259ccebc05d9e590244122f8307d
        → `git merge-base --is-ancestor 88d2430 HEAD` 为假
```

三条判据在这里给出的答案：

| 判据 | 结论 | 是否正确 |
|---|---|---|
| 版本号相等？ | `0.2.0 ≠ 0.2.1` → 本地 | ✅ 对，但只是碰巧 |
| `gitHead` 与本地 HEAD 相同？ | 不同，且**本地根本没有那个提交** → 本地 | ✅ 对，且有解释力 |
| 版本号取"更大的"？ | 会用 `0.2.1` | ❌ 错——本地代码不在 `0.2.1` 里 |

最后一行是关键：**"取远端最新"在 link 场景里是错的**。
`link:` 的含义是"作者此刻手上的这份代码"，而它可能领先或落后于已发布版本，
两者都不是"谁更新"能表达的。所以判据只能是**"能不能证明两者相同"**，
不能是"哪个版本号更大"。

---

## 5. 落地设计

### 5.1 新增一步：`probeRegistry`（在 `planPlugins` 之后、`resolvePluginSpec` 之前）

不改 `classifyDependency`、不改 `planPlugins`，只**新增**一次查询。插入点在
`lib/tools.js:199`：

```js
// 现在
const index = await fetchVersionIndex(context, registryCandidates(
  planPlugins(current.dir, {...}).entries,
))

// 之后
const plan = planPlugins(current.dir, {...})
const index = await fetchVersionIndex(context, registryCandidates(plan.entries))
const remote = await probeRegistry(context, linkEntries(plan.entries), {...})
// packProfile 需要能拿到 remote
```

`linkEntries(entries)` = `entries.filter(e => e.shape === 'link' || e.shape === 'file' || e.shape === 'path')`。

**为什么不用 `listVersions`**（§3.3 已证它必拒）：三条可选路子，按推荐度：

| 路子 | 做法 | 优点 | 缺点 |
|---|---|---|---|
| A. `inspect()` | `ctx.pluginManager.inspect(name)`，拿 `PluginSpecInspection` 的 `name`/`version` | 走 Host 已有通道；返回 `{status:'refused', problem:'already-installed'}` 时也能确认"这个包名已被本 profile 占用" | 返回的是 **latest**，不是全部版本；且 `inspect` 对已装包会返回 `already-installed` 拒绝（`index.ts:659`），需要容忍这个"拒绝当成已存在"的语义 |
| **B. 自己 spawn pnpm**（推荐） | 复用 `lib/pnpm.js` 的 `runPnpmIn(dir, ['view', name, 'version', 'gitHead', '--json'], { registry, timeoutMs })` | 能精确拿到 `gitHead`（判据需要它）；不依赖 Host 语义 | 多一次子进程；**包不存在时 pnpm 会挂到超时，必须自己设 `timeoutMs` 并把 `timedOut` 当作"未发布"**（见下） |
| **C. 直接 fetch registry** | `fetch(`${registry}/${name}`)` 读 packument | 最轻，能拿全量 `versions[].gitHead` | 要自己处理 registry 回退链、代理、认证；与 `lib/registry.js` 头注释"never runs pnpm itself / 走 ctx.pluginManager"的定位冲突 |

**推荐 B**，因为判据需要 `gitHead`，而 A 拿不到、C 要重实现 registry 逻辑。
`lib/pnpm.js:1-30` 的头注释已经论证过"隔离 replay 必须自己 spawn pnpm"，
这里复用同一套机制是自洽的。注意 `runPnpmIn` 会 scrub `DSH_*`、
显式传 `--config.registry`，正是需要的。

**B 的实测结果**（三条真实数据，本机默认配置下用 `runPnpmIn` 跑）：

| 包 | 结果 | 耗时 |
|---|---|---|
| `@liziyu352/dsh-desktop-web`（已发布） | `{ "version": "0.2.0", "gitHead": "ca1d651…" }`，`exit=0` | 1.6 s |
| `dsh-modpack`（已发布，且本地落后一版） | `{ "version": "0.2.1", "gitHead": "88d2430…" }`，`exit=0` | 1.3 s |
| `dsh-global-todo-connector`（**未发布**，registry 是 HTTP 404） | `exit=null`、`timedOut=true`、输出为空 | 被 `timeoutMs: 12000` 截断 |

**这两个数字决定了实现必须怎么写**：

```js
const result = await runPnpmIn(dir, argv, { registry, timeoutMs: 15000 })
if (result.timedOut) {
  // 未发布在这个 API 上的表现是"挂住"，不是非零退出码。
  return { usable: false, why: 'not published (the registry did not answer within 15s)' }
}
if (result.exitCode !== 0) return { usable: false, why: `pnpm view failed with ${result.exitCode}` }
const facts = JSON.parse(result.output)   // { version, gitHead }
```

`timeoutMs` **不是可选的保险，是唯一能区分"已发布"和"未发布"的手段**：
已发布包 1–2 秒返回，未发布的包不会给你任何错误——它会一直等下去。
同一条 404 用 `curl` 问是 7 秒返回的干净 404，所以这不是网络问题，是 pnpm
把"包不存在"当成了可重试的失败并无限退避。

**registry 必须显式传**，理由不是"镜像一定旧"（实测本机镜像已有 `dsh-modpack@0.2.1`，
比本地还新），而是**镜像与上游之间存在时间差，而判据要求"此刻 npm 上的状态"**。
传哪个由调用方决定（`profileContext` 的 registry 优先），但**不能在报告里隐瞒实际问的是哪个**。

**顺带否掉路子 C 的一个想当然**：直接 `fetch(registry + name)` 拿 packument 确实最轻，
但实测

```
@liziyu352/dsh-desktop-web  accept: application/vnd.npm.install-v1+json   HTTP 200    2 167 B   gitHead: ABSENT
@liziyu352/dsh-desktop-web  accept: application/json                     HTTP 200   19 011 B   gitHead: ca1d651f91
dsh-mnemon                  accept: application/vnd.npm.install-v1+json   HTTP 200  340 370 B   gitHead: ABSENT
dsh-mnemon                  accept: application/json                     HTTP 200  754 389 B   gitHead: ABSENT
```

两件事：① **简版 packument 里没有 `gitHead`**，而判据正需要它，所以不能省成简版；
② 全量 packument 对 `dsh-mnemon` 是 **754 KB**，且 `dsh-mnemon` 连全量里都没有 `gitHead`
（它的发布历史里没写这个字段）——所以"拿不到 `gitHead`"必须是一条正常分支，
不是异常：此时只能退回"版本号 + 内容哈希"或直接 vendor。

### 5.2 `resolvePluginSpec` 增加一条分支

现在（`lib/packer.js:224-233`）`link` 无条件 vendor。改为：

```js
case 'path':
case 'file':
case 'link':
case 'portal': {
  const remote = options?.remote?.[entry.name]   // probeRegistry 的答案
  if (remote?.usable === true) {
    // 远程可用：走 registry 形态，range 用与 registry 分支同一套逻辑
    const range = registryRange(exact)
    return {
      spec: range === '' ? entry.name : `${entry.name}@${range}`,
      pin: remote.version,          // 注意：pin 用远程版本，不是本地版本
      shape: 'registry',
      source: entry.target,
      upgradedFrom: entry.shape,    // 便于报告"这条本来是 link"
    }
  }
  // 否则维持现状：vendor
  const file = `./vendor/${safeFileName(entry.name)}-${exact === '' ? '0.0.0' : exact}.tar.gz`
  return { spec: file, pin: exact, shape: 'vendor', source: entry.target }
}
```

**`pin` 必须用远程版本**：`plugins.txt` 的注释是"装这个版本"，
本地版本与远程版本在降级成立时按定义相等，但显式用远程值能让
`modpack_inspect` 的 published-npm-identity 检查通过。

**`orderPluginRows` 无需改**：`rank` 里 `registry: 0`，降级后的条目自动排到前面，
符合"registry 优先"的安装顺序（`lib/packer.js:285`）。

### 5.3 必须新增的防护（§3.1 的安全缺陷）

降级为远程包**顺带修掉了泄露问题**（远程包是 npm 的 `files` 白名单产物，
不含 `.env`）。但对**没降级的**（真·本地独有插件），vendoring 仍然会泄露。
必须独立修：

```js
// lib/packer.js 的 VENDOR_SKIP / VENDOR_SKIP_SUFFIX 之外，新增内容级检查
const SENSITIVE_NAME = [
  /^\.env(\..+)?$/i,            // .env / .env.local / .env.production
  /^\.npmrc$/i, /^\.yarnrc/i, /^\.pnpmfile/i,
  /^id_(rsa|dsa|ecdsa|ed25519)$/i,
  /^\.(git-credentials|netrc)$/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
  /\.url$/,                     // desktop-autoweb.url 这类带 token 的产物
  /(^|\/)secrets?\.(ya?ml|json|toml)$/i,
  /(^|\/)credentials?(\.|$)/i,
]
```

命中时**不是静默跳过，而是跳过 + warn**：

```
warn(`${entry.name}: ${file.path} looks like a credential file and was NOT archived; `
   + 'the reader will need to configure it themselves')
```

理由与 `lib/redact.js` 的 H4 决策一致——**静默让人以为包是完整的**。
打包结果里必须能看到"我抹掉了什么"。

另外必须处理**内容级**泄露：文件名看不出问题的文件里也可能有 token
（一个 `config.json` 里嵌着 `?token=`）。这一条的成本高，v1 可以只做：
1. 文件名黑名单（上表）；
2. 对 `.json`/`.yml`/`.yaml`/`.toml` 里的字符串值跑一次 `redact.js` 的值形态检测，
   **只 warn 不修改**（改文件内容会破坏可用性，且与 H4 的"空串"语义冲突）。

### 5.4 报告里要说清楚每一条降级

`metadata.json` 或打包结果新增一段：

```jsonc
{
  "linkResolutions": [
    { "name": "@liziyu352/dsh-desktop-web", "decision": "registry",
      "why": "git HEAD ca1d651 matches the published gitHead and the worktree is clean",
      "localVersion": "0.2.0", "remoteVersion": "0.2.0" },
    { "name": "dsh-global-todo-connector", "decision": "vendor",
      "why": "not published on the registry" },
    { "name": "some-forked-plugin", "decision": "vendor",
      "why": "published 1.4.0 but the local worktree is dirty (3 modified files)" }
  ]
}
```

**这一条不是可选的。** 整合包的读者需要知道"这个插件进包时是本地副本还是 npm 版"，
否则排查问题时无法判断"我装的和作者测的是不是同一个东西"。

---

## 6. 上游事实（只作容忍依据，不作修改请求）

`@liziyu352/dsh-desktop-web` 的 `package.json` 是公开 API，下游能依赖的只有这些：

| 字段 | 值 | 下游能否依赖 |
|---|---|---|
| `name` | `@liziyu352/dsh-desktop-web` | ✅ 稳定 |
| `version` | `0.2.0`（semver） | ✅ 稳定 |
| `dsh.bundle.patch` | `./cordis.patch.yml` | ✅ 有 `dsh.bundle` 才可 compose，这是**硬要求** |
| `dsh.client.platform` | `web` | ✅ |
| `dsh.client.inject` | `["@deepseek-ai/dsh-client-ui-settings"]` | ✅ 客户端要的服务 |
| `exports` | `.` → `./index.js`；`./client`；`./locale/*.json`；`./icon` | ✅ |
| `files` | 15 项白名单 | ✅ **远程包的边界由它决定** |
| `engines.node` | `>=20` | ✅ |
| **无 `engines.dsh`** | — | ⚠️ 当前运行 0.2.3-alpha.2 下仍可加载（`references/dsh-version.md`：两者都没有则任意版本可加载） |

`repository.url` = `git+https://github.com/Liziyu352/dsh-desktop-web.git`，
**这是 `published-npm-identity` 检查靠它把 npm 包与 GitHub 仓库关联起来的**。
下游若要做"这个 link 包对应哪个远程地址"，也可以从这里读，但**它是可选的**——
没有 `repository` 的包不能因此被判为不可打包。

npm 上的实际事实（实测）：
- `dist-tags.latest = 0.2.0`
- `versions`: `0.0.0-stage`、`0.1.0`、`0.2.0`
- `0.2.0` 的 `gitHead = ca1d651f911d305e148466c41a27bbe3da0dec6c`
- `0.2.0` 的 `dist.integrity = sha512-YEZTHu7+jrytq...`、`shasum = 8336b321…`

**`0.0.0-stage` 这条要特别注意**。它不是作者发的版本，是 npm 的发布占位包，
实测元数据：

```
version: 0.0.0-stage
description: Temporary package placeholder for staged publishing
dist: { fileCount: 2, unpackedSize: 348, shasum: 9c76e8ca… }
gitHead: 无
```

只有 2 个文件、348 字节、没有 `gitHead`——它连 `package.json` 之外几乎什么都没有。
做版本比较时**必须排除它**（判据：`version` 里带 prerelease 且 `gitHead` 缺失，
或直接按 `0.0.0-` 前缀），否则：

- `^0.0.0-stage` 这类 range 会把占位包当成"已发布版本"，算出荒谬的 range；
- 若某插件**只有**占位包（发布失败或尚未真正发布），按版本号判据会以为"远程有货"
  而放弃 vendor，最终用户装到一个空壳。

第 6 条验证用例就是冲这个来的。

---

## 7. 验证清单（改完后必须跑通）

针对 §5 的改动：

1. **远程可用 → 降级**：`dsh-desktop-web` 的 link 项应产出
   `@liziyu352/dsh-desktop-web@^0.2.0  # 0.2.0`，且 `vendor/` 里**没有**
   对应的 `liziyu352__dsh-desktop-web-0.2.0.tar.gz`。
2. **未发布 → vendor**：`dsh-global-todo-connector`（实测 registry 返回 **404**，确实没发过）应仍然产出
   `./vendor/dsh-global-todo-connector-<ver>.tar.gz`，且报告里 `why` 为 "not published"。
3. **工作树 dirty → vendor**：把某个 link 目录改一个文件后重跑，应降级回 vendor，
   报告 `why` 含 "dirty"。
4. **离线 → vendor + warn**：断网重跑，所有 link 项都 vendor，且每条有 warn，
   **不得**抛出未捕获异常。
5. **凭据文件不进包**：造一个含 `.env`/`*.url`/`secrets.yml` 的 link 插件，
   vendor 后解包检查这 3 个文件都不在，且 warn 列出它们。
6. **`0.0.0-stage` 不被选中**：造一个只有占位包的场景（可 mock `listVersions` 返回
   `versions: [{version:'0.0.0-stage', bundle:false, prerelease:true}]`），
   应判为"没有可用版本"而 vendor，且**不得**生成 `^0.0.0-stage` 这种 range。
7. **同源码两次 vendor 字节相同**（§3.6）：在两次打包之间 `sleep 2`，
   对同一份源码产出的 `vendor/*.tar.gz` 取 sha256，必须相等。

针对 §3.2 的修复：

8. **version index 非空**：对任一条 registry 依赖，`plugins.txt` 里应出现
   真实算出的 range（不是 `^<installed>`），且**没有** "registry unavailable" 警告。
   用 mock Host 可以离线断言：桩 `listVersions` 返回
   `{status:'listed', versions:[{version:'0.5.0',bundle:true},{version:'0.5.56',bundle:true}]}`，
   `fetchVersionIndex` 应得到 `{versions:['0.5.0','0.5.56']}`，
   `resolvePluginSpec` 应产出 `^0.5.0`。
9. **`bundle:false` 与 `incompatible` 的版本不进 range**：桩里混入这两种版本，
   算出的 range 必须排除它们。

---

## 8. 未决问题

| # | 问题 | 建议默认 |
|---|---|---|
| Q6 | link 降级为远程包时，`pin` 用远程版本还是本地版本？ | **远程**（§5.2 已论证） |
| Q7 | 内容哈希比对要不要实现（§4.4 第 2 条）？ | v1 先不做，只做 git 判据 + 版本相等；比对留 v2 |
| Q8 | 凭据文件名黑名单命中时跳过，还是整包拒绝？ | **跳过 + warn**（拒绝会让一堆正常插件打不了包） |
| Q9 | 内容级泄露检测（§5.3 末段）做不做？ | v1 只对结构化文件 warn，不修改内容 |
| Q10 | `metadata.json` 里的 `linkResolutions` 是新增字段，要不要升 manifestVersion？ | 升到 2（已有 V2 计划），加可选字段不破坏旧读者 |
| Q11 | vendor tarball 的 mtime 钉死会不会影响什么？ | 不会。pnpm 解包时用自己决定的 mtime，tar 头里的值不参与任何校验；npm 自己也是钉死的 |
| Q12 | 逐插件 sha256 放 `metadata.json` 还是 `plugins.txt` 的行内注释？ | **`metadata.json`**。`plugins.txt` 的语法（`v1-02`）是给 pnpm 读的，加第三种信息会让 H3 那个"右侧找 `#`"的解析更脆 |

---

## 9. 本文档与既有文档的关系

- **修订 `v1-06` §4.1**：原文"本地目录 → tarball"改为"本地目录 → 优先远程，
  不能证明等价才 tarball"。§4.1 的表格保留，加一列"远程可用时"。
- **`v1-09` 登记 H10、H11**（两条都已写入该文档的 hack 清单）：
  H10 =「用 `gitHead` + 工作树干净代理内容等价」，推理见本文 §4.4；
  H11 =「vendor tarball 的 mtime 钉成常量」，推理见本文 §3.6。
- **`v1-02` 无改动**：`plugins.txt` 的语法不变，降级后的行就是普通的 registry 行。
  但 §3.2 的修复会让 `v1-02 §3.1` 那张 range 表**第一次真正生效**，
  所以那张表的每一行都要有对应测试（目前一条都没有）。
