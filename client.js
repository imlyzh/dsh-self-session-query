window.__ModuleLoader__.load({
  id: '@imlyzh/dsh-self-session-query',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const namespace = 'self-session-query'
    const endpoint = 'api/self-session-query.state'
    const en = {
      'toggle.label': 'Current session query',
      'toggle.failed': 'Failed to update current session query: {message}',
      'toggle.unavailable': 'Unavailable',
    }
    const zh = {
      'toggle.label': '本会话历史查询',
      'toggle.failed': '更新本会话历史查询开关失败：{message}',
      'toggle.unavailable': '暂不可用',
    }

    const css = `
      .ssq-row {
        position: relative;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        min-height: 34px;
        padding: 0 8px;
        border-radius: var(--dsw-radius-md);
        color: var(--dsw-alias-label-primary);
        font-size: 13px;
        line-height: 20px;
      }
      .ssq-label { min-width: 0; overflow-wrap: anywhere; }
      .ssq-switch {
        position: static;
        box-sizing: border-box;
        flex: none;
        width: 36px;
        height: 20px;
        padding: 2px;
        border: 0;
        border-radius: 999px;
        corner-shape: round;
        background: var(--dsw-alias-border-l3);
        cursor: pointer;
      }
      /* The switch is the only focus target and owns the entire row. */
      .ssq-switch::after {
        content: '';
        position: absolute;
        inset: 0;
        border-radius: var(--dsw-radius-md);
      }
      .ssq-switch::before {
        content: '';
        display: block;
        width: 16px;
        height: 16px;
        border-radius: 50%;
        corner-shape: round;
        background: var(--dsw-alias-switch-thumb);
        transition: transform 120ms ease;
      }
      .ssq-switch[aria-checked=true] { background: var(--dsw-alias-brand-primary); }
      .ssq-switch[aria-checked=true]::before {
        background: var(--dsw-alias-label-primary-foreground);
        transform: translateX(16px);
      }
      .ssq-switch:disabled { opacity: 0.5; cursor: default; }
      .ssq-switch:focus-visible {
        outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
        outline-offset: 2px;
      }
      @media (hover: hover) {
        .ssq-row:has(.ssq-switch:enabled):hover { background: var(--dsw-alias-interactive-bg-hover); }
      }
      @media (prefers-reduced-motion: reduce) {
        .ssq-switch::before { transition: none; }
      }
    `

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(namespace, { en, zh }))
        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-dsh-plugin', namespace)
          style.textContent = css
          document.head.appendChild(style)
          return () => style.remove()
        })

        // Keep the confirmed value across menu unmounts. Only visible rows subscribe.
        const states = new Map()
        const listeners = new Map()
        const loading = { status: 'loading', enabled: false }
        let connection = new AbortController()

        function publish(sessionId, state) {
          states.set(sessionId, state)
          listeners.get(sessionId)?.forEach(notify => notify())
        }

        async function request(sessionId, change) {
          const { signal } = connection
          if (signal.aborted) return
          const previous = states.get(sessionId)
          const saving = change !== undefined
          if (saving && (previous?.status !== 'ready' || previous.pending)) return
          publish(sessionId, saving ? { ...previous, pending: true } : loading)
          try {
            const response = saving
              ? await fetch(endpoint, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ sessionId, enabled: change.enabled }),
                  signal,
                })
              : await fetch(endpoint + '?sessionId=' + encodeURIComponent(sessionId), { signal, cache: 'no-store' })
            if (!response.ok) {
              const reason = await response.json().catch(() => null)
              throw new Error(reason?.error || `HTTP ${response.status}`)
            }
            const state = await response.json()
            if (signal.aborted) return
            if (state?.sessionId !== sessionId || typeof state.enabled !== 'boolean') {
              throw new Error()
            }
            publish(sessionId, { status: 'ready', enabled: state.enabled })
          } catch (error) {
            if (signal.aborted) return
            publish(sessionId, saving ? previous : { status: 'error', enabled: false })
            change?.onFailure(error instanceof Error ? error.message : String(error))
          }
        }

        function subscribe(sessionId, notify) {
          if (!listeners.has(sessionId)) listeners.set(sessionId, new Set())
          const active = listeners.get(sessionId)
          active.add(notify)
          if (!states.has(sessionId) || states.get(sessionId).status === 'error') void request(sessionId)
          return () => {
            active.delete(notify)
            if (!active.size) listeners.delete(sessionId)
          }
        }

        ctx.on('connection/reset', () => {
          connection.abort()
          connection = new AbortController()
          states.clear()
          for (const sessionId of listeners.keys()) void request(sessionId)
        })
        ctx.effect(() => () => {
          connection.abort()
          listeners.clear()
          states.clear()
        })

        function SessionQueryToggle({ sessionId, locked, reportFailure, t }) {
          const state = React.useSyncExternalStore(
            React.useCallback(notify => subscribe(sessionId, notify), [sessionId]),
            () => states.get(sessionId) ?? loading,
          )
          const label = t('toggle.label')
          const disabled = locked || state.status !== 'ready' || !!state.pending
          const title = state.status === 'error' ? t('toggle.unavailable') : undefined
          return h('div', { className: 'ssq-row', title },
            h('span', { className: 'ssq-label' }, label),
            h('button', {
              type: 'button',
              role: 'switch',
              className: 'ssq-switch',
              'aria-label': label,
              'aria-checked': state.enabled,
              'aria-busy': state.status === 'loading' || !!state.pending,
              disabled,
              title,
              onClick() {
                if (disabled) return
                void request(sessionId, {
                  enabled: !state.enabled,
                  onFailure: message => reportFailure(t('toggle.failed', { message: message || t('toggle.unavailable') })),
                })
              },
            }),
          )
        }

        ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
          name: 'conversation.input.model.options',
          id: namespace,
          locale: namespace,
          order: 1,
        }, SessionQueryToggle))
      },
    }
  },
})
