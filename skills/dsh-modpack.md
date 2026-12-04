---
name: dsh-modpack
description: Package this DSH profile's plugins and configuration into a "modpack" git repository, or install such a package into a profile. Use when the user wants to export, back up, share or reproduce a whole DSH environment.
---

# dsh-modpack

A **modpack** is a git repository containing a plugin list, the plugin
configuration, and platform-specific post-install scripts. Installing one
replays that environment into a profile.

## Packing

Packing only writes into the modpack directory. It never changes the profile.

1. `modpack_pack root=<dir> name=<pack-name>` — creates the directory, works out
   the plugin list, writes `metadata.json` + `plugins.txt`, exports
   `cordis-patch/`, and writes `README.md`. This one call is usually enough.
2. Look at what it reports. `warnings` is where the interesting things are:
   - a plugin whose registry entry could not be asked is pinned to `^<installed>`;
   - a git plugin is kept as a URL (the default) — say so, because the reader
     needs that repository to still exist;
   - a local directory plugin was archived into `vendor/`;
   - a configuration value was blanked because it looked like a secret.
3. `modpack_finalize root=<dir>` — the self-check. Run it before telling the user
   the pack is ready.

If the user asks for a different default (archive git plugins, redact more or
less, pin exact versions), pass `vendorGit` / `linkMode` / `redact` /
`saveExact` to `modpack_pack` on that call, or change the defaults from the
Modpack settings page.

**A local directory plugin (`link:`) is decided per plugin.** With
`linkMode: 'auto'` the packer asks the registry and writes a published version
only when it can prove the local copy is that release — same git commit, clean
worktree. Otherwise it archives the directory into `vendor/`. The result names
each plugin under `links`; tell the user which ones were archived and why, since
an archived directory is the author's working tree, not a release.

### Do not read the configuration back

`cordis-patch/` can be tens of kilobytes. **Do not read it unless a specific
question requires one file.**

- "what configuration is in the pack?" → `modpack_summarize_configs` (counts and
  ids, no values)
- "what is this plugin actually configured to do?" → `modpack_effective_config`
- "is my API key in there?" → `modpack_summarize_configs`; it lists blanked keys

## Installing

1. `modpack_inspect root=<dir>` — validates the pack and summarises it.
2. `modpack_plan_install root=<dir> profile=<name>` — compares it with the
   profile. Read `conflicts` and `actions`; this is the step that answers "what
   will happen to my machine".
3. **If `conflicts` is not empty, stop and ask the user.** Never pick a
   resolution yourself. The options, and what each one costs:
   - `backup` — change the listed plugins to the versions the pack wants.
     Every other plugin is untouched. Say which versions are moving.
   - a different `profile` — install into its own profile instead, so the
     current environment is not touched at all.
   - cancel — nothing is written.
4. `modpack_install root=<dir> resolution=<choice>` — snapshots first, then
   installs, merges configuration, re-plans to verify, and rolls everything back
   if any step fails.
5. Pass `nextSteps` on to the user **verbatim**. It names the blanked
   configuration values, says whether a restart is needed, and says where the
   snapshot is.

## Post-install scripts

A pack may contain `post-install/install-<os>-<arch>.sh` (or `.ps1`). It is
**never run as part of an install**.

Before running one: read it, show it to the user, and get an explicit yes. Then
`modpack_run_post_install root=<dir> confirm=true`. If the user has not seen the
script's contents, do not run it.

## Rules

- Never `git commit` or `git push` a modpack; the user decides when that happens.
- Never edit a profile by hand as a shortcut around `modpack_install` — the
  snapshot and rollback that make it safe would be skipped.
- Never print configuration values back into the conversation when the pack was
  packed with `redact: 'none'`; that mode exists for private packs only.
- When `modpack_install` reports `needsResolution`, nothing was written. It is
  asking a question, not reporting a failure.
