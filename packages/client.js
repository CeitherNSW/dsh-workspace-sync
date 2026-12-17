/**
 * dsh-workspace-sync — Client half.
 *
 * Two seats:
 *   - a status pill under the composer (conversation.composer.dock),
 *   - a full section in the Settings panel (settings.section).
 *
 * The browser talks to the bundled Host half through a same-origin read-only
 * HTTP route, because a build-less third-party bundle cannot ship the generated
 * Typert Remote contract the Client requires.
 */

window.__ModuleLoader__.load({
  id: 'dsh-workspace-sync',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const STATUS_URL = '/dsh-workspace-sync/status'
    const SYNC_URL = '/dsh-workspace-sync/sync'
    const CONFIG_URL = '/dsh-workspace-sync/config'
    const GUARD_HEADER = 'x-dsh-workspace-sync'
    const POLL_MS = 15000

    const DICT = {
      en: {
        'panel.title': 'Workspace sync',
        'panel.subtitle': 'Mirrors the harness home directory to a git remote.',
        'panel.refresh': 'Refresh',
        'panel.syncNow': 'Sync now',
        'panel.syncing': 'Syncing…',
        'panel.configure': 'Configure in Settings',
        'panel.files': 'Files',
        'panel.size': 'Size',
        'panel.lastSync': 'Last sync',
        'panel.never': 'Never',
        'panel.remote': 'Remote',
        'panel.branch': 'Branch',
        'panel.transport': 'Transport',
        'panel.device': 'Device',
        'panel.mirror': 'Mirror',
        'panel.state': 'State',
        'panel.added': 'Added',
        'panel.changed': 'Changed',
        'panel.removed': 'Removed',
        'panel.recent': 'Recent runs',
        'panel.ok': "ok",
        'panel.failed': "failed",
        'panel.noRuns': "No sync has run yet.",
        'settings.saving': "Saving…",
        'error.unconfigured': "No git remote is configured. Fill in the remote and token below, then Save.",
        'error.disabled': "Sync is turned off. Enable it below to start syncing.",
        'error.hintToken': "Check the access token: it needs Contents read and write on that repository.",
        'error.hintRemote': "Check the remote URL and that the repository exists and is reachable.",
        'error.hintNetwork': "Check the network connection, then press Sync now again.",
        'panel.notConfigured': 'Fill in the repository details below to start syncing.',
        'panel.routeUnavailable':
          'The Host half is not reachable from this page. Reopen the app or check that the plugin is enabled.',
        'status.idle': 'Idle',
        'status.scanning': 'Scanning',
        'status.copying': 'Copying',
        'status.syncing': 'Syncing',
        'status.ready': 'Up to date',
        'status.error': 'Failed',
        'status.disabled': 'Disabled',
        'status.unconfigured': 'Not configured',
        'settings.remote': 'Git remote',
        'settings.remoteHint': 'HTTPS or SSH URL of a private repository that holds the mirror.',
        'settings.branch': 'Branch',
        'settings.token': 'Access token',
        'settings.tokenHint': 'Stored in the harness credential store. Leave blank to keep the current token.',
        'settings.interval': 'Interval (minutes)',
        'settings.intervalHint': '0 disables the periodic push. Turn events still apply when automatic sync is on.',
        'settings.autoSync': 'Sync automatically',
        'settings.enabled': 'Enabled',
        'settings.save': 'Save',
        'settings.saved': 'Saved',
      },
      zh: {
        'panel.title': '工作区同步',
        'panel.subtitle': '把 Harness 主目录镜像到 git 远端。',
        'panel.refresh': '刷新',
        'panel.syncNow': '立即同步',
        'panel.syncing': '同步中…',
        'panel.configure': '在设置中配置',
        'panel.files': '文件数',
        'panel.size': '大小',
        'panel.lastSync': '最近同步',
        'panel.never': '从未',
        'panel.remote': '远端',
        'panel.branch': '分支',
        'panel.transport': '传输方式',
        'panel.device': '设备',
        'panel.mirror': '镜像',
        'panel.state': '状态',
        'panel.added': '新增',
        'panel.changed': '变更',
        'panel.removed': '删除',
        'panel.recent': '最近记录',
        'panel.ok': "成功",
        'panel.failed': "失败",
        'panel.noRuns': "尚未执行过同步。",
        'settings.saving': "保存中…",
        'error.unconfigured': "尚未配置 git 远端。请在下方填写远端地址与令牌后点击保存。",
        'error.disabled': "同步已关闭，请在下方启用后再试。",
        'error.hintToken': "请检查访问令牌：需要该仓库的「内容 读写」权限。",
        'error.hintRemote': "请检查远端地址，并确认该仓库存在且可访问。",
        'error.hintNetwork': "请检查网络连接，然后再次点击「立即同步」。",
        'panel.notConfigured': '请在下方填写仓库信息后开始同步。',
        'panel.routeUnavailable': '当前页面无法访问主进程，请重新打开应用或确认插件已启用。',
        'status.idle': '空闲',
        'status.scanning': '扫描中',
        'status.copying': '复制中',
        'status.syncing': '同步中',
        'status.ready': '已是最新',
        'status.error': '失败',
        'status.disabled': '已停用',
        'status.unconfigured': '未配置',
        'settings.remote': 'Git 远端',
        'settings.remoteHint': '存放镜像的私有仓库地址，支持 HTTPS 或 SSH。',
        'settings.branch': '分支',
        'settings.token': '访问令牌',
        'settings.tokenHint': '保存在 harness 凭据库中；留空表示沿用已保存的令牌。',
        'settings.interval': '同步间隔（分钟）',
        'settings.intervalHint': '填 0 表示不按固定间隔推送；开启自动同步后仍会在每轮对话结束时推送。',
        'settings.autoSync': '自动同步',
        'settings.enabled': '启用',
        'settings.save': '保存',
        'settings.saved': '已保存',
      },
    }

    const NS = 'dshWorkspaceSync'

    /**
     * Resolve the active locale id from a `LocaleSnapshot`.
     *
     * The live snapshot shape is `{ active, locales, revision }`; the extra
     * fields are tolerated so a snapshot change cannot silently pin English.
     */
    function activeLocaleId(ctx) {
      try {
        const snapshot = ctx.locale?.getLocale?.() ?? ctx.locale?.getSnapshot?.()
        const raw =
          snapshot?.active ??
          snapshot?.locale ??
          snapshot?.id ??
          snapshot?.language ??
          ''
        // `active` may be an id string or a descriptor object.
        const id = typeof raw === 'object' && raw !== null ? (raw.id ?? raw.locale ?? '') : raw
        return String(id)
      } catch {
        return ''
      }
    }

    /**
     * Build the translate function.
     *
     * The dictionary is keyed by the locale service, and the returned `t` reads
     * the *current* locale on every call, so a runtime locale switch re-renders
     * correctly instead of freezing the table at apply time.
     */
    function createTranslate(ctx) {
      const disposers = []
      try {
        const a = ctx.locale?.register?.(NS, 'en', DICT.en)
        const b = ctx.locale?.register?.(NS, 'zh', DICT.zh)
        for (const dispose of [a, b]) if (typeof dispose === 'function') disposers.push(dispose)
      } catch {
        /* the built-in dictionary below still works */
      }
      let bound
      try {
        bound = ctx.locale?.bind?.(NS)
      } catch {
        bound = undefined
      }
      const t = (key) => {
        // Prefer the service's own translator once it knows our namespace.
        if (typeof bound === 'function') {
          try {
            const value = bound(key)
            if (typeof value === 'string' && value !== key) return value
          } catch {
            /* fall back to the built-in table */
          }
        }
        const table = DICT[activeLocaleId(ctx).toLowerCase().startsWith('zh') ? 'zh' : 'en'] ?? DICT.en
        return table[key] ?? DICT.en[key] ?? key
      }
      t.dispose = () => {
        for (const dispose of disposers) {
          try {
            dispose()
          } catch {
            /* a failed withdrawal must not break unload */
          }
        }
      }
      return t
    }

    function humanBytes(bytes) {
      const value = Number(bytes) || 0
      if (value < 1024) return `${value} B`
      if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`
      if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MiB`
      return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GiB`
    }

    function shortTime(iso, fallback) {
      if (!iso) return fallback
      try {
        return new Date(iso).toLocaleString()
      } catch {
        return fallback
      }
    }

    function stateTone(state, configured, enabled) {
      if (enabled === false) return 'idle'
      if (!configured) return 'warn'
      if (state === 'error') return 'error'
      if (state === 'ready') return 'success'
      if (state === 'idle') return 'idle'
      return 'busy'
    }

    function toneColor(tone) {
      if (tone === 'success') return 'var(--dsw-alias-state-success-primary)'
      if (tone === 'error') return 'var(--dsw-alias-state-error-primary)'
      if (tone === 'warn') return 'var(--dsw-alias-state-warn-primary)'
      if (tone === 'busy') return 'var(--dsw-alias-brand-primary)'
      return 'var(--dsw-alias-state-idle-primary)'
    }

    async function readStatus(signal) {
      const response = await fetch(STATUS_URL, { credentials: 'same-origin', signal })
      if (!response.ok) throw new Error(`status ${response.status}`)
      const payload = await response.json()
      return payload?.snapshot ?? null
    }

    async function requestSync(signal) {
      const response = await fetch(SYNC_URL, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { [GUARD_HEADER]: '1', 'content-type': 'application/json' },
        body: '{}',
        signal,
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok) {
        throw new Error(payload?.error ?? `sync ${response.status}`)
      }
      if (payload?.ok !== true) {
        // A run that was skipped on purpose is not a transport failure, so it
        // is reported by reason instead of a bare status code.
        const skipped = payload?.result?.skipped
        throw new Error(payload?.result?.error ?? (skipped ? `skipped:${skipped}` : `sync ${response.status}`))
      }
      return payload
    }

    async function requestSaveConfig(body) {
      const response = await fetch(CONFIG_URL, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { [GUARD_HEADER]: '1', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok) throw new Error(payload?.error ?? `config ${response.status}`)
      if (Array.isArray(payload?.rejected) && payload.rejected.length > 0) {
        throw new Error(payload.rejected.join('; '))
      }
      return payload
    }

    function useSyncStatus(intervalMs) {
      const [snapshot, setSnapshot] = React.useState(null)
      const [failure, setFailure] = React.useState(null)
      const [busy, setBusy] = React.useState(false)

      const refresh = React.useCallback(async (signal) => {
        try {
          const next = await readStatus(signal)
          setSnapshot(next)
          setFailure(null)
        } catch (error) {
          if (error?.name !== 'AbortError') setFailure(error?.message ?? String(error))
        }
      }, [])

      React.useEffect(() => {
        const controller = new AbortController()
        refresh(controller.signal)
        const timer = setInterval(() => refresh(controller.signal), intervalMs)
        return () => {
          controller.abort()
          clearInterval(timer)
        }
      }, [refresh, intervalMs])

      const runSync = React.useCallback(async () => {
        setBusy(true)
        // A sync of a large home takes minutes; without a deadline a hung Host
        // would pin the button on "Syncing…" forever.
        const controller = new AbortController()
        const deadline = setTimeout(() => controller.abort(), 15 * 60000)
        try {
          const payload = await requestSync(controller.signal)
          if (payload?.snapshot) setSnapshot(payload.snapshot)
          setFailure(null)
        } catch (error) {
          setFailure(
            error?.name === 'AbortError' ? 'sync timed out after 15 minutes' : error?.message ?? String(error),
          )
        } finally {
          clearTimeout(deadline)
          setBusy(false)
        }
      }, [])

      return { snapshot, failure, busy, refresh, runSync }
    }

    const styles = {
      wrap: { display: 'flex', flexDirection: 'column', gap: '12px', padding: '4px 0' },
      head: { display: 'flex', alignItems: 'baseline', gap: '8px', justifyContent: 'space-between' },
      title: { color: 'var(--dsw-alias-label-primary)', fontSize: '14px', fontWeight: 600 },
      subtitle: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' },
      card: {
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '10px',
        background: 'var(--dsw-alias-bg-layer-2)',
        padding: '12px',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
      },
      row: { display: 'flex', justifyContent: 'space-between', gap: '12px', fontSize: '12px' },
      key: { color: 'var(--dsw-alias-label-secondary)' },
      value: {
        color: 'var(--dsw-alias-label-primary)',
        fontVariantNumeric: 'tabular-nums',
        textAlign: 'right',
        wordBreak: 'break-all',
      },
      button: {
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '8px',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        cursor: 'pointer',
        fontSize: '12px',
        padding: '5px 10px',
      },
      buttonPrimary: {
        border: '1px solid transparent',
        borderRadius: '8px',
        background: 'var(--dsw-alias-brand-primary)',
        color: '#fff',
        cursor: 'pointer',
        fontSize: '12px',
        padding: '5px 12px',
      },
      rowList: { display: 'flex', gap: '8px', flexWrap: 'wrap' },
      dot: (tone) => ({
        width: '8px',
        height: '8px',
        borderRadius: '50%',
        background: toneColor(tone),
        flex: '0 0 auto',
      }),
      pill: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '999px',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
        fontSize: '11px',
        padding: '3px 10px',
      },
      pillBusy: { cursor: 'progress', opacity: 0.7 },
      valueRow: { display: 'inline-flex', alignItems: 'center', gap: '6px', justifyContent: 'flex-end' },
      progressTrack: {
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '999px',
        height: '4px',
        overflow: 'hidden',
        width: '100%',
      },
      progressFill: {
        background: 'var(--dsw-alias-brand-primary)',
        height: '100%',
        width: '35%',
      },
      alert: {
        border: '1px solid var(--dsw-alias-state-error-primary)',
        borderRadius: '8px',
        color: 'var(--dsw-alias-state-error-primary)',
        fontSize: '12px',
        padding: '8px 10px',
        wordBreak: 'break-word',
      },
      note: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: 1.6 },
      field: { display: 'flex', flexDirection: 'column', gap: '4px' },
      input: {
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '8px',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '12px',
        padding: '6px 8px',
        width: '100%',
        boxSizing: 'border-box',
      },
      hint: { color: 'var(--dsw-alias-label-secondary)', fontSize: '11px', lineHeight: 1.5 },
      toggle: {
        alignItems: 'center',
        color: 'var(--dsw-alias-label-primary)',
        display: 'inline-flex',
        fontSize: '12px',
        gap: '6px',
      },
      okNote: { color: 'var(--dsw-alias-state-success-primary)', fontSize: '12px' },
      errorNote: { color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px' },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '11px' },
    }

    function statusLabel(t, snapshot, failed) {
      // A failure outranks any stale snapshot, so a red indicator can never be
      // labelled "Idle" or "Up to date".
      if (failed) return t('status.error')
      if (!snapshot) return t('status.idle')
      if (snapshot.enabled === false) return t('status.disabled')
      if (!snapshot.configured) return t('status.unconfigured')
      if (snapshot.lastError) return t('status.error')
      const key = `status.${snapshot.state}`
      const localized = t(key)
      return localized === key ? t('status.idle') : localized
    }

    /** Turn a raw Host/git failure into something the user can act on. */
    function explainFailure(t, message) {
      const text = String(message ?? '')
      if (text.startsWith('skipped:unconfigured')) return t('error.unconfigured')
      if (text.startsWith('skipped:disabled')) return t('error.disabled')
      if (text.startsWith('skipped:')) return `${t('status.error')}: ${text.slice(8)}`
      if (/auth|401|403|credential|permission|denied/i.test(text)) return `${text}\n${t('error.hintToken')}`
      if (/could not resolve|not found|404|repository|does not appear to be a git/i.test(text)) {
        return `${text}\n${t('error.hintRemote')}`
      }
      if (/network|timeout|timed out|could not connect|unreachable/i.test(text)) return `${text}\n${t('error.hintNetwork')}`
      return text
    }

    function InfoRow(t, label, value) {
      return h('div', { key: label, style: styles.row }, [
        h('span', { key: 'k', style: styles.key }, label),
        h('span', { key: 'v', style: styles.value }, value),
      ])
    }

    function StatusPill(props) {
      const t = props.t ?? ((key) => key)
      const { snapshot, failure, busy, runSync } = useSyncStatus(POLL_MS)
      const tone = failure ? 'error' : stateTone(snapshot?.state, snapshot?.configured, snapshot?.enabled)
      const text = busy ? t('panel.syncing') : statusLabel(t, snapshot, failure)
      const hint = explainFailure(t, failure ?? snapshot?.lastError) || t('panel.subtitle')
      return h(
        'button',
        {
          type: 'button',
          style: { ...styles.pill, ...(busy ? styles.pillBusy : {}) },
          disabled: busy,
          'aria-label': `${t('panel.title')}: ${text}. ${t('panel.syncNow')}`,
          title: hint,
          onClick: () => {
            if (!busy) runSync()
          },
        },
        [h('span', { key: 'dot', style: styles.dot(tone) }), h('span', { key: 'text' }, text)],
      )
    }

    function SyncSection(props) {
      const t = props.t ?? ((key) => key)
      const { snapshot, failure, busy, refresh, runSync } = useSyncStatus(POLL_MS)
      const ready = snapshot !== null
      const unconfigured = ready && snapshot.configured === false
      const tone = failure ? 'error' : stateTone(snapshot?.state, snapshot?.configured, snapshot?.enabled)

      const header = h('div', { key: 'head', style: styles.head }, [
        h('div', { key: 'titles' }, [
          h('div', { key: 'title', style: styles.title }, t('panel.title')),
          h('div', { key: 'sub', style: styles.subtitle }, t('panel.subtitle')),
        ]),
        h('div', { key: 'actions', style: styles.rowList }, [
          h(
            'button',
            { key: 'refresh', type: 'button', style: styles.button, onClick: () => refresh() },
            t('panel.refresh'),
          ),
          h(
            'button',
            {
              key: 'sync',
              type: 'button',
              style: styles.buttonPrimary,
              disabled: busy,
              onClick: () => {
                if (!busy) runSync()
              },
            },
            busy ? t('panel.syncing') : t('panel.syncNow'),
          ),
        ]),
      ])

      if (!ready) {
        return h('div', { style: styles.wrap }, [
          header,
          h('div', { key: 'note', style: styles.note }, failure ? t('panel.routeUnavailable') : t('panel.subtitle')),
        ])
      }

      const lastRun = snapshot.lastSync ?? null
      // While a run is in flight the Host reports its phase and live counts, so
      // the user sees real progress instead of a frozen button.
      const stateValue = busy
        ? t(`status.${snapshot.state}`) : statusLabel(t, snapshot, failure)
      const rows = [
        InfoRow(t, t('panel.state'), stateValue),
        InfoRow(t, t('panel.transport'), String(snapshot.transport ?? 'git')),
        InfoRow(t, t('panel.remote'), snapshot.remote || '—'),
        InfoRow(t, t('panel.branch'), String(snapshot.branch ?? 'main')),
        InfoRow(t, t('panel.device'), String(snapshot.deviceId ?? '—')),
        InfoRow(t, t('panel.files'), String(snapshot.files ?? 0)),
        InfoRow(t, t('panel.size'), humanBytes(snapshot.bytes)),
        InfoRow(t, t('panel.lastSync'), shortTime(snapshot.lastSyncAt, t('panel.never'))),
      ]
      if (lastRun) {
        rows.push(
          InfoRow(
            t,
            `${t('panel.added')} / ${t('panel.changed')} / ${t('panel.removed')}`,
            `${lastRun.added ?? 0} / ${lastRun.changed ?? 0} / ${lastRun.removed ?? 0}`,
          ),
        )
      }

      const key = String(lastRun?.at ?? snapshot.lastSyncAt ?? 'never')

      return h('div', { style: styles.wrap }, [
        header,
        unconfigured
          ? h('div', { key: 'unconfigured', style: styles.note }, t('panel.notConfigured'))
          : null,
        h(SyncForm, { key: 'form', t, snapshot, onSaved: refresh }),
        busy ? h(ProgressBar, { key: 'progress', t, label: t('panel.syncing') }) : null,
        failure || snapshot.lastError
          ? h(
              'div',
              { key: 'error', style: styles.alert, role: 'alert' },
              explainFailure(t, failure ?? snapshot.lastError),
            )
          : null,
        // The status dot belongs beside the State row it describes, not as a
        // stray child of the column-flex card.
        h('div', { key: 'card', style: styles.card }, [
          h('div', { key: 'state', style: styles.row }, [
            h('span', { key: 'k', style: styles.key }, t('panel.state')),
            h('span', { key: 'v', style: styles.valueRow }, [
              h('span', { key: 'dot', style: styles.dot(tone), 'aria-hidden': 'true' }),
              h('span', { key: 'label' }, stateValue),
            ]),
          ]),
          ...rows.slice(1),
        ]),
        h('div', { key: 'recent', style: styles.title }, t('panel.recent')),
        (snapshot.history ?? []).length === 0
          ? h('div', { key: 'no-runs', style: styles.note }, t('panel.noRuns'))
          : h(
              'div',
              { key: 'runs', style: styles.card },
              (snapshot.history ?? []).slice(0, 5).map((run, index) =>
                h('div', { key: `${key}-${index}`, style: styles.row }, [
                  h('span', { key: 'k', style: { ...styles.key, ...styles.mono } }, shortTime(run.finishedAt ?? run.at, '—')),
                  h(
                    'span',
                    { key: 'v', style: { ...styles.value, ...styles.mono } },
                    `${run.ok ? t('panel.ok') : t('panel.failed')} · +${run.added ?? 0} ~${run.changed ?? 0} -${run.removed ?? 0}${run.pushed ? ' ↑' : ''}`,
                  ),
                ]),
              ),
            ),
      ])
    }

    /**
     * An indeterminate progress bar: the Host reports a phase, not a
     * percentage, so the bar must not imply measurable progress.
     */
    function ProgressBar(props) {
      return h(
        'div',
        { style: styles.progressTrack, role: 'progressbar', 'aria-label': props.label },
        h('div', { style: styles.progressFill }),
      )
    }

    /**
     * The editable surface: ordinary fields go through the config editor, the
     * token through the credential store, so no secret ever lands in a config
     * file. The form never shows a stored secret back to the page.
     */
    function SyncForm(props) {
      const t = props.t
      const snapshot = props.snapshot ?? {}
      const [remote, setRemote] = React.useState(snapshot.remote ?? '')
      const [branch, setBranch] = React.useState(snapshot.branch ?? 'main')
      const [intervalMinutes, setIntervalMinutes] = React.useState(String(snapshot.intervalMinutes ?? 0))
      const [autoSync, setAutoSync] = React.useState(Boolean(snapshot.autoSync))
      const [enabled, setEnabled] = React.useState(snapshot.enabled !== false)
      const [token, setToken] = React.useState('')
      const [state, setState] = React.useState('idle')
      const [note, setNote] = React.useState(null)

      // A snapshot arriving from the Host is the source of truth for fields the
      // user has not typed into yet.
      React.useEffect(() => {
        setRemote(snapshot.remote ?? '')
        setBranch(snapshot.branch ?? 'main')
        setIntervalMinutes(String(snapshot.intervalMinutes ?? 0))
        setAutoSync(Boolean(snapshot.autoSync))
        setEnabled(snapshot.enabled !== false)
      }, [snapshot.remote, snapshot.branch, snapshot.intervalMinutes, snapshot.autoSync, snapshot.enabled])

      const save = React.useCallback(async () => {
        setState('saving')
        setNote(null)
        const body = {
          remote: remote.trim(),
          branch: branch.trim() || 'main',
          intervalMinutes: Number(intervalMinutes) || 0,
          autoSync,
          enabled,
        }
        // An empty token field means "leave the stored token alone".
        if (token !== '') body.gitToken = token
        try {
          await requestSaveConfig(body)
          setToken('')
          setState('saved')
          await props.onSaved?.()
          setTimeout(() => setState('idle'), 2000)
        } catch (error) {
          setState('idle')
          setNote(error?.message ?? String(error))
        }
      }, [remote, branch, intervalMinutes, autoSync, enabled, token, props])

      const field = (label, control, hint) =>
        h('label', { key: label, style: styles.field }, [
          h('span', { key: 'l', style: styles.key }, label),
          control,
          hint ? h('span', { key: 'h', style: styles.hint }, hint) : null,
        ])

      const input = (value, onChange, extra = {}) =>
        h('input', {
          ...extra,
          style: styles.input,
          value,
          onChange: (event) => onChange(event.target.value),
        })

      return h('div', { key: 'formwrap', style: styles.card }, [
        field(t('settings.remote'), input(remote, setRemote, { placeholder: 'https://github.com/you/repo.git', spellCheck: false }), t('settings.remoteHint')),
        field(t('settings.branch'), input(branch, setBranch, { spellCheck: false })),
        field(
          t('settings.token'),
          input(token, setToken, { type: 'password', placeholder: '••••••••', autoComplete: 'off' }),
          t('settings.tokenHint'),
        ),
        field(t('settings.interval'), input(intervalMinutes, setIntervalMinutes, { inputMode: 'numeric' }), t('settings.intervalHint')),
        h('div', { key: 'toggles', style: styles.rowList }, [
          h(
            'label',
            { key: 'auto', style: styles.toggle },
            [
              h('input', {
                key: 'i',
                type: 'checkbox',
                checked: autoSync,
                onChange: (event) => setAutoSync(event.target.checked),
              }),
              h('span', { key: 's' }, t('settings.autoSync')),
            ],
          ),
          h(
            'label',
            { key: 'enabled', style: styles.toggle },
            [
              h('input', {
                key: 'i',
                type: 'checkbox',
                checked: enabled,
                onChange: (event) => setEnabled(event.target.checked),
              }),
              h('span', { key: 's' }, t('settings.enabled')),
            ],
          ),
        ]),
        h('div', { key: 'actions', style: styles.rowList }, [
          h(
            'button',
            {
              key: 'save',
              type: 'button',
              style: styles.buttonPrimary,
              disabled: state === 'saving',
              onClick: save,
            },
            state === 'saving' ? t('settings.saving') : t('settings.save'),
          ),
          state === 'saved'
            ? h('span', { key: 'ok', style: styles.okNote, role: 'status', 'aria-live': 'polite' }, t('settings.saved'))
            : null,
          note ? h('span', { key: 'err', style: styles.errorNote, role: 'alert' }, note) : null,
        ]),
      ])
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = createTranslate(ctx)
        // Locale registrations are effects: unloading the plugin withdraws them.
        ctx.effect(() => () => t.dispose?.())

        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'workspace-sync',
              order: 40,
              label: () => t('panel.title'),
            },
            (props) => h(SyncSection, { ...props, t }),
          ),
        )

        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            { name: 'conversation.composer.dock', id: 'workspace-sync-status', order: 30 },
            (props) => h(StatusPill, { ...props, t }),
          ),
        )
      },
    }
  },
})
