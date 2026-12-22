/**
 * Client module: the modpack settings page.
 *
 * One page in the settings navigation (`settings.section`), contributed by the
 * package that owns the preference. It edits the five packer/installer defaults
 * and shows what the running profile would produce, read from the Host rather
 * than guessed here.
 *
 * Contracts this file obeys, and why:
 *
 *   - `__ModuleLoader__.load({ id })` must equal `package.json`'s `name`
 *     verbatim. The host keys its client module table by package name and drops
 *     a bundle that registers anything else (`packages/client/modules/src/
 *     index.ts` — `graphRow` comment: "Entry name == package name").
 *   - The factory's `require` is a whitelist of exactly one module: `react`.
 *     Host packages are NOT requirable; asking for one throws and the whole
 *     bundle fails to apply (`practices.md:35`).
 *   - `configForms.get()` takes the ENTRY id from `cordis.patch.yml`, not the
 *     package name.
 *   - Only `.volatile()` fields exist in the form; `form.set`/`form.mutate`
 *     resolve `false` for a refusal and REJECT for a transport failure, and the
 *     two are reported differently.
 *   - No component prop is named `key` (React swallows it, and the resulting
 *     `form.set(undefined, …)` fails silently).
 *
 * The namespace equals the entry id, which here also equals the package name —
 * `dsh-modpack` is unscoped, so the three coincide.
 */
