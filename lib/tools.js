/**
 * Agent tools.
 *
 * The rule that shaped this file: a model must be able to go from "package this
 * profile" to a reviewable repository without ever guessing a field name, and
 * from "install this pack" to a working profile without ever destroying one.
 * So every tool validates loudly, packing is one call by default, and the
 * installer's read-only half (`inspect`, `plan`) is separate from its writing
 * half (`install`) so a conflict is reported before anything moves.
 *
 * Nothing here throws to the caller. Failures come back as
 * `{ ok: false, reason, error }` so one bad call never derails a turn.
 */
import { join } from 'node:path'
import { readdirSync, readFileSync } from 'node:fs'

import { ModpackError, REASONS } from './errors.js'
import {
  applyModpack, initProfileDirectory, inspectModpack, planInstall, pruneSnapshots,
  runPostInstall, uninstallModpack,
} from './installer.js'
import {
  backupExisting, buildMetadata, checkTarget, exportPatchFragments, finalizeCheck, localCandidates, orderPluginRows,
  platformOf, planPlugins,
  postInstallName, postInstallSkeleton, registryCandidates, resolvePluginSpec, specForDisplay, vendorDirectory,
  summarizeFragments, writeModpack,
} from './packer.js'
import { bundleEntryOwners, effectiveConfigOf } from './config-merge.js'
import { parse as parsePluginsTxt } from './plugins-txt.js'
import { listSnapshots } from './profile-writer.js'
import { ensureDir, isDirectory, nowIso, readJsonMaybe, readTextOrEmpty, writeAtomic as writeFileAtomic } from './fsx.js'
import { detectDshVersion, isProfileDirectory, readInstalledManifest } from './profile.js'
import { fetchVersionIndex, listRegistries } from './registry.js'
import { resolveLinks } from './link-resolve.js'

/** @param {string} text */
function textBlock(text) {
  return [{ type: 'text', text }]
}

/**
 * Validate the `variables` tool argument into `metadata.variables` shape:
 * a plain object whose values are all strings. Anything else is refused at
 * the tool boundary so a pack never ships metadata its own validator (and
 * the installer's `DSHMODPACK_*` exporter, docs/v1-04 §5) would reject.
 * @returns the validated object, or `undefined` when nothing was passed.
 */
function readVariablesArg(variables) {
  if (variables === undefined || variables === null) return undefined
  if (typeof variables !== 'object' || Array.isArray(variables)) {
    throw new ModpackError(REASONS.badMetadata, 'variables must be an object of string values')
  }
  for (const [key, value] of Object.entries(variables)) {
    if (typeof value !== 'string') {
      throw new ModpackError(REASONS.badMetadata, `variables.${key} must be a string, got ${typeof value}`)
    }
  }
  return variables
}

/**
 * Count matching entries of one pack subdirectory, or 0 when it is absent.
 * The sibling of `countPostInstall` for the cordis-patch/ and vendor/
 * counters that `modpack_pack_metadata` derives from the pack's own files.
 */
function countFiles(dir, keep) {
  if (!isDirectory(dir)) return 0
  try {
    return readdirSync(dir).filter((name) => !name.startsWith('.') && keep(name)).length
  } catch {
    return 0
  }
}

/**
 * How many post-install scripts a pack directory actually ships
 * (docs/v1-04 §3). A fresh pack has none — the author adds one with
 * `modpack_write_post_install`; a re-pack keeps the directory the author
 * filled in, so the count reflects reality instead of a hardcoded zero
 * (audit #35 ①).
 */
function countPostInstall(root) {
  const dir = join(root, 'post-install')
  if (!isDirectory(dir)) return 0
  try {
    return readdirSync(dir).filter((name) => !name.startsWith('.')).length
  } catch {
    return 0
  }
}

/** Wrap a thrown error into the `{ok:false}` answer tools return. */
async function attempt(run) {
  try {
    return { ok: true, value: await run() }
  } catch (error) {
    return {
      ok: false,
      reason: error?.reason ?? REASONS.internal,
      error: error?.message ?? String(error),
      ...(error?.extra && typeof error.extra === 'object' ? error.extra : {}),
    }
  }
}

/** Shared schema fragment: an object whose exact keys depend on the report. */
const OPEN = { type: 'object', additionalProperties: true }

/** The plugin list schema, reused by several tools. */
const PLUGIN_ROW = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    spec: { type: 'string' },
    pin: { type: 'string' },
    kind: { type: 'string' },
  },
  additionalProperties: true,
}

/**
 * Build the tool definitions.
 *
 * @param context - the plugin context, carrying `profileContext` and (when the
 * composition has it) `pluginManager`.
 * @param config - the resolved plugin configuration (see `lib/defaults.js`).
 * @param options - `{ logger }`.
 */
