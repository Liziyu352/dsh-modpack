# Changelog

## 0.3.10 — 2026-12-25 — 审计组③：文档与说明对齐实现

对照 t-a80d2ccb 组③实施；6 处描述改成实现真实行为，新增 1 条回归测试（79/79）。

### Fixed

- `modpack_snapshots` 工具描述不再说"整个还原"：快照只含配置与清单文件，
  不含 node_modules；还原靠手动拷回。README 工具表同步（List/restore →
  List/prune）。
- README 不再承诺"从 git URL 安装"：安装器只接受本地目录，示例改为
  `git clone` 后就地安装。
- **redact 三档语义分开**（原来 all 与 auto 完全同效）：`auto` 按词段
  规则（`isSecretKey`）+ 值形状；`all` 改为键名**包含**五字母以上敏感词
  即脱敏（`isSecretKeyBroad`，`storeTokenMap` 这类也会被清，monkey 等
  look-alike 仍豁免）；`none` 只关按键名规则，值形状兜底仍在。工具描述
  与 README 写清三档差异；测试钉住三档各自的输出。
- `/status` 补 `config.linkMode` 与 `opsCatalog`（设置页不展示的这两项
  从这里读）。
- docs/v1-04 §5：信号传递表述改为"传给 spawn"（安装器用 Node spawn，
  不经过 ctx.subprocess）；补 `--modpack-root` CLI 参数一节。
- docs/v1-09 模块表加落地差异说明：`metadata.js` 并进 `packer.js`、
  `post-install.js` 并进 `installer.js`/`matchPostInstall()`，按函数名
  找实现。

### Added

- 回归测试 `redact: the three modes actually differ`：auto/all/none 三档
  各自的真实输出（auto 保留 storeTokenMap、all 清掉、none 只留值形状）。

## 0.3.9 — 2026-12-25 — 审计组②：post-install 按 v1-04 契约接通

对照 t-a80d2ccb 组②与 docs/v1-04 §3/§5 实施；回归测试 4 条（78/78）。

### Fixed

- **平台匹配改为 §3 阶梯**（原为精确文件名）：`install-<os>-<arch>` →
  `install-<os>` → `install-<arch>` → `install-all` → 无则静默跳过；
  只取第一个，不叠加。`inspect` 与 `runPostInstall` 共用新的
  `matchPostInstall()`；os-arch 与 os 两级同时存在时按文档 warn
  （"两个都匹配，只用了 1"）。安装结果不再取 `postInstall[0]`，
  而是取**匹配到的那一行**。
- **环境变量名对齐文档**：`DSH_MODPACK_*` → `DSHMODPACK_NAME` /
  `DSHMODPACK_VERSION` / `DSHMODPACK_ROOT`（原来没有 VERSION，多了一个
  文档没写的 DSH_VERSION）；脚本骨架注释同步。
- **`--modpack-root` CLI 参数**：执行与 dryRun 都把整合包根目录作为
  `--modpack-root <path>` 传给脚本（docs/v1-04 §5）。
- **取消即终止**：`spawn` 挂上工具执行的 `signal`，用户取消不再留下
  后台还在跑的脚本（docs/v1-04 §5.1）。

### Added

- **用户批准前置（docs/v1-04 §5 的第二道闸）**：`modpack_run_post_install`
  在 `confirm: true` 与 `allowPostInstall` 设置之外，还会通过
  `ctx.userQuestions.ask()` 现场问一次；选 Skip（或无回答）返回
  `cancelled: true` 并附手动运行提示，不 spawn。没有 userQuestions 服务的
  组合环境下退化为仅 confirm 闸（行为不变）。
- 回归测试：阶梯四级 + 歧义标记 + windows 扩展名；inspect 匹配行与
  "都不是本机的" 告警；dryRun 报告阶梯结果与 --modpack-root；拒绝不
  spawn、批准真执行。

## 0.3.8 — 2026-12-25 — 审计组①：六个静默失效修复

对照 t-a80d2ccb 审计逐条实施；每条都有回归测试钉住（test/run.mjs 74/74）。

### Fixed