;(function () {
  'use strict'

  const NS = 'dsh-modpack'

  window.__ModuleLoader__.load({
    id: 'dsh-modpack',
    factory: function (require) {
      const React = require('react')
      const h = React.createElement

      /** Which page in the settings navigation, and which Host namespace it edits. */
      const SECTION_ID = NS
      const ENTRY_ID = NS

      /** Where the Host publishes runtime facts the browser cannot read itself. */
      const STATUS_PATH = '/api/dsh-modpack/status'

      const zh = {
        section: '整合包',
        intro: '打包本机的插件与配置成一个可版本控制的整合包仓库，或把这样的整合包还原到某个 Profile。这些默认值只影响工具怎么打包、怎么装。',
        loading: '正在读取配置…',
        unavailable: '这个 Profile 没有提供整合包配置：插件条目没有被宿主加载，或它没有声明可编辑的 schema。',
        schemaMissing: '插件已加载，但 schema 没有发布：宿主读不到 schemastery，或 Config 是在 apply() 返回之后才赋值的。把 /api/dsh-modpack/status 的 schema 字段发出来即可确诊。',
        readOnly: '当前配置是只读的。',
        save: '保存',
        saving: '保存中…',
        discard: '放弃修改',
        saved: '已保存。',
        refused: '宿主拒绝了这次修改：值可能被更高层覆盖，或没通过校验。',
        transport: '保存失败，与宿主的连接出了问题：',
        failedTitle: '保存失败',
        invalid: '这个值不合法。',
        reset: '还原',
        changed: '已修改',
        statusTitle: '当前 Profile',
        statusLoading: '正在读取运行状态…',
        statusMissing: '读不到运行状态：这个 Profile 没有 web 服务，或状态路由没有注册。',
        statusProfile: 'Profile',
        statusDsh: 'DSH',
        statusPlatform: '平台',
        statusPlugins: '插件',
        statusConfigs: '配置条目',
        statusSkipped: '跳过（DSH 自带）',
        vendorGitTitle: '把 git 插件打包成 tarball',
        vendorGitHint: '关闭（默认）：git 插件保留 URL 与 commit，可审计、体积小。开启：把源码打进 vendor/，即使原仓库消失也能装。',
        linkModeTitle: '本地目录插件（link:）怎么处理',
        linkModeHint: 'auto（默认）：只有能证明本地副本就是已发布版本时（git HEAD 与发布的 gitHead 相同、工作树干净）才写成 npm 版本，否则打成 tarball。vendor：一律打 tarball，不再向 registry 求证。',
        redactTitle: '打包时的脱敏模式',
        redactHint: 'auto：抹掉看起来像密钥的值（默认）。all：抹掉所有配置值。none：原样写出，含凭据 —— 只在你自己看得见的仓库里这么做。',
        saveExactTitle: '安装时把版本写死',
        saveExactHint: '关闭（默认）：写整合包的版本范围，之后还能 dsh plugin update。开启：写确定的版本。',
        allowPostInstallTitle: '允许执行 post-install 脚本',
        allowPostInstallHint: '关闭：即使被要求也拒绝执行。开启：把脚本内容给用户看过之后可以执行。',
        opsCatalogTitle: '为 ops-ptc 预设接入工具目录',
        opsCatalogHint: '开启（默认）：把 15 个工具写成 $DSH_HOME/catalogs/dsh-modpack.json，并在 ops-ptc 未配置工具目录时把它指向该文件。关闭：不写目录，ops-ptc 会话里这些工具会被隐藏。',
        snapshotDaysTitle: '快照保留天数',
        snapshotDaysHint: '安装前自动给 Profile 做快照；超过这个天数的旧快照会被清理。',
        redactAuto: 'auto — 抹掉像密钥的值',
        redactAll: 'all — 抹掉所有值',
        redactNone: 'none — 原样写出',
        enabled: '开',
        disabled: '关',
      }

      const en = {
        section: 'Modpack',
        intro: 'Package this machine\'s plugins and configuration into a version-controlled modpack repository, or replay one into a profile. These defaults only change how the tools pack and install.',
        loading: 'Reading the configuration…',
        unavailable: 'This profile serves no modpack configuration: the plugin entry is not loaded, or it declares no editable schema.',
        schemaMissing: 'The plugin loaded but its schema is not published: the Host cannot resolve schemastery, or Config was assigned after apply() returned. The schema field of /api/dsh-modpack/status diagnoses it.',
        readOnly: 'This configuration is read-only.',
        save: 'Save',
        saving: 'Saving…',
        discard: 'Discard',
        saved: 'Saved.',
        refused: 'The Host refused this write: the value may be overridden by a higher layer, or it failed validation.',
        transport: 'Saving failed — the connection to the Host broke: ',
        failedTitle: 'Save failed',
        invalid: 'This value is not valid.',
        reset: 'Reset',
        changed: 'changed',
        statusTitle: 'This profile',
        statusLoading: 'Reading runtime facts…',
        statusMissing: 'No runtime facts: this profile has no web server, or the status route is not registered.',
        statusProfile: 'Profile',
        statusDsh: 'DSH',
        statusPlatform: 'Platform',
        statusPlugins: 'Plugins',
        statusConfigs: 'Configured entries',
        statusSkipped: 'Skipped (DSH-provided)',
        vendorGitTitle: 'Archive git plugins as tarballs',
        vendorGitHint: 'Off (default): a git plugin keeps its URL and commit — auditable and small. On: its source is archived into vendor/ so the pack installs even if the repository disappears.',
        linkModeTitle: 'How a local directory (link:) is packed',
        linkModeHint: 'auto (default): a registry spec is used only when the local copy is provably the published release — same git HEAD as the published gitHead, clean worktree. Otherwise the directory is archived as a tarball. vendor: always archive, never ask the registry.',
        redactTitle: 'Redaction mode when packing',
        redactHint: 'auto: strip values that look like secrets (default). all: strip every value. none: write everything, credentials included — only for a repository only you can read.',
        saveExactTitle: 'Pin installed versions',
        saveExactHint: 'Off (default): the pack\'s version range is written, so `dsh plugin update` still moves. On: the exact version is written.',
        allowPostInstallTitle: 'Allow post-install scripts',
        allowPostInstallHint: 'Off: execution is refused even when asked. On: it may run, after the script contents have been shown.',
        opsCatalogTitle: 'Feed the ops-ptc preset tool catalog',
        opsCatalogHint: 'On (default): writes the 15 tools to $DSH_HOME/catalogs/dsh-modpack.json and points ops-ptc at it when no catalog is set. Off: nothing is written and these tools stay hidden in ops-ptc sessions.',
        snapshotDaysTitle: 'Keep snapshots for (days)',
        snapshotDaysHint: 'A snapshot is taken before every install; older ones are pruned past this age.',
        redactAuto: 'auto — strip secret-looking values',
        redactAll: 'all — strip every value',
        redactNone: 'none — write everything as-is',
        enabled: 'on',
        disabled: 'off',
      }

      const DICTIONARIES = { zh, en }

      /** The last locale this plugin observed; components fall back to it. */
      let activeLocale = 'en'

      function translate(locale, key) {
        const dictionary = DICTIONARIES[locale] ?? en
        return dictionary[key] ?? en[key] ?? key
      }

      /**
       * Resolve the translate seat a component was rendered with.
       *
       * The slot may inject one; when it does not, the last observed locale is
       * used so a component never throws over a missing seat.
       */
      function translateSeat(t) {
        if (typeof t === 'function') return t
        return (key) => translate(activeLocale, key)
      }

      /** The five editable defaults, mirroring `lib/schema.js` exactly. */
      const FIELDS = [
        { key: 'vendorGit', kind: 'boolean', titleKey: 'vendorGitTitle', hintKey: 'vendorGitHint' },
        { key: 'linkMode', kind: 'choice', options: ['auto', 'vendor'], titleKey: 'linkModeTitle', hintKey: 'linkModeHint' },
        { key: 'redact', kind: 'choice', options: ['auto', 'all', 'none'], titleKey: 'redactTitle', hintKey: 'redactHint' },
        { key: 'saveExact', kind: 'boolean', titleKey: 'saveExactTitle', hintKey: 'saveExactHint' },
        { key: 'allowPostInstall', kind: 'boolean', titleKey: 'allowPostInstallTitle', hintKey: 'allowPostInstallHint' },
        { key: 'opsCatalog', kind: 'boolean', titleKey: 'opsCatalogTitle', hintKey: 'opsCatalogHint' },
        { key: 'snapshotDays', kind: 'number', min: 1, titleKey: 'snapshotDaysTitle', hintKey: 'snapshotDaysHint' },
      ]

      const styles = {
        page: { display: 'flex', flexDirection: 'column', gap: 4, paddingBottom: 8 },
        heading: { fontSize: 16, lineHeight: '24px', fontWeight: 600, margin: '0 0 4px' },
        intro: { margin: '0 0 8px', color: 'var(--dsw-alias-label-secondary)', fontSize: 13, lineHeight: '20px', maxWidth: '56ch' },
        row: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 24, padding: '16px 0', borderBottom: '0.5px solid var(--dsw-alias-border-l2)' },
        rowLast: { borderBottom: 'none' },
        title: { fontSize: 14, lineHeight: '20px', display: 'flex', alignItems: 'center', gap: 8 },
        description: { marginTop: 4, color: 'var(--dsw-alias-label-secondary)', fontSize: 12, lineHeight: '18px', maxWidth: '52ch' },
        badge: { fontSize: 10, lineHeight: '16px', padding: '0 6px', borderRadius: 999, color: 'var(--dsw-alias-brand-primary, #247bbf)', border: '0.5px solid var(--dsw-alias-brand-primary, #247bbf)' },
        control: { display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 },
        input: { width: 96, padding: '4px 8px', borderRadius: 6, border: '0.5px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'inherit', font: 'inherit', fontSize: 13 },
        select: { padding: '4px 8px', borderRadius: 6, border: '0.5px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'inherit', font: 'inherit', fontSize: 13 },
        button: { padding: '4px 10px', borderRadius: 6, border: '0.5px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'inherit', font: 'inherit', fontSize: 12, cursor: 'pointer' },
        primary: { padding: '4px 12px', borderRadius: 6, border: '0.5px solid var(--dsw-alias-brand-primary, #247bbf)', background: 'var(--dsw-alias-brand-primary, #247bbf)', color: '#fff', font: 'inherit', fontSize: 12, cursor: 'pointer' },
        switch: (checked, busy) => ({
          position: 'relative', flexShrink: 0, width: 40, height: 22, padding: 0, borderRadius: 11, border: 'none',
          cursor: busy ? 'default' : 'pointer', opacity: busy ? 0.6 : 1, transition: 'background 120ms',
          background: checked ? 'var(--dsw-alias-brand-primary, #247bbf)' : 'var(--dsw-alias-border-l2)',
        }),
        knob: (checked) => ({
          position: 'absolute', top: 3, left: checked ? 21 : 3, width: 16, height: 16,
          borderRadius: '50%', background: '#fff', transition: 'left 120ms',
        }),
        alert: { marginTop: 8, color: 'var(--dsw-alias-label-error, #d43)', fontSize: 12 },
        notice: { marginTop: 8, color: 'var(--dsw-alias-brand-primary, #247bbf)', fontSize: 12 },
        footer: { display: 'flex', alignItems: 'center', gap: 8, paddingTop: 12 },
        status: { marginTop: 16, padding: '10px 12px', borderRadius: 6, background: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.08))', fontSize: 12, lineHeight: '18px' },
        hint: { marginTop: 12, color: 'var(--dsw-alias-label-secondary)', fontSize: 12, lineHeight: '18px' },
      }

      /**
       * Follow one configuration form.
       *
       * Subscribing rather than copying the value once: the Host replaces the
       * snapshot whenever it re-reads, and a copy would go stale.
       */
      function useFormSnapshot(form) {
        const [snapshot, setSnapshot] = React.useState(() => form?.getSnapshot?.())
        React.useEffect(() => {
          if (typeof form?.subscribe !== 'function') {
            setSnapshot(undefined)
            return undefined
          }
          setSnapshot(form.getSnapshot())
          return form.subscribe(() => setSnapshot(form.getSnapshot()))
        }, [form])
        return snapshot
      }

      /**
       * Write one field, keeping the three outcomes apart.
       *
       * `true` is acceptance; `false` is a Host refusal (validation failed, or a
       * higher layer overrode the value); a rejection is a transport failure.
       * Collapsing them would report a refused write as saved.
       */
      function useWriter(form, say) {
        const [busy, setBusy] = React.useState(false)
        const [outcome, setOutcome] = React.useState(undefined)
        const commit = async (key, next) => {
          setBusy(true)
          setOutcome(undefined)
          try {
            const accepted = await form.set(key, next)
            setOutcome(accepted === true ? { kind: 'saved' } : { kind: 'refused' })
          } catch (failure) {
            setOutcome({ kind: 'transport', message: failure?.message ?? String(failure) })
          } finally {
            setBusy(false)
          }
        }
        return { busy, outcome, commit, clear: () => setOutcome(undefined), say }
      }

      /**
       * Read what this profile would pack, from the Host.
       *
       * The browser cannot know which profile is running, how many plugins it
       * has, or what DSH provides — `profileContext` exists only on the Host
       * side. Polling a read-only route is the only honest way to show it.
       */
      function useStatus() {
        const [status, setStatus] = React.useState({ kind: 'loading' })
        React.useEffect(() => {
          let live = true
          const load = async () => {
            try {
              const response = await fetch(STATUS_PATH, {
                credentials: 'same-origin',
                headers: { accept: 'application/json' },
              })
              if (!response.ok) throw new Error(String(response.status))
              const body = await response.json()
              if (live) setStatus({ kind: 'ready', data: body })
            } catch {
              if (live) setStatus({ kind: 'missing' })
            }
          }
          void load()
          const timer = setInterval(() => void load(), 5000)
          return () => {
            live = false
            clearInterval(timer)
          }
        }, [])
        return status
      }

      /** One boolean row: label, hint, a self-drawn switch. */
      function BooleanRow({ name, checked, titleKey, hintKey, busy, t, onChange }) {
        const say = translateSeat(t)
        return h('div', { style: styles.row },
          h('div', null,
            h('div', { style: styles.title }, say(titleKey)),
            h('div', { style: styles.description }, say(hintKey)),
          ),
          h('div', { style: styles.control },
            h('button', {
              type: 'button',
              role: 'switch',
              'aria-checked': checked === true,
              'aria-label': say(titleKey),
              disabled: busy,
              style: styles.switch(checked === true, busy),
              onClick: () => onChange(checked !== true),
            }, h('span', { style: styles.knob(checked === true) })),
          ),
        )
      }

      /** One number row: commits on blur or Enter, not on every keystroke. */
      function NumberRow({ name, value, min, titleKey, hintKey, busy, invalid, t, onChange }) {
        const say = translateSeat(t)
        const [draft, setDraft] = React.useState(String(value ?? ''))
        React.useEffect(() => setDraft(String(value ?? '')), [value])
        const commit = () => {
          const parsed = Number(draft.trim())
          if (!Number.isInteger(parsed) || parsed < min) return
          if (parsed !== value) onChange(parsed)
        }
        return h('div', { style: styles.row },
          h('div', null,
            h('div', { style: styles.title }, say(titleKey)),
            h('div', { style: styles.description }, say(hintKey)),
            invalid ? h('div', { style: styles.alert }, say('invalid')) : null,
          ),
          h('div', { style: styles.control },
            h('input', {
              type: 'number',
              min,
              step: 1,
              value: draft,
              disabled: busy,
              'aria-label': say(titleKey),
              style: styles.input,
              onChange: (event) => setDraft(event.target.value),
              onBlur: commit,
              onKeyDown: (event) => {
                if (event.key === 'Enter') commit()
              },
            }),
          ),
        )
      }

      /** One choice row: a native select, whose values are the schema's members. */
      function ChoiceRow({ name, value, options, titleKey, hintKey, busy, t, onChange }) {
        const say = translateSeat(t)
        const labels = { auto: 'redactAuto', all: 'redactAll', none: 'redactNone' }
        return h('div', { style: styles.row },
          h('div', null,
            h('div', { style: styles.title }, say(titleKey)),
            h('div', { style: styles.description }, say(hintKey)),
          ),
          h('div', { style: styles.control },
            h('select', {
              value: typeof value === 'string' ? value : options[0],
              disabled: busy,
              'aria-label': say(titleKey),
              style: styles.select,
              onChange: (event) => onChange(event.target.value),
            }, options.map((option) => h('option', { key: option, value: option }, say(labels[option] ?? option)))),
          ),
        )
      }

      /** The runtime facts the Host publishes. */
      function StatusBlock({ status, t }) {
        const say = translateSeat(t)
        if (status.kind === 'loading') return h('div', { style: styles.status }, say('statusLoading'))
        if (status.kind !== 'ready') return h('div', { style: styles.status }, say('statusMissing'))
        const data = status.data ?? {}
        const line = (labelKey, value) => h('div', null,
          h('span', { style: { opacity: 0.6 } }, `${say(labelKey)}: `),
          h('span', null, String(value ?? '—')),
        )
        return h('div', { style: styles.status },
          line('statusProfile', data.profile),
          ' · ',
          h('span', { style: { opacity: 0.6 } }, `${say('statusDsh')}: `),
          h('span', null, String(data.dshVersion ?? '—')),
          ' · ',
          h('span', { style: { opacity: 0.6 } }, `${say('statusPlatform')}: `),
          h('span', null, String(data.platform ?? '—')),
        )
      }

      /**
       * The page itself.
       *
       * Early-returns a sentence rather than a half-built form when the Host
       * does not serve the namespace: an editable-looking row that cannot save
       * is worse than a line saying why.
       */
      function ModpackSection(props) {
        const { form, t } = props
        const say = translateSeat(t)
        const snapshot = useFormSnapshot(form)
        const status = useStatus()
        const writer = useWriter(form, say)

        if (form === undefined || snapshot?.status === 'unavailable') {
          return h('div', { style: styles.page },
            h('h2', { style: styles.heading }, say('section')),
            h('p', { style: styles.intro }, say('unavailable')),
          )
        }
        if (snapshot === undefined || snapshot.status === 'loading') {
          return h('div', { style: styles.page },
            h('h2', { style: styles.heading }, say('section')),
            h('p', { style: styles.intro }, say('loading')),
          )
        }

        const value = snapshot.value ?? {}
        const writable = snapshot.writable === true
        const rows = FIELDS.map((field, index) => {
          const last = index === FIELDS.length - 1
          const rowStyle = last ? { ...styles.row, ...styles.rowLast } : styles.row
          const shared = {
            name: field.key,
            titleKey: field.titleKey,
            hintKey: field.hintKey,
            busy: writer.busy || !writable,
            t: say,
          }
          if (field.kind === 'boolean') {
            return h('div', { key: field.key, style: rowStyle },
              h(BooleanRow, { ...shared, checked: value[field.key] === true, onChange: (next) => void writer.commit(field.key, next) }),
            )
          }
          if (field.kind === 'choice') {
            return h('div', { key: field.key, style: rowStyle },
              h(ChoiceRow, { ...shared, value: value[field.key], options: field.options, onChange: (next) => void writer.commit(field.key, next) }),
            )
          }
          const number = Number(value[field.key])
          const invalid = !Number.isInteger(number) || number < field.min
          return h('div', { key: field.key, style: rowStyle },
            h(NumberRow, { ...shared, value: value[field.key], min: field.min, invalid, onChange: (next) => void writer.commit(field.key, next) }),
          )
        })

        return h('div', { style: styles.page },
          h('h2', { style: styles.heading }, say('section')),
          h('p', { style: styles.intro }, say('intro')),
          writable ? null : h('p', { style: styles.hint }, say('readOnly')),
          ...rows,
          writer.outcome === undefined ? null : h('div', {
            role: writer.outcome.kind === 'saved' ? 'status' : 'alert',
            style: writer.outcome.kind === 'saved' ? styles.notice : styles.alert,
          }, writer.outcome.kind === 'saved'
            ? say('saved')
            : writer.outcome.kind === 'refused'
              ? say('refused')
              : `${say('transport')}${writer.outcome.message}`),
          h('div', { style: styles.status },
            h('div', { style: { fontWeight: 600, marginBottom: 4 } }, say('statusTitle')),
            h(StatusBlock, { status, t: say }),
          ),
        )
      }

      return {
        name: 'dsh-modpack-client',
        inject: ['slots', 'locale'],

        apply(ctx) {
          // The dictionary and the slot registration are separate effects: a
          // Host that composes `slots` but not `locale` (or a headless check
          // harness with a bare locale service) must still get the page, so the
          // locale effect is skipped rather than thrown through.
          ctx.effect(() => {
            if (typeof ctx.locale?.register !== 'function') return undefined
            return ctx.locale.register(NS, { zh, en })
          }, `${NS}: dictionaries`)

          // `configForms` may be absent (a Host-only profile still applies this
          // bundle). Early-return instead of throwing, or the whole bundle dies.
          const forms = typeof ctx.get === 'function' ? ctx.get('configForms') : ctx.configForms
          if (forms === undefined || typeof forms.get !== 'function') return
          const form = forms.get(ENTRY_ID)
          if (form === undefined) return

          // The nav label and the injected `t` are thunks: `settings.section`
          // re-reads them on every projection, so resolving the active locale
          // inside them follows a locale change without re-registering.
          const locale = () => {
            const observed = ctx.locale?.getSnapshot?.().active
            if (typeof observed === 'string') activeLocale = observed
            return activeLocale
          }

          ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: SECTION_ID,
            order: 120,
            label: () => translate(locale(), 'section'),
            inject: () => ({ form, t: (key) => translate(locale(), key) }),
          }, ModpackSection)), `${NS}: settings page`)
        },
      }
    },
  })
})()