export function createTools(context, config, options = {}) {
  const logger = options.logger

  /**
   * Read a host service the same way lib/index.js does: property access
   * first, then the context's own `get` — the two shapes a Cordis context
   * actually presents.
   */
  const serviceOf = (name) => {
    const direct = context?.[name]
    if (direct !== undefined && direct !== null) return direct
    return typeof context?.get === 'function' ? context.get(name) : undefined
  }

  /** The profile this plugin runs in. */
  const here = () => {
    const info = context.profileContext
    if (info === undefined || typeof info.dir !== 'string') {
      throw new ModpackError(
        REASONS.missingProfile,
        'this composition has no profileContext service, so no profile can be located',
      )
    }
    const anchor = typeof info.installAnchor === 'string' ? info.installAnchor : undefined
    // `profileContext` carries no version, so it is read from the installation.
    // Without the anchor the walk from the profile finds nothing (the source
    // checkout keeps `dsh-app-boot` under `apps/cli/`), and every pack would
    // claim an unknown DSH version.
    const dshVersion = typeof info.version === 'string' && info.version !== ''
      ? info.version
      : (detectDshVersion(info.dir, undefined, { anchor }) ?? undefined)
    return {
      name: typeof info.name === 'string' && info.name !== '' ? info.name : 'default',
      dir: info.dir,
      anchor,
      dshVersion,
      home: typeof info.home === 'string' ? info.home : undefined,
    }
  }

  /** Resolve which profile a call targets. `profileDir` wins over `profile`. */
  const target = (args) => {
    const info = context.profileContext
    // An explicit target is read the same way the current profile is: the DSH
    // version comes from the installation, not from the target's own files,
    // because a profile does not carry one.
    const current = here()
    if (typeof args.profileDir === 'string' && args.profileDir !== '') {
      return {
        name: args.profileDir.split('/').filter(Boolean).pop() ?? 'profile',
        dir: args.profileDir,
        anchor: current.anchor,
        dshVersion: current.dshVersion,
      }
    }
    if (typeof args.profile === 'string' && args.profile !== '' && typeof info?.home === 'string') {
      return {
        name: args.profile,
        dir: join(info.home, 'profiles', args.profile),
        anchor: current.anchor,
        dshVersion: current.dshVersion,
      }
    }
    return { name: current.name, dir: current.dir, anchor: current.anchor, dshVersion: current.dshVersion }
  }

  /**
   * The registry pnpm would use in this profile, or undefined.
   *
   * `PluginRegistries.resolved` is read from the profile by the Host running
   * pnpm's own config (`registries()` → `readProfileRegistry`). Passing it to
   * `pnpm view` keeps the question and the install pointing at the same place;
   * undefined lets pnpm use whatever the profile says, which is the same answer
   * one indirection later.
   */
  const profileRegistry = async () => {
    const outcome = await listRegistries(context)
    if (outcome.ok !== true) return undefined
    const resolved = outcome.value?.resolved
    return typeof resolved === 'string' && resolved !== '' ? resolved : undefined
  }

  const definitions = [
    // ---------------------------------------------------------------- packing
    {
      name: 'modpack_pack',
      description:
        '把当前 profile 的插件与配置打包成一个整合包目录（git 仓库形态）：写 metadata.json、plugins.txt、cordis-patch/、README.md，把本地目录插件归入 vendor/。只写目标目录，绝不改当前 profile。',
      parameters: {
        type: 'object',
        properties: {
          root: { type: 'string', description: '整合包目录的绝对路径；不存在会创建，已存在的同名整合包会先备份' },
          name: { type: 'string', description: '整合包名（小写字母数字 . _ -，最长 64）；省略则用目录名' },
          description: { type: 'string', description: '一句话说明这个环境是干什么的' },
          author: { type: 'string', description: '作者名；省略则用 git user.name，再退到系统用户名' },
          version: { type: 'string', description: '整合包版本（SemVer）；默认 1.0.0' },
          license: { type: 'string', description: 'SPDX 标识；省略则不写' },
          repo: { type: 'string', description: '这个整合包将来会推到的仓库地址；省略则不写' },
          vendorGit: { type: 'boolean', description: '是否把 git 源插件也打成 tarball（默认 false：保留 URL 与 commit）' },
          redact: { type: 'string', enum: ['auto', 'all', 'none'], description: '脱敏模式。auto（默认）按键名词段与值形状脱敏；all 更狠，键名里出现敏感词就脱（tokenRefreshInterval 这类也会被清）；none 关掉按键名规则，只留值形状兜底' },
          variables: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: '读者安装时要提供的变量（metadata.variables）；安装器会把每一项导出成 DSHMODPACK_* 环境变量',
          },
          includeDshBundles: { type: 'boolean', description: '为 true 时把 DSH 自带的 experimental bundle 也算作第三方插件（默认 false）' },
          linkMode: {
            type: 'string',
            enum: ['auto', 'vendor'],
            description: 'link:/file: 依赖怎么处理。auto（默认）= 只有能证明本地副本就是已发布版本时才写成 registry spec（git HEAD == 发布 gitHead 且工作树干净），否则打成 vendor tarball；vendor = 一律打 tarball，完全不问 registry',
          },
        },
        required: ['root'],
        additionalProperties: false,
      },
      timeoutMs: 600_000,
      isConcurrencySafe: () => false,
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            root: { type: 'string' },
            name: { type: 'string' },
            plugins: { type: 'number' },
            configs: { type: 'number' },
            vendored: { type: 'number' },
            links: { type: 'array', items: OPEN },
            warnings: { type: 'array', items: { type: 'string' } },
            written: { type: 'array', items: { type: 'string' } },
          },
          additionalProperties: true,
        },
        render: (_args, value) => {
          if (value.ok !== true) return textBlock(`打包失败：${value.error ?? value.reason}`)
          const lines = [
            `整合包已写到 \`${value.root}\`（${value.name}）。`,
            '',
            `- 插件 ${value.plugins} 个`,
            `- 配置文件 ${value.configs} 个`,
            `- vendor/ 下 ${value.vendored} 个 tarball`,
            `- 共写出 ${(value.written ?? []).length} 个文件`,
          ]
          const links = value.links ?? []
          if (links.length > 0) {
            // The decision, not just the outcome: a reader comparing this pack
            // against what they got needs to know which plugins arrived as a
            // published release and which are the author's working tree.
            lines.push('', '本地目录插件（link:/file:）：')
            for (const row of links) {
              const from = row.remoteVersion === null ? '未发布' : `已发布 ${row.remoteVersion}`
              lines.push(`- \`${row.name}\` → ${row.decision === 'registry' ? '用 npm 版本' : '打 tarball'}（${from}）：${row.why}`)
            }
          }
          if ((value.warnings ?? []).length > 0) {
            lines.push('', '需要留意的：')
            for (const warning of value.warnings) lines.push(`- ${warning}`)
          }
          lines.push('', '下一步：`modpack_finalize` 做自检；确认无误后再决定是否 git commit / push。')
          return textBlock(lines.join('\n'))
        },
      },
      async execute(args) {
        const result = await attempt(async () => {
          const current = here()
          // The registry is asked BEFORE the packer runs so every range is
          // decided from published history rather than the one version that
          // happens to be installed here (docs/v1-06 §4.4). A registry that
          // cannot be reached degrades to `^<installed>` with a warning.
          const plan = planPlugins(current.dir, {
            anchor: current.anchor,
            q1ThirdPartyOnly: args.includeDshBundles !== true,
          })
          const index = await fetchVersionIndex(context, registryCandidates(plan.entries))
          // A local directory needs a second question: is the code in it the
          // published release, or this machine's working tree? The answer
          // decides between a registry spec and a vendored tarball
          // (docs/v1-10 §4.4). Skipped entirely when the author asked for
          // vendoring — then there is nothing to decide.
          // The setting backs the argument: the settings page writes
          // `linkMode`, and an explicit tool argument overrides it (audit
          // #35 ① — the setting existed but only the argument was read).
          const linkMode = args.linkMode ?? config.linkMode ?? 'auto'
          const links = linkMode === 'vendor'
            ? new Map()
            : await resolveLinks({
              entries: localCandidates(plan.entries),
              profileDir: current.dir,
              // The registry pnpm itself would use in this profile. Asking a
              // different one would compare the local copy against a package
              // the reader may not be able to fetch (`PluginRegistries.resolved`).
              registry: await profileRegistry(),
            })
          return packProfile({
            root: args.root,
            name: args.name,
            description: args.description,
            author: args.author,
            version: args.version,
            license: args.license,
            repo: args.repo,
            // Same precedence as linkMode: explicit argument overrides the
            // setting the settings page writes.
            vendorGit: args.vendorGit ?? config.vendorGit === true,
            redact: args.redact ?? config.redact,
            variables: readVariablesArg(args.variables),
            includeDshBundles: args.includeDshBundles === true,
            profileDir: current.dir,
            installAnchor: current.anchor,
            dshVersion: current.dshVersion,
            context,
            index,
            links,
          })
        })
        if (result.ok !== true) return { ok: false, ...result }
        return { ok: true, ...result.value }
      },
    },

    {
      name: 'modpack_finalize',
      description: '对一个整合包目录做自检：metadata / plugins.txt / cordis-patch / vendor / post-install 是否自洽。只读。',
      parameters: {
        type: 'object',
        properties: { root: { type: 'string', description: '整合包目录' } },
        required: ['root'],
        additionalProperties: false,
      },
      timeoutMs: 60_000,
      isConcurrencySafe: () => true,
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            root: { type: 'string' },
            errors: { type: 'array', items: OPEN },
            warnings: { type: 'array', items: OPEN },
          },
          additionalProperties: true,
        },
        render: (_args, value) => {
          if (value.ok !== true) {
            const lines = [`自检未通过：\`${value.root}\``, '']
            for (const row of value.errors ?? []) lines.push(`- ${row.code}：${row.path ?? ''} ${row.reason ?? ''}`)
            return textBlock(lines.join('\n'))
          }
          const lines = [`自检通过：\`${value.root}\``]
          if ((value.warnings ?? []).length > 0) {
            lines.push('', '提示：')
            for (const row of value.warnings) lines.push(`- ${row.code ?? ''} ${row.reason ?? row.path ?? ''}`)
          }
          return textBlock(lines.join('\n'))
        },
      },
      async execute(args) {
        const result = await attempt(async () => {
          const outcome = finalizeCheck(args.root)
          return { root: args.root, ...outcome }
        })
        if (result.ok !== true) return { ok: false, ...result }
        return { ok: result.value.errors.length === 0, ...result.value }
      },
    },

    {
      name: 'modpack_inspect_plugins',
      description: '列出整合包 plugins.txt 里的插件（spec、pin、种类），或反过来列出当前 profile 里的插件。只读。',
      parameters: {
        type: 'object',
        properties: {
          root: { type: 'string', description: '整合包目录；给了就读它' },
          profile: { type: 'boolean', description: '为 true 时读当前 profile 而不是整合包' },
        },
        additionalProperties: false,
      },
      timeoutMs: 60_000,
      isConcurrencySafe: () => true,
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            source: { type: 'string' },
            count: { type: 'number' },
            plugins: { type: 'array', items: PLUGIN_ROW },
          },
          additionalProperties: true,
        },
        render: (_args, value) => {
          if (value.ok !== true) return textBlock(`读取失败：${value.error ?? value.reason}`)
          const lines = [`${value.source}：${value.count} 个插件`, '']
          for (const row of value.plugins ?? []) {
            lines.push(`- \`${row.spec}\`${row.pin === '' ? '' : ` → ${row.pin}`}（${row.kind}）`)
          }
          return textBlock(lines.join('\n'))
        },
      },
      async execute(args) {
        const result = await attempt(async () => {
          if (typeof args.root === 'string' && args.root !== '') {
            const inspection = inspectModpack(args.root, {})
            if (inspection.metadata === null) {
              throw new ModpackError(REASONS.missingMetadata, inspection.errors.map((row) => row.reason ?? row.code).join('; '), {
                errors: inspection.errors,
              })
            }
            return {
              source: `整合包 ${args.root}`,
              count: inspection.plugins.length,
              plugins: inspection.plugins.map((row) => ({ name: row.name, spec: row.spec, pin: row.pin ?? '', kind: row.kind })),
            }
          }
          const current = here()
          const plan = planPlugins(current.dir, { anchor: current.anchor, q1ThirdPartyOnly: false })
          return {
            source: `profile ${current.name}`,
            count: plan.entries.length,
            plugins: plan.entries.map((row) => ({
              name: row.name,
              spec: specForDisplay(row),
              pin: row.version ?? '',
              kind: row.shape,
            })),
          }
        })
        if (result.ok !== true) return { ok: false, ...result }
        return { ok: true, ...result.value }
      },
    },

    {
      name: 'modpack_summarize_configs',
      description: '总结整合包里的配置：有几个文件、每个文件覆盖了哪些条目、哪些键被脱敏。只给统计与 id，不回传具体值。',
      parameters: {
        type: 'object',
        properties: { root: { type: 'string', description: '整合包目录' } },
        required: ['root'],
        additionalProperties: false,
      },
      timeoutMs: 60_000,
      isConcurrencySafe: () => true,
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            root: { type: 'string' },
            files: { type: 'number' },
            entries: { type: 'number' },
            byFile: { type: 'array', items: OPEN },
            redacted: { type: 'array', items: OPEN },
          },
          additionalProperties: true,
        },
        render: (_args, value) => {
          if (value.ok !== true) return textBlock(`读取失败：${value.error ?? value.reason}`)
          const lines = [`${value.files} 个配置文件、${value.entries} 个条目：`, '']
          for (const row of value.byFile ?? []) {
            lines.push(`- \`${row.file}\`：${(row.ids ?? []).join(', ') || '（无）'}`)
          }
          if ((value.redacted ?? []).length > 0) {
            lines.push('', '被脱敏的键（装好之后需要重新填）：')
            for (const row of value.redacted) lines.push(`- \`${row.file}\` → ${row.id}`)
          }
          return textBlock(lines.join('\n'))
        },
      },
      async execute(args) {
        const result = await attempt(async () => {
          const inspection = inspectModpack(args.root, {})
          const files = new Map()
          for (const row of inspection.configs) {
            if (typeof row.text === 'string') files.set(row.file, row.text)
          }
          const rows = summarizeFragments(files)
          const ids = rows.reduce((total, row) => total + row.entries, 0)
          return {
            root: args.root,
            files: rows.length,
            entries: ids,
            byFile: rows.map((row) => ({ file: row.file, entries: row.entries, ids: row.ids })),
            redacted: inspection.configs.flatMap((row) => (row.redacted ?? []).map((key) => ({ file: row.file, id: `${row.entryId}: ${key}` }))),
          }
        })
        if (result.ok !== true) return { ok: false, ...result }
        return { ok: true, ...result.value }
      },
    },

    {
      name: 'modpack_effective_config',
      description: '合并「bundle 自带默认 + profile 覆盖」后，给出某个 entry 实际生效的配置。只读。',
      parameters: {
        type: 'object',
        properties: {
          entry: { type: 'string', description: 'entry id（cordis.patch.yml 里 `- id:` 的那个）' },
          profile: { type: 'string', description: '要看哪个 profile；省略用当前 profile' },
          profileDir: { type: 'string', description: 'profile 的绝对路径；优先于 profile' },
        },
        required: ['entry'],
        additionalProperties: false,
      },
      timeoutMs: 60_000,
      isConcurrencySafe: () => true,
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            entry: { type: 'string' },
            found: { type: 'boolean' },
            config: OPEN,
            sources: { type: 'array', items: { type: 'string' } },
          },
          additionalProperties: true,
        },
        render: (_args, value) => {
          if (value.ok !== true) return textBlock(`读取失败：${value.error ?? value.reason}`)
          if (value.found !== true) return textBlock(`这个 profile 里没有 entry \`${value.entry}\`。`)
          return textBlock(`\`${value.entry}\` 的生效配置（来自 ${(value.sources ?? []).join(' + ')}）：\n\`\`\`json\n${JSON.stringify(value.config, null, 2)}\n\`\`\``)
        },
      },
      async execute(args) {
        const result = await attempt(async () => {
          const where = target(args)
          return effectiveConfigOf(where.dir, { entry: args.entry, installAnchor: context.profileContext?.installAnchor })
        })
        if (result.ok !== true) return { ok: false, ...result }
        return { ok: true, ...result.value }
      },
    },

    {
      name: 'modpack_pack_metadata',
      description: '只重新生成整合包的 metadata.json（版本、平台、DSH 版本区间、计数）。计数从整合包自己的文件里数；作者等字段省略时保留 metadata.json 原值。',
      parameters: {
        type: 'object',
        properties: {
          root: { type: 'string', description: '整合包目录' },
          name: { type: 'string', description: '整合包名' },
          version: { type: 'string', description: 'SemVer 版本' },
          description: { type: 'string', description: '一句话说明' },
          author: { type: 'string', description: '作者名；省略则保留 metadata.json 里已有的作者' },
          license: { type: 'string', description: 'SPDX 标识' },
          repo: { type: 'string', description: '仓库地址' },
          variables: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: '读者安装时要提供的变量；省略则保留 metadata.json 里已有的 variables',
          },
        },
        required: ['root'],
        additionalProperties: false,
      },
      timeoutMs: 60_000,
      isConcurrencySafe: () => false,
      output: {
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' }, root: { type: 'string' }, metadata: OPEN, warnings: { type: 'array', items: { type: 'string' } } },
          additionalProperties: true,
        },
        render: (_args, value) => {
          if (value.ok !== true) return textBlock(`生成失败：${value.error ?? value.reason}`)
          return textBlock(`已写回 metadata.json：\n\`\`\`json\n${JSON.stringify(value.metadata, null, 2)}\n\`\`\``)
        },
      },
      async execute(args) {
        const result = await attempt(async () => {
          const current = here()
          // The counts describe the PACK, not this machine's profile: read
          // them from the pack's own artifacts, so regenerating metadata in
          // a pack built elsewhere (or for another profile) does not
          // silently claim this machine's plugin list (audit #35 ①).
          const existing = readJsonMaybe(join(args.root, 'metadata.json'))
          const pluginsTxt = readTextOrEmpty(join(args.root, 'plugins.txt'))
          const parsed = parsePluginsTxt(pluginsTxt)
          if (parsed.errors.length > 0) {
            const first = parsed.errors[0]
            throw new ModpackError(REASONS.badPluginLine, `plugins.txt line ${first.lineNo}: ${first.message}`)
          }
          const author = args.author ?? existing?.author
          if (typeof author !== 'string' || author.trim() === '') {
            throw new ModpackError(
              REASONS.badMetadata,
              'author is required: pass one, or keep the author already recorded in metadata.json',
            )
          }
          const variables = args.variables ?? (existing && typeof existing.variables === 'object' ? existing.variables : undefined)
          // Preserved across the rewrite: the author's identity fields (when
          // not overridden), the original createdAt, the link decisions and
          // variables recorded at pack time, and the platform list a fresh
          // pack inferred — regenerating must never narrow it to this
          // machine's single platform.
          const info = buildMetadata({
            name: readMetadataName(args.root) ?? args.name ?? existing?.name ?? 'modpack',
            description: args.description ?? existing?.description ?? '',
            author,
            license: args.license ?? existing?.license,
            repo: args.repo ?? existing?.repo,
            version: args.version ?? existing?.version ?? '1.0.0',
            dshVersion: current.dshVersion,
            profile: existing?.dsh?.profile ?? current.name,
            platforms: Array.isArray(existing?.platforms) && existing.platforms.length > 0 ? existing.platforms : [platformOf()],
            links: existing?.linkResolutions,
            variables: readVariablesArg(variables),
            createdAt: typeof existing?.createdAt === 'string' ? existing.createdAt : undefined,
            updatedAt: nowIso(),
            counts: {
              plugins: parsed.plugins.length,
              configured: countFiles(join(args.root, 'cordis-patch'), (name) => name.endsWith('.yml') || name.endsWith('.yaml')),
              vendored: countFiles(join(args.root, 'vendor'), (name) => name.endsWith('.tar.gz')),
              postInstall: countPostInstall(args.root),
            },
          })
          writeFileAtomic(join(args.root, 'metadata.json'), `${JSON.stringify(info, null, 2)}\n`)
          return { root: args.root, metadata: info, warnings: [] }
        })
        if (result.ok !== true) return { ok: false, ...result }
        return { ok: true, ...result.value }
      },
    },

    {
      name: 'modpack_write_post_install',
      description: '在整合包里写一份 post-install 脚本骨架（当前平台）。只生成骨架，不编造具体步骤；内容需要人来填。',
      parameters: {
        type: 'object',
        properties: {
          root: { type: 'string', description: '整合包目录' },
          platform: { type: 'string', description: '目标平台，如 linux-x64；省略用当前平台' },
          name: { type: 'string', description: '整合包名，用于脚本注释' },
        },
        required: ['root'],
        additionalProperties: false,
      },
      timeoutMs: 60_000,
      isConcurrencySafe: () => false,
      output: {
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' }, root: { type: 'string' }, file: { type: 'string' } },
          additionalProperties: true,
        },
        render: (_args, value) => {
          if (value.ok !== true) return textBlock(`生成失败：${value.error ?? value.reason}`)
          return textBlock(`已写出 \`${value.file}\`。里面只有骨架和 TODO，真正要执行的步骤需要人来补。`)
        },
      },
      async execute(args) {
        const result = await attempt(async () => {
          const platform = typeof args.platform === 'string' && args.platform !== ''
            ? args.platform
            : platformOf()
          const file = postInstallName(platform)
          const text = postInstallSkeleton(platform, args.name ?? readMetadataName(args.root) ?? 'modpack')
          ensureDir(join(args.root, 'post-install'))
          writeFileAtomic(join(args.root, 'post-install', file), text, { mode: file.endsWith('.ps1') ? 0o644 : 0o755 })
          return { root: args.root, file: `post-install/${file}` }
        })
        if (result.ok !== true) return { ok: false, ...result }
        return { ok: true, ...result.value }
      },
    },

    // -------------------------------------------------------------- inspecting
    {
      name: 'modpack_inspect',
      description: '读一个整合包并校验它：metadata、插件表、配置文件、post-install、vendor 是否自洽。不写任何东西。',
      parameters: {
        type: 'object',
        properties: { root: { type: 'string', description: '整合包目录' } },
        required: ['root'],
        additionalProperties: false,
      },
      timeoutMs: 60_000,
      isConcurrencySafe: () => true,
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            root: { type: 'string' },
            metadata: OPEN,
            counts: OPEN,
            errors: { type: 'array', items: OPEN },
            warnings: { type: 'array', items: OPEN },
            postInstall: { type: 'array', items: OPEN },
          },
          additionalProperties: true,
        },
        render: (_args, value) => {
          const meta = value.metadata ?? {}
          if (value.ok !== true) {
            const lines = [`校验未通过：\`${value.root}\``, '']
            for (const row of value.errors ?? []) lines.push(`- ${row.code}：${row.path ?? ''} ${row.reason ?? ''}`)
            return textBlock(lines.join('\n'))
          }
          const lines = [
            `**${meta.displayName ?? meta.name}** ${meta.version}`,
            meta.description ?? '',
            '',
            `- 作者：${meta.author ?? '（未写）'}`,
            `- DSH：${meta.dsh?.version ?? '（未写）'}${meta.dsh?.built === undefined ? '' : `（打包于 ${meta.dsh.built}）`}`,
            `- 平台：${(meta.platforms ?? []).join(', ')}`,
            `- 插件 ${value.counts?.plugins ?? 0} 个、配置 ${value.counts?.configs ?? 0} 个、vendor ${value.counts?.vendored ?? 0} 个、post-install ${value.counts?.postInstall ?? 0} 个`,
          ]
          if ((value.warnings ?? []).length > 0) {
            lines.push('', '提示：')
            for (const row of value.warnings) lines.push(`- ${row.code ?? ''} ${row.reason ?? row.path ?? ''}`)
          }
          return textBlock(lines.join('\n'))
        },
      },
      async execute(args) {
        const result = await attempt(async () => {
          const inspection = inspectModpack(args.root, { platform: platformOf() })
          return {
            ok: inspection.ok === true,
            root: args.root,
            metadata: inspection.metadata ?? {},
            counts: {
              plugins: inspection.plugins.length,
              configs: inspection.configs.length,
              vendored: inspection.vendor.length,
              postInstall: inspection.postInstall.length,
            },
            errors: inspection.errors,
            warnings: inspection.warnings,
            postInstall: inspection.postInstall,
            ...(inspection.ok === true
              ? {}
              : {
                reason: REASONS.badMetadata,
                error: inspection.errors.map((row) => `${row.code}${row.path === undefined ? '' : ` @ ${row.path}`}${row.reason === undefined ? '' : `: ${row.reason}`}`).join('; '),
              }),
          }
        })
        if (result.ok !== true) return { ok: false, ...result }
        return result.value
      },
    },

    // -------------------------------------------------------------- installing
    {
      name: 'modpack_plan_install',
      description: '把整合包与某个 profile 做对比，给出「装下去会发生什么」：哪些插件要装、哪些冲突、配置会覆盖谁。只读，不写任何东西。',
      parameters: {
        type: 'object',
        properties: {
          root: { type: 'string', description: '整合包目录' },
          profile: { type: 'string', description: '目标 profile 名；省略用当前 profile' },
          profileDir: { type: 'string', description: '目标 profile 的绝对路径；与 profile 二选一' },
          force: { type: 'boolean', description: '为 true 时跳过 DSH 版本与平台的兼容性拒绝' },
        },
        required: ['root'],
        additionalProperties: false,
      },
      timeoutMs: 120_000,
      isConcurrencySafe: () => true,
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            profile: { type: 'string' },
            conflicts: { type: 'array', items: OPEN },
            actions: { type: 'array', items: OPEN },
            configPlan: { type: 'array', items: OPEN },
            errors: { type: 'array', items: OPEN },
            warnings: { type: 'array', items: OPEN },
          },
          additionalProperties: true,
        },
        render: (_args, value) => {
          if (value.ok !== true && (value.errors ?? []).length > 0) {
            const lines = [`这份整合包装不进 \`${value.profile}\`：`, '']
            for (const row of value.errors) lines.push(`- ${row.code}：${row.reason ?? row.path ?? ''}`)
            return textBlock(lines.join('\n'))
          }
          const lines = []
          if ((value.conflicts ?? []).length > 0) {
            lines.push(`**有 ${value.conflicts.length} 处冲突，先别装。**`, '')
            for (const row of value.conflicts) {
              lines.push(`- \`${row.name}\`：已装 ${row.installedVersion ?? '?'}，整合包要 ${row.targetVersion ?? '?'}`)
            }
            lines.push('', '三个选项：把那几项改成整合包的版本（其它插件不动）、换一个 profile 装、或者取消。')
          } else {
            const installs = (value.actions ?? []).filter((row) => row.kind === 'install')
            const keeps = (value.actions ?? []).filter((row) => row.kind === 'keep')
            lines.push(`装到 \`${value.profile}\`：新装 ${installs.length} 个，已有且一致 ${keeps.length} 个。`)
            if (installs.length > 0) {
              lines.push('')
              for (const row of installs) lines.push(`- 新装 \`${row.name}\`${row.pin === undefined || row.pin === '' ? '' : ` ${row.pin}`}`)
            }
          }
          if ((value.configPlan ?? []).length > 0) {
            lines.push('', '配置：')
            for (const row of value.configPlan) lines.push(`- \`${row.entryId}\` ← ${row.file}（${row.action === 'replace' ? '覆盖' : '新增'}）`)
          }
          return textBlock(lines.join('\n'))
        },
      },
      async execute(args) {
        const result = await attempt(async () => {
          const where = target(args)
          return {
            profile: where.name,
            ...planInstall(args.root, where.dir, {
              platform: platformOf(),
              dshVersion: where.dshVersion,
              force: args.force === true,
            }),
          }
        })
        if (result.ok !== true) return { ok: false, ...result }
        return result.value
      },
    },

    {
      name: 'modpack_install',
      description: '把整合包装进一个 profile：先快照，再装插件、并配置、复核；任何一步失败就整体回滚。有冲突时必须先明确 resolution。',
      parameters: {
        type: 'object',
        properties: {
          root: { type: 'string', description: '整合包目录' },
          profile: { type: 'string', description: '目标 profile 名；省略用当前 profile' },
          profileDir: { type: 'string', description: '目标 profile 的绝对路径；与 profile 二选一' },
          resolution: {
            type: 'string',
            enum: ['backup', 'cancel'],
            description: '遇到冲突怎么办：backup = 把那几项改成整合包的版本；cancel = 什么都不做',
          },
          force: { type: 'boolean', description: '跳过 DSH 版本与平台的兼容性拒绝' },
          saveExact: { type: 'boolean', description: '是否把确定的版本写进 package.json（默认 false，写版本范围）' },
          skipConfig: { type: 'boolean', description: '为 true 时只装插件，不导入配置' },
          snapshotDays: { type: 'number', description: '顺手清理超过这个天数的旧快照；省略用配置值' },
          createProfile: {
            type: 'boolean',
            description: '目标 profile 目录不存在时是否新建（默认 true）。新建的 profile 只带 base + web-app 两个 bundle，插件全部来自整合包',
          },
          template: {
            type: 'string',
            description: '新建 profile 时使用的 bundle 模板；默认 @deepseek-ai/dsh-base + @deepseek-ai/dsh-web-app',
          },
        },
        required: ['root'],
        additionalProperties: false,
      },
      timeoutMs: 1_800_000,
      isConcurrencySafe: () => false,
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            applied: { type: 'boolean' },
            needsResolution: { type: 'boolean' },
            rolledBack: { type: 'boolean' },
            cancelled: { type: 'boolean' },
            conflicts: { type: 'array', items: OPEN },
            installed: { type: 'array', items: OPEN },
            replaced: { type: 'array', items: OPEN },
            kept: { type: 'array', items: OPEN },
            configs: { type: 'array', items: OPEN },
            redacted: { type: 'array', items: OPEN },
            warnings: { type: 'array', items: OPEN },
            errors: { type: 'array', items: OPEN },
            nextSteps: { type: 'array', items: { type: 'string' } },
            snapshot: { type: 'string' },
          },
          additionalProperties: true,
        },
        render: (_args, value) => {
          if (value.needsResolution === true) {
            const rows = (value.conflicts ?? []).map((row) => `- \`${row.name}\`：已装 ${row.installedVersion ?? '?'}，整合包要 ${row.targetVersion ?? '?'}`)
            return textBlock([
              `这个 profile 已经有 ${(value.conflicts ?? []).length} 处和整合包不一致，什么都没写。`,
              '',
              ...rows,
              '',
              '要装的话得先选：`resolution: "backup"` 把那几项改成整合包的版本（其它插件不动），或者换一个 profile。',
            ].join('\n'))
          }
          if (value.cancelled === true) return textBlock('已取消，profile 没有改动。')
          if (value.ok !== true) {
            const lines = [value.rolledBack === true ? '安装失败，已回滚到快照。' : '安装失败，什么都没写。', '']
            for (const row of value.errors ?? []) lines.push(`- ${row.code}：${row.reason ?? row.path ?? ''}`)
            for (const step of value.nextSteps ?? []) lines.push('', step)
            return textBlock(lines.join('\n'))
          }
          const lines = ['安装完成。', '']
          if ((value.installed ?? []).length > 0) lines.push(`- 新装：${value.installed.map((row) => row.name).join(', ')}`)
          if ((value.replaced ?? []).length > 0) {
            for (const row of value.replaced) lines.push(`- 改动：\`${row.name}\` ${row.from} → ${row.to}`)
          }
          if ((value.configs ?? []).length > 0) lines.push(`- 配置：${value.configs.map((row) => row.entryId).join(', ')}`)
          if (value.snapshot !== null && value.snapshot !== undefined) lines.push(`- 快照：\`${value.snapshot}\``)
          if ((value.nextSteps ?? []).length > 0) {
            lines.push('')
            for (const step of value.nextSteps) lines.push(`- ${step}`)
          }
          return textBlock(lines.join('\n'))
        },
      },
      async execute(args, exec) {
        const result = await attempt(async () => {
          const where = target(args)
          // An isolated install is the safe default: replaying a pack into a
          // profile that already has its own plugins is the case that needs the
          // three-way conflict decision, and doing it silently is how someone
          // loses an environment. A missing directory has no such history, so
          // creating it is the honest reading of "install this here".
          let created = null
          if (!isProfileDirectory(where.dir)) {
            if (args.createProfile === false) {
              throw new ModpackError(
                REASONS.missingProfile,
                `${where.dir} is not a profile directory; pass createProfile: true to create one, or point profile/profileDir at an existing profile`,
              )
            }
            const bundles = typeof args.template === 'string' && args.template.trim() !== ''
              ? args.template.split(',').map((row) => row.trim()).filter((row) => row !== '')
              : ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']
            created = { dir: where.dir, ...initProfileDirectory(where.dir, bundles, {}) }
          }
          const outcome = await applyModpack(args.root, context, {
            profileDir: where.dir,
            dshVersion: where.dshVersion,
            platform: platformOf(),
            resolution: args.resolution,
            force: args.force === true,
            saveExact: args.saveExact ?? config.saveExact === true,
            skipConfig: args.skipConfig === true,
            signal: exec?.signal,
            log: (step, detail) => logger?.info?.(`dsh-modpack: ${step} ${detail ?? ''}`),
          })
          if (created !== null) outcome.profileCreated = created
          // The setting backs the argument here too (audit #35 ①): an
          // install without an explicit `snapshotDays` still prunes with the
          // configured retention, not never.
          const snapshotDays = typeof args.snapshotDays === 'number' && Number.isFinite(args.snapshotDays)
            ? args.snapshotDays
            : config.snapshotDays
          if (Number.isFinite(snapshotDays)) {
            try {
              pruneSnapshots(join(where.dir, '.dsh-modpack-snapshots'), { days: snapshotDays })
            } catch {
              // Pruning is housekeeping; a failure here must not fail an install.
            }
          }
          return outcome
        })
        if (result.ok !== true) return { ok: false, ...result }
        return result.value
      },
    },

    {
      name: 'modpack_uninstall',
      description: '把整合包从这个 profile 里撤掉：移掉它装过的插件、删掉它并进配置的条目。动手前同样先快照。',
      parameters: {
        type: 'object',
        properties: {
          root: { type: 'string', description: '整合包目录' },
          profile: { type: 'string', description: '目标 profile 名；省略用当前 profile' },
          profileDir: { type: 'string', description: '目标 profile 的绝对路径' },
          dryRun: { type: 'boolean', description: '只报告会删什么，不落盘' },
        },
        required: ['root'],
        additionalProperties: false,
      },
      timeoutMs: 900_000,
      isConcurrencySafe: () => false,
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            removed: { type: 'array', items: OPEN },
            kept: { type: 'array', items: OPEN },
            configs: { type: 'array', items: { type: 'string' } },
            snapshot: { type: 'string' },
            errors: { type: 'array', items: OPEN },
          },
          additionalProperties: true,
        },
        render: (_args, value) => {
          if (value.ok !== true) {
            const lines = ['撤销失败：']
            for (const row of value.errors ?? []) lines.push(`- ${row.code}：${row.reason ?? row.path ?? ''}`)
            return textBlock(lines.join('\n'))
          }
          const lines = ['已撤销。', '']
          if ((value.removed ?? []).length > 0) lines.push(`- 移除插件：${value.removed.map((row) => row.name).join(', ')}`)
          if ((value.configs ?? []).length > 0) lines.push(`- 删除配置：${value.configs.join(', ')}`)
          if ((value.kept ?? []).length > 0) lines.push(`- 保留（本来就没装）：${value.kept.map((row) => row.name).join(', ')}`)
          if (value.snapshot !== undefined) lines.push(`- 快照：\`${value.snapshot}\``)
          return textBlock(lines.join('\n'))
        },
      },
      async execute(args) {
        const result = await attempt(async () => {
          const where = target(args)
          return uninstallModpack(args.root, context, {
            profileDir: where.dir,
            dryRun: args.dryRun === true,
            log: (step, detail) => logger?.info?.(`dsh-modpack: ${step} ${detail ?? ''}`),
          })
        })
        if (result.ok !== true) return { ok: false, ...result }
        return result.value
      },
    },

    // ------------------------------------------------------- profile management
    {
      name: 'modpack_init_profile',
      description: '新建一个空 profile 目录（package.json + cordis.patch.yml + pnpm-workspace.yaml），用于隔离测试。',
      parameters: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: 'profile 目录的绝对路径' },
          bundles: {
            type: 'array',
            items: { type: 'string' },
            description: '初始 bundle 列表；默认只有 @deepseek-ai/dsh-base',
          },
        },
        required: ['dir'],
        additionalProperties: false,
      },
      timeoutMs: 60_000,
      isConcurrencySafe: () => false,
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            dir: { type: 'string' },
            created: { type: 'boolean' },
            files: { type: 'array', items: { type: 'string' } },
          },
          additionalProperties: true,
        },
        render: (_args, value) => {
          if (value.ok !== true) return textBlock(`创建失败：${value.error ?? value.reason}`)
          return textBlock(`\`${value.dir}\` ${value.created ? '已创建' : '已存在且是 profile'}：${(value.files ?? []).join(', ') || '（无需写入）'}`)
        },
      },
      async execute(args) {
        const result = await attempt(async () => ({
          dir: args.dir,
          ...initProfileDirectory(args.dir, args.bundles ?? ['@deepseek-ai/dsh-base'], {}),
        }))
        if (result.ok !== true) return { ok: false, ...result }
        return { ok: true, ...result.value }
      },
    },

    {
      name: 'modpack_run_post_install',
      description: '执行整合包里的 post-install 脚本。脚本内容必须先给用户看过并得到同意；必须传 confirm=true。',
      parameters: {
        type: 'object',
        properties: {
          root: { type: 'string', description: '整合包目录' },
          platform: { type: 'string', description: '目标平台，如 linux-x64；省略用当前平台' },
          confirm: { type: 'boolean', description: '必须为 true，表示脚本内容已经给用户看过并得到同意' },
          timeoutMs: { type: 'number', description: '超时毫秒数，默认 600000' },
        },
        required: ['root'],
        additionalProperties: false,
      },
      timeoutMs: 1_800_000,
      isConcurrencySafe: () => false,
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            file: { type: 'string' },
            exitCode: { type: 'number' },
            stdout: { type: 'string' },
            stderr: { type: 'string' },
            durationMs: { type: 'number' },
          },
          additionalProperties: true,
        },
        render: (_args, value) => {
          if (value.ok !== true) return textBlock(`post-install 未执行或失败：${value.error ?? value.reason}`)
          const lines = [`\`${value.file}\` 退出码 ${value.exitCode}（${value.durationMs ?? 0} ms）`]
          if (value.stdout !== '') lines.push('', '```', value.stdout, '```')
          if (value.stderr !== '') lines.push('', 'stderr：', '```', value.stderr, '```')
          return textBlock(lines.join('\n'))
        },
      },
      async execute(args, exec) {
        const result = await attempt(async () => {
          if (args.confirm !== true) {
            throw new ModpackError(
              REASONS.badArguments,
              'refusing to run a script the user has not approved: pass confirm=true only after showing them its contents',
            )
          }
          if (config.allowPostInstall !== true) {
            throw new ModpackError(REASONS.postInstallDisabled, 'the post-install tool is turned off in the Modpack settings')
          }
          // docs/v1-04 §5 wants BOTH gates: the confirm flag (the model has
          // shown the script) AND a live user approval — asked, not assumed.
          // Without the userQuestions service (composition without it), the
          // confirm flag is the only gate left and the tool still refuses to
          // be silent about that.
          const questions = serviceOf('userQuestions')
          if (questions !== undefined && questions !== null && typeof questions.ask === 'function') {
            const approval = await questions.ask({
              questions: [{
                id: 'dsh-modpack-post-install',
                header: 'Post-install',
                question: args.platform === undefined
                  ? 'Run this modpack\'s post-install script now?'
                  : `Run this modpack's post-install script for ${args.platform} now?`,
                options: [
                  { label: 'Approve', description: 'Execute the script now.' },
                  { label: 'Skip', description: 'Leave it; the result says how to run it manually.' },
                ],
              }],
              signal: exec?.signal,
            })
            const answer = approval?.answers?.find((row) => row.id === 'dsh-modpack-post-install') ?? approval?.answers?.[0]
            if (answer === undefined || answer.selected?.includes('Approve') !== true) {
              return {
                ok: true,
                cancelled: true,
                note: 'the user declined to run it here; you can still run it manually from the modpack root',
              }
            }
          }
          return runPostInstall(args.root, { platform: args.platform, timeoutMs: args.timeoutMs, signal: exec?.signal })
        })
        if (result.ok !== true) return { ok: false, ...result }
        return { ok: true, ...result.value }
      },
    },

    {
      name: 'modpack_snapshots',
      description: '列出（并可清理）装整合包时自动做的 profile 快照。快照只含配置与清单文件，不含 node_modules；还原靠手动把快照里的文件拷回 profile。',
      parameters: {
        type: 'object',
        properties: {
          profile: { type: 'string', description: '目标 profile 名；省略用当前 profile' },
          profileDir: { type: 'string', description: '目标 profile 的绝对路径' },
          prune: { type: 'boolean', description: '为 true 时删除超过 days 天的快照' },
          days: { type: 'number', description: '保留天数；省略用配置值' },
        },
        additionalProperties: false,
      },
      timeoutMs: 120_000,
      isConcurrencySafe: () => false,
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            snapshots: { type: 'array', items: OPEN },
            pruned: { type: 'array', items: { type: 'string' } },
            kept: { type: 'number' },
          },
          additionalProperties: true,
        },
        render: (_args, value) => {
          if (value.ok !== true) return textBlock(`读取失败：${value.error ?? value.reason}`)
          const lines = [`快照 ${(value.snapshots ?? []).length} 个：`, '']
          for (const row of value.snapshots ?? []) {
            lines.push(`- \`${row.id}\`${row.label === undefined ? '' : `（${row.label}）`}${row.createdAt === undefined ? '' : ` ${row.createdAt}`}`)
          }
          if ((value.pruned ?? []).length > 0) lines.push('', `已清理 ${value.pruned.length} 个，保留 ${value.kept} 个。`)
          return textBlock(lines.join('\n'))
        },
      },
      async execute(args) {
        const result = await attempt(async () => {
          const where = target(args)
          const root = join(where.dir, '.dsh-modpack-snapshots')
          const before = listSnapshots(where.dir)
          if (args.prune !== true) return { snapshots: before, pruned: [], kept: before.length }
          const days = typeof args.days === 'number' ? args.days : config.snapshotDays
          const outcome = pruneSnapshots(root, { days })
          return { snapshots: listSnapshots(where.dir), ...outcome }
        })
        if (result.ok !== true) return { ok: false, ...result }
        return { ok: true, ...result.value }
      },
    },

    {
      name: 'modpack_registries',
      description: '列出这个 profile 能用的 npm registry（默认源与回退源），用于判断某个插件为什么装不上。只读。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      timeoutMs: 30_000,
      isConcurrencySafe: () => true,
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            registry: { type: 'string' },
            fallbackRegistries: { type: 'array', items: { type: 'string' } },
            resolved: { type: 'string' },
          },
          additionalProperties: true,
        },
        render: (_args, value) => {
          if (value.ok !== true) return textBlock(`读取失败：${value.error ?? value.reason}`)
          const lines = [`默认源：${value.registry ?? '（未配置）'}`]
          if ((value.fallbackRegistries ?? []).length > 0) lines.push(`回退：${value.fallbackRegistries.join(' → ')}`)
          if (value.resolved !== undefined) lines.push(`本次用到：${value.resolved}`)
          return textBlock(lines.join('\n'))
        },
      },
      async execute() {
        const result = await attempt(async () => {
          const outcome = await listRegistries(context)
          if (outcome.ok !== true) throw new ModpackError(REASONS.noPluginManager, outcome.reason)
          return outcome.value
        })
        if (result.ok !== true) return { ok: false, ...result }
        return { ok: true, ...result.value }
      },
    },
  ]

  return definitions
}