- **vendorGit 全链路生效**：`resolvePluginSpec` 的 git 分支此前从不读
  `vendorGit`，打包层也从未传入——配置和参数写了也没用。现在 git 依赖在
  `vendorGit: true` 时归档安装目录（`entry.dir`，与 pin 指向同一份构建），
  `plugins.txt` 写 `./vendor/<name>-<version>.tar.gz`；默认仍保 URL
  （决策 D5）。参数覆盖配置，配置兜底参数——设置页写的值真正生效。
- **linkMode 配置兜底**：`modpack_pack` 此前只读 `args.linkMode`，设置页
  写入的 `linkMode` 被无视。现在 `args.linkMode ?? config.linkMode ?? 'auto'`；
  `vendor` 模式跳过 registry 探测并在结果里体现（links 为空）。
- **saveExact 传入安装器**：工具层一直有配置回退，但 installer 的 native
  路径硬编码 `exact: false`、foreign 路径从不传——设置写了也无效。两条
  路径现在都按 `options.saveExact` 走（registry.js 的契约本就支持）。
- **snapshotDays 配置兜底**：`modpack_install` 的快照清理此前只在显式传参
  时发生；现在无参数时按 `config.snapshotDays` 清理。
- **modpack_pack_metadata 从包文件计数并保留身份字段**：counts 此前读当前
  机器的 profile、configured/vendored/postInstall 硬编码 0，重生成会把平台
  列表收窄成打包机的单个平台。现在 plugins.txt/cordis-patch/vendor/post-install
  从包目录数出来；author/description/license/repo/version/platforms/
  linkResolutions/variables/createdAt 在未显式覆盖时保留，updatedAt 重写。
  新增可选 `variables` 参数（两处工具都有）。
- **uninstall 的 dryRun 真正零写入**：此前 dry run 也执行 takeSnapshot，
  留下一个用户从未要求的快照目录；返回值还引用不存在的路径。现在 dry run
  不建快照，nextSteps 说明「什么都没写」。

### Added

- 回归测试 4 条：git 依赖在 vendorGit 参数/配置下归档且默认保 URL；配置的
  linkMode 在无参数时决策（vendor 跳过探测）；pack_metadata 计数与身份保留；
  uninstall dryRun 零写入。

## 0.3.7 — 2026-12-25 — DSH 0.4.0 适配：engines.dsh 更新为实测范围

- `engines.dsh` 从 `>=0.2.3-0 <0.3.0` 更新为 `>=0.2.3-0 <0.3.0-0 || >=0.4.0-alpha.1 <0.5.0-0`。DSH 启动检查用 `semver.satisfies(version, range, { includePrerelease: true })`（app-boot `plugin-compatibility.ts:52`）；0.3.x 从未实测，显式排除。
- 0.4.0-alpha.1 静态排查全过：无旧式 `ctx.on/once`（仅子进程事件）、无 `agent/request-error` 监听、不使用 workflow/Ralph/子代理后台派遣/`ctx.storage`、4 个工具的 `output:{schema,render}` 与 0.4.0 `ToolDefinition` 契约一致、路由 `kind:'exact'` 契约未变（webserver types:96 仍文档化）、注入服务 `tools`/`skills`/`webServer`/`systemPrompt` 与 `profileContext`/`pluginManager` 在 0.4.0 全部存续、`configForms` 存在、client.js 仅 `require('react')`、bundle patch 无 config 块（defaults 与 schema 同源，严格配置校验不拒绝）。
- 回归防线：`test/run.mjs` 新增两条 engines 测试，用与宿主相同的 satisfies 调用（semver devDependency，仅测试用）断言 0.2.x/0.4.0 通过、0.3.x 与 0.5.0-0 拒绝（70/70）。
- v3 存储迁移不涉及本插件：不使用 `ctx.storage`，打包/安装产物全部是显式文件路径；无数据转换、无不可逆点。动态验证（重启加载→清单→配置写入→重启恢复）随重启窗口执行。

## 0.3.6 — 2026-12-24

- finalize: a plain https tarball-URL row (a plugin installed from a release URL) no longer reports `unparsable-spec`; file-shaped specs dedup on the spec itself, same rule as vendor rows.

