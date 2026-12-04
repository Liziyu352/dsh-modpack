# dsh-modpack

Package a DeepSeek Harness profile into a portable, reviewable **modpack** repository — and install one into another profile.

A modpack is a git repository you can read. It is not a tarball of `node_modules`: it holds a plugin
list, the configuration you actually changed, and the metadata that says which DSH the pack was built
against. Everything else is reinstalled on the other side.

```
profile  ──pack──▶  modpack repository  ──install──▶  profile
                      │
   metadata.json      │  identity + DSH compatibility + platforms
   plugins.txt        │  what to install (SemVer range + exact version pin)
   cordis-patch/*.yml │  how to configure it (secrets blanked)
   post-install/*.sh  │  what is needed beyond plugins (per platform, never auto-run)
   vendor/*.tar.gz    │  plugins that are not on a registry
```

## Install

```sh
dsh plugin --profile web add dsh-modpack
```

Then restart DSH. Two things appear: a **Modpack** page under Settings, and a `dsh-modpack`
skill the model loads when a task mentions packing or installing an environment.

## Use

Ask the model, or call the tools directly:

| You want | Tool |
|---|---|
| Pack the running profile | `modpack_pack` |
| See what would be packed | `modpack_inspect_plugins` |
| Read the config summary without contents | `modpack_summarize_configs` |
| See one plugin's effective config | `modpack_effective_config` |
| Check a pack against this machine | `modpack_inspect` |
| Preview an install | `modpack_plan_install` |
| Install it | `modpack_install` |
| Undo an install | `modpack_uninstall` |
| List/restore snapshots | `modpack_snapshots` |
| Create a profile from scratch | `modpack_init_profile` |

A pack is a directory or a git URL:

```
modpack_inspect  { root: "~/packs/my-env" }
modpack_install  { root: "https://github.com/you/my-env" }
```

## Safety

- **Reading a profile is read-only.** The packer never writes to the profile it inspects.
- **Installing takes a snapshot first** and rolls back to it if anything fails, including
  `node_modules` when the target is not the profile DSH is running in.
- **Secrets are blanked by default.** Keys named like credentials, and values shaped like them, are
  written as `""` and listed in the file header. `redact: "none"` exists and is a deliberate choice.
- **post-install scripts never run on their own.** An install reports them; running one is a separate
  call with its own confirmation.
- **A conflicting plugin is never resolved silently.** Three options are offered and the install stops.

## Settings

Settings → **Modpack** (a page of its own, next to Appearance and the plugin list):

| Setting | Default | Meaning |
|---|---|---|
| Vendor git plugins | off | Archive `git+…` dependencies as tarballs instead of keeping the URL |
| Local directory plugins | auto | `auto` writes a published version when the local copy is provably that release, `vendor` always archives |
| Redaction | auto | `auto` detects, `all` blanks every key that looks like a secret, `none` writes everything |
| Save exact versions | off | Write `1.2.3` instead of `^1.2.3` into `package.json` on install |
| Allow post-install | on | Whether `modpack_run_post_install` may run after confirming |
| Snapshot retention | 30 | Days before old snapshots are pruned |

The page also shows what the running profile would pack (plugin count, DSH
version, platform), fetched from `GET /api/dsh-modpack/status` — the browser has
no `profileContext`, so those facts only exist on the Host.

The six fields are declared in `lib/schema.js` and every one carries
`.volatile()`, which is what makes them editable without restarting the plugin.
`Config` is a live binding filled at **module load**, not inside `apply()`: the
loader copies `plugin.Config` into `runtime.Config` when it registers the plugin
(`vendor/cordis/src/registry.ts:326`), which happens before `apply()` is called.
A schema assigned even synchronously inside `apply()` would arrive one step too
late, and the page would silently never appear.

## Docs

`docs/v1-*` holds the design. Start at [`docs/v1-00-overview.md`](docs/v1-00-overview.md); the
decisions and their reasoning are in §3 there.

## License

MIT
