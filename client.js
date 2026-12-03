/**
 * Client module: the modpack settings row.
 *
 * One seat — a row in the settings panel's General section — because the four
 * defaults it edits are about behaviour, not about a panel of their own
 * (docs/v1-08 §5). The row is collapsed by default so the section stays short,
 * and expands into the full form plus a live summary of what the current profile
 * would pack.
 *
 * Two things this file deliberately does NOT do:
 *
 *   - It does not define the schema. The form's shape comes from the Host's
 *     `runtime.Config` (`lib/schema.js`); the client only draws fields whose
 *     paths match, and the Host validates every write. If the host does not serve
 *     the namespace, the row renders "not available" instead of a form that
 *     would silently fail on save.
 *   - It does not assume the preview endpoint exists. `/api/dsh-modpack/preview`
 *     is optional (there is no web server in a headless profile); a failed fetch
 *     hides the summary and leaves the form alone.
 *
 * The namespace must match the `cordis.patch.yml` entry id, because
 * `configForms.get(ns)` resolves by entry id.
 */
;(function () {
  'use strict'
  const NS = 'dsh-modpack'
  const PREVIEW_URL = '/api/dsh-modpack/preview'

  window.__ModuleLoader__.load({
    id: 'dsh-modpack',
    factory: function (require) {
      const React = require('react')
      const { SettingsForm, SettingsValueField } = require('@deepseek-ai/dsh-client-ui-primitives')
      const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store')

      const h = React.createElement

      /**
       * The fields the row edits, mirroring `SETTING_KEYS` in `lib/defaults.js`.
       *
       * `redact` is a closed set, so it is edited as text but validated against
       * the three values rather than accepted freely — the Host would reject a
       * typo anyway, but a client-side check says so before the round trip.
       */
      const FIELDS = [
        {
          path: ['vendorGit'],
          label: 'vendorGit',
          labelKey: 'vendorGit',
          hintKey: 'vendorGitHint',
          boolean: true,
        },
        {
          path: ['redact'],
          label: 'redact',
          labelKey: 'redact',
          hintKey: 'redactHint',
          choices: ['auto', 'all', 'none'],
        },
        {
          path: ['saveExact'],
          label: 'saveExact',
          labelKey: 'saveExact',
          hintKey: 'saveExactHint',
          boolean: true,
        },
        {
          path: ['allowPostInstall'],
          label: 'allowPostInstall',
          labelKey: 'allowPostInstall',
          hintKey: 'allowPostInstallHint',
          boolean: true,
        },
        {
          path: ['snapshotDays'],
          label: 'snapshotDays',
          labelKey: 'snapshotDays',
          hintKey: 'snapshotDaysHint',
          numeric: true,
        },
      ]

      const LOCALE = {
        zh: {
          title: '整合包',
          summary: '打包与安装时使用的默认行为。',
          unavailable: '整合包设置暂不可用：Host 还没有把这个插件条目提供出来。',
          readOnly: '这个表单当前是只读的。',
          save: '保存',
          saving: '保存中…',
          saveFailed: '保存失败：配置已被其它来源修改，刷新后重试。',
          overriddenLabel: '已改',
          resetLabel: '还原',
          invalidLabel: '不合法',
          expand: '展开设置',
          collapse: '收起',
          previewLoading: '读取当前 profile…',
          previewFailed: '预览不可用（这个 profile 没有 web 服务，或者预览路由没注册）。',
          preview: '这个 profile 现在打包会有：{plugins} 个插件、{configs} 处配置。',
          previewSkip: '跳过 DSH 自带的 {skipped} 个 bundle。',
          previewShapes: '来源：registry {registry}、git {git}、本地目录 {path}。',
          choices: '可选：auto / all / none',
          vendorGit: 'git 插件打包成 tarball',
          vendorGitHint: '关闭（默认）：git 插件保留 URL 与 commit，可审计、体积小。开启：把源码打进 vendor/，即使原仓库消失也能装。',
          redact: '打包时的脱敏模式',
          redactHint: 'auto：抹掉看起来像密钥的值（默认）。all：抹掉所有配置值。none：原样写出，含凭据。',
          saveExact: '安装时把版本写死进 package.json',
          saveExactHint: '关闭（默认）：写整合包的版本范围，之后还能 dsh plugin update。开启：写确定的版本。',
          allowPostInstall: '允许 post-install 工具',
          allowPostInstallHint: '关闭：即使被要求，modpack_run_post_install 也拒绝执行。开启：把脚本内容给用户看过之后可以执行。',
          snapshotDays: '快照保留天数',
          snapshotDaysHint: '安装前自动快照；超过这个天数的旧快照会被清理。',
        },
        en: {
          title: 'Modpack',
          summary: 'Defaults used when packing and installing.',
          unavailable: 'The modpack settings are not available yet. The plugin entry has not been served by the Host.',
          readOnly: 'This form is read-only right now.',
          save: 'Save',
          saving: 'Saving…',
          saveFailed: 'Save failed: the configuration changed elsewhere, refresh and retry.',
          overriddenLabel: 'changed',
          resetLabel: 'reset',
          invalidLabel: 'invalid',
          expand: 'Show settings',
          collapse: 'Hide',
          previewLoading: 'Reading this profile…',
          previewFailed: 'Preview unavailable (no web server in this profile, or the preview route is not registered).',
          preview: 'Packing this profile now would contain {plugins} plugins and {configs} configured entries.',
          previewSkip: 'It skips {skipped} bundles DSH itself provides.',
          previewShapes: 'Sources: {registry} registry, {git} git, {path} local directory.',
          choices: 'one of: auto / all / none',
          vendorGit: 'Archive git plugins as tarballs',
          vendorGitHint: 'Off (default): a git plugin keeps its URL and commit — auditable and small. On: its source is archived into vendor/ so the pack installs even if the repository disappears.',
          redact: 'Redaction mode when packing',
          redactHint: 'auto: strip values that look like secrets (default). all: strip every value. none: write everything, including credentials.',
          saveExact: 'Pin installed versions in package.json',
          saveExactHint: 'Off (default): the pack\'s version range is written, so `dsh plugin update` still moves. On: the exact version is written.',
          allowPostInstall: 'Allow the post-install tool',
          allowPostInstallHint: 'Off: modpack_run_post_install refuses even when asked. On: it may run, after the script contents are shown.',
          snapshotDays: 'Keep snapshots for (days)',
          snapshotDaysHint: 'A snapshot is taken before every install; older ones are pruned past this age.',
        },
      }

      const parseBoolean = (text) => {
        const value = text.trim().toLowerCase()
        if (value === 'true' || value === '1' || value === 'yes' || value === 'on') return true
        if (value === 'false' || value === '0' || value === 'no' || value === 'off') return false
        return undefined
      }

      const keyOf = (path) => path.join('.')

      const valueAt = (value, path) => {
        let node = value
        for (const key of path) {
          if (node === undefined || node === null) return undefined
          node = node[key]
        }
        return node
      }

      const formatValue = (field, value) => {
        if (value === undefined || value === null) return ''
        if (field.boolean) return value === true ? 'true' : value === false ? 'false' : String(value)
        return String(value)
      }

      /** Parse one draft. Empty clears the field; an unknown choice is invalid, not coerced. */
      function parseDraft(field, text) {
        const trimmed = text.trim()
        if (field.boolean) {
          const parsed = parseBoolean(trimmed)
          return parsed === undefined ? { invalid: true } : { value: parsed }
        }
        if (trimmed === '') return { value: undefined }
        if (field.numeric) {
          const number = Number(trimmed)
          if (!Number.isFinite(number)) return { invalid: true }
          // `snapshotDays` is a day count; 0 or a negative would disable pruning
          // and read as "keep forever", which is not what a blank means.
          if (number < 1) return { invalid: true }
          return { value: Math.floor(number) }
        }
        if (Array.isArray(field.choices) && !field.choices.includes(trimmed)) return { invalid: true }
        return { value: trimmed }
      }

      /** Form model: text drafts in, settings path ops out. */
      function createController(form, t) {
        const store = createSnapshotStore({ draft: {}, saving: false, failed: false })
        const unsubscribe = form.subscribe(() => store.update(() => {}))

        // Memoized projection: React's useSyncExternalStore throws
        // "The result of getSnapshot should be cached" if this returns a new
        // object on every call while nothing changed.
        let cachedView = null
        let cachedFormSnapshot = null
        let cachedStoreState = null

        const projection = () => {
          const snapshot = form.getSnapshot()
          const state = store.getSnapshot()
          if (cachedView !== null && cachedFormSnapshot === snapshot && cachedStoreState === state) return cachedView

          const { draft, saving, failed } = state
          const available = snapshot.status === 'ready'
          const writable = available && snapshot.writable === true

          const fields = FIELDS.map((field) => {
            const key = keyOf(field.path)
            const current = formatValue(field, valueAt(snapshot.value, field.path))
            const staged = draft[key]
            const text = staged === undefined ? current : staged
            const parsed = staged === undefined ? { value: null } : parseDraft(field, staged)
            const base = valueAt(snapshot.base, field.path)
            const user = valueAt(snapshot.user, field.path)
            return {
              field,
              key,
              text,
              invalid: parsed.invalid === true,
              edited: staged !== undefined && staged !== current,
              overridden: user !== undefined && JSON.stringify(user) !== JSON.stringify(base),
            }
          })

          const dirty = fields.some((item) => item.edited && !item.invalid)
          const invalid = fields.some((item) => item.invalid)
          cachedFormSnapshot = snapshot
          cachedStoreState = state
          cachedView = {
            available, writable, dirty, invalid, saving, failed, fields, t,
            revision: snapshot.revision,
          }
          return cachedView
        }

        const edit = (field, text) => store.update((state) => {
          state.draft[keyOf(field.path)] = text
          state.failed = false
        })

        const resetField = (field) => store.update((state) => {
          delete state.draft[keyOf(field.path)]
          state.failed = false
        })

        const save = async () => {
          const view = projection()
          if (!view.writable || view.invalid || !view.dirty) return
          const ops = []
          for (const item of view.fields) {
            if (!item.edited || item.invalid) continue
            const parsed = parseDraft(item.field, item.text)
            if (parsed.value === undefined) ops.push({ op: 'unset', path: item.field.path })
            else ops.push({ op: 'set', path: item.field.path, value: parsed.value })
          }
          if (ops.length === 0) return
          store.update((state) => { state.saving = true; state.failed = false })
          const ok = await form.mutate(ops, view.revision)
          store.update((state) => {
            state.saving = false
            if (ok) state.draft = {}
            else state.failed = true
          })
        }

        const discard = () => store.update((state) => {
          state.draft = {}
          state.failed = false
        })

        return {
          store,
          projection,
          actions: { edit, resetField, save, discard },
          dispose: () => unsubscribe(),
        }
      }

      /**
       * "What would this pack?" — read from the Host, never guessed here.
       *
       * The numbers come from the same `planPlugins` the packer uses, so a
       * preview that disagreed with the actual output is impossible rather than
       * merely unlikely.
       */
      function usePreview(active) {
        const [preview, setPreview] = React.useState({ status: 'idle' })
        React.useEffect(() => {
          if (active !== true) return undefined
          let cancelled = false
          setPreview({ status: 'loading' })
          fetch(PREVIEW_URL, { headers: { accept: 'application/json' } })
            .then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
            .then((body) => {
              if (cancelled) return
              if (body?.ok !== true) throw new Error('preview refused')
              setPreview({ status: 'ready', data: body.data })
            })
            .catch(() => {
              if (!cancelled) setPreview({ status: 'failed' })
            })
          return () => { cancelled = true }
        }, [active])
        return preview
      }

      function previewLine(view, preview) {
        if (preview.status === 'loading') return view.t('previewLoading')
        if (preview.status !== 'ready') return view.t('previewFailed')
        const data = preview.data ?? {}
        const shapes = data.byShape ?? {}
        return [
          view.t('preview', { plugins: data.plugins?.length ?? 0, configs: data.bundles ?? 0 }),
          view.t('previewSkip', { skipped: data.skipped?.length ?? 0 }),
          view.t('previewShapes', {
            registry: shapes.registry ?? 0,
            git: shapes.git ?? 0,
            path: (shapes.link ?? 0) + (shapes.path ?? 0),
          }),
        ].join(' ')
      }

      function formBody(view, actions) {
        const t = view.t
        const labels = {
          unavailable: t('unavailable'),
          readOnly: t('readOnly'),
          saveFailed: view.failed ? t('saveFailed') : '',
          save: t('save'),
          saving: t('saving'),
        }

        const fieldNodes = view.fields.map((item) => h(SettingsValueField, {
          id: item.key,
          key: item.key,
          label: t(item.field.labelKey),
          hint: `${t(item.field.hintKey)}${Array.isArray(item.field.choices) ? `（${t('choices')}）` : ''}`,
          numeric: item.field.numeric === true,
          disabled: !view.writable || view.saving,
          text: item.text,
          overridden: item.overridden,
          invalid: item.invalid,
          overriddenLabel: t('overriddenLabel'),
          resetLabel: t('resetLabel'),
          invalidLabel: t('invalidLabel'),
          onEdit: (text) => actions.edit(item.field, text),
          onReset: () => actions.resetField(item.field),
        }))

        return h(SettingsForm, {
          labels,
          state: {
            available: true,
            writable: view.writable,
            dirty: view.dirty,
            invalid: view.invalid,
            saving: view.saving,
          },
          onSave: actions.save,
          onDiscard: actions.discard,
        }, fieldNodes)
      }

      /** The one seat: a collapsible row in the settings panel's General section. */
      function GeneralRow(props) {
        const view = props.useModpackSettings((state) => state)
        const [expanded, setExpanded] = React.useState(false)
        const preview = usePreview(expanded)
        const t = view.t

        const head = h('button', {
          key: 'head',
          type: 'button',
          onClick: () => setExpanded((value) => !value),
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            width: '100%',
            padding: '8px 4px',
            background: 'transparent',
            border: 'none',
            cursor: 'pointer',
            font: 'inherit',
            color: 'inherit',
            textAlign: 'left',
          },
        },
          h('span', { style: { fontWeight: 600 } }, t('title')),
          h('span', { style: { opacity: 0.6, fontSize: 12 } }, t('summary')),
          h('span', { style: { marginLeft: 'auto', opacity: 0.6, fontSize: 12 } }, expanded ? t('collapse') : t('expand')),
        )

        if (!expanded) {
          return h('div', { style: { borderBottom: '1px solid var(--dsw-divider, rgba(128,128,128,0.2))' } }, head)
        }

        return h('div', { style: { borderBottom: '1px solid var(--dsw-divider, rgba(128,128,128,0.2))' } },
          head,
          h('div', { style: { padding: '0 4px 12px' } },
            h('div', { style: { opacity: 0.75, fontSize: 12, paddingBottom: 8 } }, t('summary')),
            h('div', { style: { opacity: 0.6, fontSize: 12, paddingBottom: 12 } }, previewLine(view, preview)),
            view.available === false
              ? h('div', { style: { opacity: 0.75 } }, t('unavailable'))
              : formBody(view, props),
          ),
        )
      }

      function apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh: LOCALE.zh, en: LOCALE.en }), `${NS}: dictionaries`)
        const t = ctx.locale.bind(NS)

        ctx.effect(() => {
          let controller
          try {
            controller = createController(ctx.configForms.get(NS), t)
          } catch (error) {
            console?.warn?.(`${NS}: config form unavailable`, error)
            return
          }

          const injectFace = () => ({
            hooks: {
              modpackSettings: {
                getSnapshot: () => controller.projection(),
                subscribe: (listener) => controller.store.subscribe(listener),
              },
            },
            ...controller.actions,
          })

          // The row only makes sense while the Host serves our namespace; the
          // settings service only serves an entry that declares the schema.
          const dispose = ctx.configForms.whileServed([NS], () => ctx.slots.inject(
            'settings.general.item',
            () => ctx.slots.register({
              name: 'settings.general.item',
              id: NS,
              order: 30,
              locale: NS,
              inject: injectFace,
            }, GeneralRow),
          ))

          return () => {
            try {
              dispose?.()
            } catch {
              /* ignore */
            }
            try {
              controller.dispose()
            } catch {
              /* ignore */
            }
          }
        }, `${NS}: settings row`)
      }

      return { inject: ['slots', 'locale', 'configForms'], apply }
    },
  })
})()
