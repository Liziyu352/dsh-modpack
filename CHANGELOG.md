# Changelog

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