/**
 * Pack the current profile into `root`.
 *
 * Everything here is derived from what is on disk — the profile's manifest, the
 * profile's patch file, and the modpack root's own directory name — so a
 * re-pack of an unchanged profile produces a byte-identical modpack.
 *
 * @returns the tool's `{ ok, root, name, ... }` value.
 */
function packProfile(options) {
  const root = options.root
  if (typeof root !== 'string' || root.trim() === '') {
    throw new ModpackError(REASONS.badArguments, 'root is required')
  }
  const name = options.name ?? root.split('/').filter(Boolean).pop() ?? 'modpack'
  // Required by metadata.json V2. Refused here rather than defaulted, because a
  // plausible-looking guess would end up in a file that other people read.
  if (typeof options.author !== 'string' || options.author.trim() === '') {
    throw new ModpackError(
      REASONS.badArguments,
      'author is required (metadata.json field "author"); pass the GitHub handle or name to credit',
    )
  }

  const plan = planPlugins(options.profileDir, {
    anchor: options.installAnchor,
    q1ThirdPartyOnly: options.includeDshBundles !== true,
  })

  // Refuse BEFORE writing anything: a pack written into a directory that holds
  // a different modpack would mix two environments, and the backup step only
  // makes sense once the target is known to be ours (docs/v1-06 §10).
  const target = checkTarget(root, name)
  if (target.ok !== true) {
    throw new ModpackError(
      target.reason === 'name-mismatch' ? REASONS.nameMismatch : REASONS.notEmpty,
      target.reason === 'name-mismatch'
        ? `${root} already holds the modpack ${JSON.stringify(target.existing?.name)}; pick a different root or name`
        : `${root} is not empty and holds no metadata.json; refusing to overwrite it`,
      { existing: target.existing },
    )
  }
  if (target.existing !== null) {
    const backup = backupExisting(root)
    // Recorded here rather than returned as a bare path so a caller can tell a
    // fresh pack from a re-pack without diffing the directory.
    options.warnings = [`the previous contents of ${root} were copied to ${backup.backup}`]
  }

  const warnings = [...(options.warnings ?? []), ...plan.warnings]
  const rows = []
  const vendorResults = []
  const linkResolutions = []
  for (const entry of plan.entries) {
    const link = options.links?.get(entry.name)
    if (link !== undefined) {
      // Recorded for every local directory, decided or not: a reader has to be
      // able to tell "this plugin arrived as a published release" from "this is
      // the author's working tree", and only the pack can say which.
      linkResolutions.push({
        name: entry.name,
        decision: link.decision,
        why: link.why,
        localVersion: link.localVersion ?? entry.version ?? null,
        remoteVersion: link.remoteVersion ?? null,
      })
    }
    const resolved = resolvePluginSpec(entry, {
      dshVersion: options.dshVersion,
      fetched: options.index?.get(entry.name) ?? null,
      link: link ?? null,
      vendorGit: options.vendorGit === true,
      warn: (message) => warnings.push(message),
    })
    if (resolved.shape === 'vendor') {
      // A local directory has no URL to keep, so it is always archived — that
      // is the only way the reader can get the same bytes. A git entry
      // archived via `vendorGit` has no targetDir either; its bytes come
      // from the installed copy in `entry.dir`.
      try {
        const vendored = vendorDirectory(root, { ...entry, targetDir: entry.targetDir ?? entry.dir })
        warnings.push(...vendored.warnings)
        vendorResults.push(vendored)
        rows.push({ spec: resolved.spec, pin: resolved.pin, shape: 'vendor' })
      } catch (error) {
        warnings.push(`${entry.name}: was not archived (${error?.message ?? error}); it is left out of the pack`)
      }
      continue
    }
    rows.push({ spec: resolved.spec, pin: resolved.pin, shape: resolved.shape })
  }

  const files = exportPatchFragments(options.profileDir, {
    owners: bundleEntryOwners(options.profileDir, new Map(), { anchor: options.installAnchor }),
    bundleNames: [...plan.bundleNames, ...plan.entries.map((entry) => entry.name)],
    modpack: name,
    redactSecrets: options.redact !== 'none',
    expandKeys: options.redact === 'all',
    redactMode: options.redact,
  })
  warnings.push(...files.warnings)

  const metadata = buildMetadata({
    name,
    description: options.description ?? '',
    author: options.author,
    license: options.license,
    repo: options.repo,
    version: options.version ?? '1.0.0',
    dshVersion: options.dshVersion,
    profile: options.profileDir.split('/').filter(Boolean).pop(),
    platforms: inferPlatformList(options.profileDir, plan.entries, warnings),
    links: linkResolutions,
    variables: options.variables,
    counts: {
      plugins: rows.length,
      configured: files.entries,
      vendored: vendorResults.length,
      postInstall: countPostInstall(root),
    },
  })

  const written = writeModpack({
    root,
    name,
    rows: orderPluginRows(rows),
    files: files.files,
    metadata,
    dshVersion: options.dshVersion,
    warnings,
  })

  return {
    root: written.root,
    name,
    plugins: rows.length,
    configs: files.files.size,
    vendored: vendorResults.length,
    links: linkResolutions,
    warnings: written.warnings,
    written: written.written,
  }
}