## 0.3.5 — 2026-12-23

### Fixed

- A re-pack no longer leaves stale tarballs in `vendor/`: after the backup, any
  `*.tar.gz` the new `plugins.txt` does not reference is removed
  (`stale-vendor-removed` warning). Caught on a real re-pack of the web
  profile, where three superseded tarballs from earlier runs survived.
- The generated pack README now states what a pack does not contain (user
  data, `~/.mnemon`, session history — never archived), and only mentions
  `post-install/` when the pack actually ships one; the unconditional pointer
  made a reader believe the pack's post-install was "a skeleton".

## 0.3.4 — 2026-12-22

### Fixed

- **`modpack_finalize` and `modpack_inspect` disagreed about the same
  `plugins.txt`.** finalize validated lines with its own lazy regex
  (`/^(.+?)\s+#\s*(.*)$/`) and flagged any whitespace in the spec as
  `spec-has-space`, while the shared parser (`lib/plugins-txt.js`, decision H3)
  deliberately accepts a multi-comparator range — `pkg@>=1.0.0 <2.0.0` is one
  argv for npm, the packer writes it, and DSH's own engines ranges share the
  shape. The black-box acceptance hit the split verdict: 7 lines flagged as
  `spec-has-space` by finalize, `ok: true` from inspect on the same file.
  finalize now validates through the shared parser; whitespace stays an error
  only for non-registry shapes (path / git / tarball), where it means the line
  was mis-split rather than written. `finalizeCheck` on the real acceptance
  pack (`/home/liziyu352/dsh-pack-handoff`) went from 7 errors to none.
  docs/v1-02 §4/§6 updated to the shipped grammar.

## 0.3.3 — 2026-12-22

### Fixed

- **`modpack_pack` died with `cannot get property "pluginManager" without inject` on
  the running Host.** Cordis resolves the property form by walking up the fiber
  tree only (`locate()`, `vendor/cordis/src/reflect.ts`); the plugin-manager bundle
  and this plugin are SIBLING fibers under the loader, so the walk cannot see
  the service and the proxy trap THROWS instead of returning undefined —
  reproduced against the vendored cordis. 0.3.2's `serviceOf` probed the
  property first, so the throw escaped before the `ctx.get()` fallback ran and
  surfaced as `reason: internal` at tool-call time. The probe now tolerates the
  throw and falls through to the root reflect store: strict `ctx.get(name)`
  first, loose `ctx.get(name, false)` as a last resort (the latter also covers a
  provider that is still starting or mid-dispose). Verified end-to-end against
  the real vendored cordis with a sibling-fiber topology; guarded by a test
  whose proxy mock is first shown to throw like the real trap.

## 0.3.2 — 2026-12-22

### Fixed

- **`ops-ptc` sessions could not see the tools.** That preset's surface lock in
  `dsh-ops` hides third-party host tools from the model until each one appears
  in a v2 tool catalog; the plugin now writes its own
  `$DSH_HOME/catalogs/dsh-modpack.json` (15 `kind: host` entries) and, only when
  `dsh-ops`'s `ops-ptc.toolIndexFile` is still unset, points that key at the
  file through `settings.update`. An existing value is never overwritten.

### Added

- The `opsCatalog` setting (default on) that turns the catalog integration off.
- `docs/v1-08-tools-skill.md` §8 and hack H13 in `docs/v1-09-plan.md`.

## 0.3.1 — 2026-12-05

### Fixed

- **No Host service reached the tools.** `lib/index.js` handed the tools
  `{ ...ctx }`, but cordis serves services through a Proxy trap and prototype
  accessors — never as own enumerable properties — so the spread carried none of
  them. `hasPluginManager` answered `false` on a Host that was running and
  serving, and every symptom was silent: version lookups degraded to
  `^<installed>` with a "registry unavailable" note, `modpack_registries`
  reported `plugin manager unavailable`, and an install into the *running*
  profile failed at `inspect` because the Host's plugin manager was what would
  have done it. (An install into a *different* profile was unaffected — that path
  drives `pnpm` directly and only needs `profileContext`, which `serviceOf` was
  already reading correctly.) Services are now reachable objects with getters
  that re-read `ctx.get(name)` on every access, which also keeps a
  late-composing service live. Guarded by a test that first proves a spread
  loses the service, then proves the getter shape reaches the tool.