/**
 * The platform list a fresh pack declares.
 *
 * Every declared bundle platform is widened with the packing machine's arch
 * (DSH's own vocabulary names an OS only), and the packing machine's platform is
 * always included. The widening is asserted, not guessed silently: it lands in
 * `warnings`.
 */
function inferPlatformList(profileDir, entries, warnings) {
  const declared = new Set()
  let unknown = false
  for (const entry of entries) {
    const manifest = readInstalledManifest(profileDir, entry.name)
    const platforms = manifest?.dsh?.bundle?.platforms
    if (!Array.isArray(platforms) || platforms.length === 0) {
      unknown = true
      continue
    }
    for (const value of platforms) declared.add(String(value))
  }
  const here = platformOf()
  if (unknown || declared.size === 0) {
    warnings.push('platform range cannot be inferred from the bundles; declaring only the packing machine\'s platform')
    return [here]
  }
  const widened = new Set()
  for (const value of declared) {
    widened.add(value.includes('-') ? value : `${value}-${process.arch}`)
  }
  widened.add(here)
  warnings.push('bundle platforms name an OS only; the packing machine\'s architecture was assumed')
  return [...widened].sort()
}

/** The `name` already declared by a modpack's metadata.json, when readable. */
function readMetadataName(root) {
  try {
    const parsed = JSON.parse(readFileText(join(root, 'metadata.json')) ?? '{}')
    return typeof parsed.name === 'string' ? parsed.name : null
  } catch {
    return null
  }
}

/** Read a file as UTF-8, or null. */
function readFileText(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

export { DEFAULTS } from './defaults.js'