## 0.3.0 — 2026-12-05

A `link:` dependency is no longer treated as "a directory, therefore archive it".
The packer now asks the registry, and writes a published version when — and only
when — it can prove the local copy is that release. See `docs/v1-10-link-plugins.md`
for the design and the upstream facts this rests on.

### Added

- **`linkMode`** setting and `modpack_pack` argument: `auto` (default) decides per
  plugin, `vendor` never asks the registry at all. Exposed on the settings page.
- **`lib/link-resolve.js`** — `gitState()` / `probePublished()` / `decideLink()`.
  The decision needs two independent proofs: the registry's `gitHead` for the
  published version, and the local `git HEAD` plus a clean `git status`. A
  version number alone proves nothing, which is why the earlier
  "`link:` → always vendor" rule was safe but wasteful, and "`link:` → trust the
  local `package.json` version" would have been wrong.
- **`linkResolutions`** in `metadata.json` and in the `modpack_pack` result: one
  row per local dependency with the decision and the reason. A tarball cannot
  say what is inside it, so this is the only record a reader has.
- **Credential guards for vendoring** (`docs/v1-10 §3.1`, §5.3). Vendoring is a
  blacklist; `npm publish` is a whitelist, and a `link:` dependency is a whole
  development directory. Two checks, both report-only:
  - name-based: `.env*`, `.npmrc`, `.yarnrc*`, `.pnpmfile.cjs`, `.git-credentials`,
    `.netrc`, `id_rsa`/`id_ed25519`/…, `*.pem|key|p12|pfx|jks|keystore`, `*.url`
    (a generated launcher URL carries a session token), `secrets*.{yml,json,toml}`,
    `credentials.*`. A hit is **skipped and warned**, never silently dropped.
  - content-based: `looksSecretInText()` scans text files for an unanchored token
    shape. A hit is **warned and left intact** — rewriting a plugin's source could
    break it, and a silently altered file is worse than a reported one.

### Fixed

- **The version list was read as an array; it is an object.**
  `PluginVersionList` is `{status:'listed'|'refused', …}` (types.ts), so every
  lookup yielded an empty Map and every range silently degraded to
  `^<installed>`. Ranges now come from the registry when it answers.
- **The installed version was missing from the version list.** `listVersions`
  only reports versions *newer* than the installed one (`newerVersions` filters
  `semver.gt`), so a range computed from it alone excluded the version the pack
  was actually tested on — installed 0.5.0 with 0.5.1 published produced
  `^0.5.1`. The installed version is put back before the range is computed.
- **`modpack_finalize` rejected a correct pack.** The duplicate-plugin check
  keyed on `packageNameOf(spec)`, which is `null` for every
  `./vendor/*.tar.gz` row, so all vendor rows collided and a pack failed its own
  validation. Vendor rows are keyed on the spec instead.
- **Vendored tarballs were not reproducible.** Every member carried
  `Date.now()`, so the same source packed to different bytes on every run. All
  members are stamped with `499162500` (1985-07-01Z, npm's own constant), making
  the tarball's sha256 usable as an identity.
- **`path too long` no longer fires on a long but valid path.** (carried over)

## 0.2.0 — 2026-12-04

The settings page is rebuilt against the `settings.section` contract. Nothing about
packing or installing changed; the tool surface is identical.

### Fixed — the page could never have appeared

- **The schema was built one tick too late.** `Config` was assigned inside an
  `await`ed import, but the loader reads `entry.fiber.runtime.Config` the moment
  `apply()` returns (`packages/settings/settings/src/index.ts:427`). An async build
  therefore always arrived after the Host had decided this entry declared no
  schema, and the settings page silently never existed. `lib/schema.js` now
  resolves schemastery with `createRequire().resolve()` — synchronous — anchored
  at the install anchor and then the profile directory.
- **The client required host packages.** `client.js` asked its factory `require`
  for `@deepseek-ai/dsh-client-ui-primitives` and `@deepseek-ai/dsh-client-store`.
  A client bundle's `require` whitelist is exactly `react`; anything else throws
  and the whole bundle fails to apply, which is invisible until someone opens the
  page. The page is now hand-built with `h`, self-drawn switches, a native
  `<select>` and its own styles.

### Changed — a page instead of a collapsed row

- Registered under `settings.section` (its own entry in the settings navigation)
  rather than `settings.general.item`. Five settings do not belong in a row that
  folds away.
- The page shows live runtime facts — profile, DSH version, platform, plugin
  count — read from `GET /api/dsh-modpack/status`. The browser has no
  `profileContext`; those facts exist only on the Host, so the route is
  `auth: 'required'` and answers from what the Host already knows.
- `/api/dsh-modpack/preview` is now `/api/dsh-modpack/status` and takes the same
  facts the page renders. `/api/dsh-modpack/report` is unchanged.
- `form.set()`'s three outcomes are reported separately: acceptance, a Host
  refusal (`false`), and a transport failure (rejection). Collapsing them would
  report a refused write as saved.
- The locale dictionaries moved from `client.js`'s old `LOCALE` constant into the
  same file's `zh`/`en` objects, and `locale/*.json` now carries only the `meta`
  block the Host reads for plugin display text — the two used to duplicate each
  other, and only `meta` is ever read from disk
  (`packages/boot/app-boot/src/package-meta.ts:120`).

### Added — proof

- `test/settings.test.mjs`: nine headless tests that load the real `client.js`
  through a `__ModuleLoader__` shim and render it with `react-dom/server`. They
  assert the id equals the package name, that `require` was asked for `react`
  only, that `configForms.get()` used the entry id from `cordis.patch.yml`, that
  both locales render without a React warning, that a switch reflects its value,
  and that the unavailable / no-form / read-only branches each behave.
  `npm test` now runs both suites.

## 0.1.1 — 2026-12-03

### Fixed — names

- A git spec's name is now derived from its repository, so no line in `plugins.txt` is
  nameless. `packageNameOf('git+https://…/dsh-thing.git#abc')` returns `dsh-thing`.
- That derived name is only a **candidate**: `github.com/lhh010/dsh-file-trace` publishes
  itself as `@dsh-external/dsh-file-trace`, so the installer now matches on the spec
  string the package manager wrote rather than trusting the URL's basename. Without this,
  the profile gained a phantom dependency beside the real one, and the verify step at the
  end of the install rolled the whole thing back.
- A vendored tarball's package name is read out of `package/package.json` inside the
  archive. A file name is not a package name, and guessing one left a literal `"null"`
  key in `package.json` — a key nothing could ever look up.
- `setDependency` and `addBundle` now refuse a null or empty name instead of writing it.

### Fixed — the profile's patch file

- Appending to a fresh profile dropped the `[]` placeholder. A new profile's
  `cordis.patch.yml` is the flow scalar `[]`, and appending below it produced two root
  nodes: the parser kept the last entry and silently discarded the rest. Every config
  entry after the first was lost. Now the placeholder line is removed on first append and
  the surrounding comments are kept.

### Fixed — archived bytes

- `vendor/` tarballs no longer carry a ustar member with an empty name (GNU tar rewrites
  that to `.` and warns).
- **Symlinks are resolved before archiving.** A `link:` dependency is often a repository
  whose files point around; pnpm installs it as a symlink and everything works, so the
  links were invisible to the packer until the pack was installed elsewhere and the tarball
  had no such files in it. A link that stays inside the package is replaced by the bytes of
  its target; one that escapes the package is skipped with a warning naming the file, because
  archiving it would leak a file the package does not own and skipping silently would produce
  a pack that looks complete. `isInside` resolves both sides before comparing: the parent is
  frequently a symlink itself, and an unresolved comparison reports every file as outside.

### Fixed — a reinstall no longer wipes a filled-in secret

A pack ships every redacted key as `""` because it had nothing to ship. Installing
that entry over a profile whose patch already holds a typed password overwrote it
with the blank — the file still looked right and the credential was gone. For a key
the pack redacted, an existing non-blank value in the target profile now wins, and
the install says which keys it kept. Every other key still lands exactly as the pack
says, or an install would leave a config matching neither side, and a blank existing
value counts as not filled in so a reinstall stays byte-identical.

### Added — settings page

- Five defaults are editable under Settings → General: `vendorGit`, `redact`, `saveExact`,
  `allowPostInstall`, `snapshotDays`. The row also shows what the current profile would pack
  (plugin count, vendor count, config fragments) by asking `GET /api/dsh-modpack/preview`.
- **The schema is built in `apply()`, not at module load.** A `link:`-installed plugin is
  resolved by Node through its real path, so `import('@deepseek-ai/schemastery')` searches
  beside the sources and their ancestors and never finds the copy the profile linked. The
  reference plugins work around that by keeping a second copy of schemastery in their own
  directory, which pins a version that then drifts. Here `Config` is a live binding assigned
  once the profile directory is known; the settings service re-reads `entry.fiber.runtime.Config`
  on every `describe()`, so the assignment is visible without a remount. If schemastery cannot
  be resolved the plugin runs on its built-in defaults and the row stays hidden — a missing
  schema costs the settings page, nothing else.

## 0.1.0 — 2026-12-03

First release.

### Packing

- `modpack_pack` turns the running profile into a modpack repository: `metadata.json`, `plugins.txt`,
  `cordis-patch/`, `vendor/`, README and `.gitignore`.
- Third-party bundles are collected from both `dependencies` and `dsh.profile.bundles`; the two
  `@deepseek-ai/` bundles DSH itself provides (`dsh-base`, `dsh-web-app`) are excluded, and the
  experimental bundles are kept (deleting a pack's terminal bundle does not reproduce that profile).
- Config fragments are attributed to the bundle that **declares** each entry, resolved by reading every
  bundle patch (`dsh.bundle.patch` may be a list). Entries no bundle declares go to `_profile.yml`.
- Only entries the profile actually overrides are exported — never a bundle's defaults merged in, which
  would freeze one plugin version's defaults into the pack.
- Secrets are blanked to `""` by default, by key name and by value shape, and listed in the file header.
- `git+…` dependencies keep their URL (the commit is the lock); `--vendor-git` archives them instead.
- `file:`/`link:` dependencies are archived into `vendor/` and rewritten to relative tarball specs.

### Installing

- `modpack_inspect`, `modpack_plan_install`, `modpack_install`, `modpack_uninstall`.
- Installs into the running profile go through `ctx.pluginManager`; installs into another profile run
  `pnpm` in that directory, because the plugin manager is structurally bound to the profile DSH
  started with.
- Every install snapshots `package.json`, `pnpm-lock.yaml`, `cordis.patch.yml` and
  `dsh.profile-compatibility.json` first, and restores them on failure.
- A partially built or version-incompatible pack is refused at plan time, before any write.
- `modpack_init_profile` creates a profile directory that does not exist yet.

### Configuration

- Settings → General → Modpack: vendor-git, redaction mode, save-exact, post-install permission,
  snapshot retention. Changes apply to the next tool call without a restart.
- A read-only preview endpoint (`/api/dsh-modpack/preview`) shows what the current profile would pack.

### Skill

- `dsh-modpack` skill registered through `ctx.skills.register()`, so it appears wherever skills are
  read from in the running installation.

### Known limits

- The YAML reader covers what profile patches contain: mappings, sequences, plain/quoted/folded/literal
  scalars, flow collections, comments and `!!js` expressions. Anchors, aliases and other tags raise
  rather than guessing, and a file containing them is reported instead of silently half-read.
- The tar writer emits ustar and refuses a path that cannot be split across `name`/`prefix` rather than
  writing a truncated one.
- v1 has no in-editor UI for a pack; the tools write files and report paths.
- **HACK H10**: the config schema resolves schemastery from the installation by
  reading `process.argv[1]` when `DSH_INSTALL_DIR` does not name one. It has to happen at
  module scope — cordis snapshots `plugin.Config` before `apply` runs — so the
  authoritative `profileContext.installAnchor` is not available yet. The fallback can only
  affect whether the settings page appears; it never changes what a tool does.
