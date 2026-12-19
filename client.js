/**
 * Compatibility for browsers whose URL parser leaves the authority of an
 * unknown non-special scheme in the path (Gecko bugs 1374505/1855873): every
 * `dsh-resource://…` address — files, plans, subagent chats, reviews — then
 * reads an empty `hostname`, so the resource model resolves no protocol.
 */
window.__ModuleLoader__.load({
  id: '@local/firefox-plan-preview',
  factory() {
    function planId({ type, data }) {
      if (data?.name !== 'exit_plan_mode') return
      const native = type === 'tool/call'
      if (!native && type !== 'tool/ptc-dispatch-start' && type !== 'tool/ptc-dispatch') return
      const id = native ? data.callId : data.subCallId
      if (typeof id !== 'string' || !id) return
      let args = data.arguments
      if (native) {
        if (typeof args !== 'string') return
        try { args = JSON.parse(args) }
        catch (error) { return /* Incomplete tool arguments cannot open a preview. */ }
      }
      if (typeof args?.plan === 'string' && /^#\s+\S/.test(args.plan.trim())) return id
    }

    async function latestPlan(remote, sessionId, signal) {
      const address = { kind: 'session', sessionId }
      let result = await remote.events({ address }, signal)
      if (!result.ok) throw result.error
      const throughSeq = result.value.cursor
      let beforeSeq
      while (!signal.aborted) {
        const { records, hasMore } = result.value
        for (let i = records.length - 1; i >= 0; i--) {
          const id = planId(records[i].event)
          if (id) return id
        }
        if (!hasMore) return
        const first = records[0]?.event.seq
        if (first === undefined || (beforeSeq !== undefined && first >= beforeSeq)) throw new Error('Invalid session page')
        beforeSeq = first
        result = await remote.page({ address, throughSeq, beforeSeq }, signal)
        if (!result.ok) throw result.error
      }
    }

    return {
      inject: ['contextMenus', 'locale', 'sidebarRight', 'remote', 'remote.session'],
      apply(ctx) {
        const ns = 'firefoxPlanPreview'
        ctx.effect(() => ctx.locale.register(ns, {
          en: { open: 'Open latest plan', empty: 'No saved plan in this conversation.', failed: 'Could not open the plan. Reopen the conversation and try again.' },
          ru: { open: 'Открыть последний план', empty: 'В этом диалоге нет сохранённых планов.', failed: 'Не удалось открыть план. Откройте диалог заново и повторите попытку.' },
        }), 'plan preview: translations')
        const t = ctx.locale.bind(ns)
        ctx.effect(() => {
          let current
          const mounted = ctx.sidebarRight.mounted
          const unregister = ctx.contextMenus.register({
            id: 'firefox-plan-preview.open', target: 'session', order: 350,
            observe: () => [mounted, ctx.locale],
            resolve: ({ sessionId }) => mounted.getSnapshot() !== sessionId ? [] : [{
              id: 'latest', label: t('open'), failureLabel: t('failed'),
              async run() {
                current?.abort()
                const controller = current = new AbortController()
                const { signal } = controller
                try {
                  const id = await latestPlan(ctx.remote.session, sessionId, signal)
                  if (signal.aborted || mounted.getSnapshot() !== sessionId) return
                  if (!id) return ctx.contextMenus.notify(t('empty'))
                  ctx.sidebarRight.openResource('dsh-resource://plan/' + [sessionId, id].map(encodeURIComponent).join('/'))
                } catch (error) {
                  if (!signal.aborted) throw error
                } finally {
                  if (current === controller) current = undefined
                }
              },
            }],
          })
          return () => { current?.abort(); unregister() }
        }, 'plan preview: conversation menu')

        // Only patch a parser that reproduces the deviation; a browser that
        // reads the host per WHATWG (Chromium, fixed Gecko) keeps its own.
        const probe = new URL('dsh-resource://plan/session/call')
        if (probe.hostname !== '' || probe.pathname !== '//plan/session/call') return

        ctx.effect(() => {
          const proto = URL.prototype
          const hostDescriptor = Object.getOwnPropertyDescriptor(proto, 'hostname')
          const pathDescriptor = Object.getOwnPropertyDescriptor(proto, 'pathname')
          if (!hostDescriptor?.configurable || !hostDescriptor.get) {
            throw new Error('Firefox plan preview requires a configurable URL hostname getter.')
          }
          const nativeHostname = hostDescriptor.get
          const nativePathname = pathDescriptor?.configurable ? pathDescriptor.get : undefined
          function hostname() {
            const value = nativeHostname.call(this)
            if (value === '' && this.protocol === 'dsh-resource:' && this.href.startsWith('dsh-resource://')) {
              // The parser left the authority in the path: `//file/session/…`.
              return /^dsh-resource:\/\/([^/?#]*)/.exec(this.href)?.[1] ?? ''
            }
            return value
          }
          function pathname() {
            const value = nativePathname?.call(this)
            if (value === undefined || !value.startsWith('//')) return value
            if (this.protocol !== 'dsh-resource:' || nativeHostname.call(this) !== '') return value
            // Drop the authority the parser left at the front of the path, so
            // path patterns and the subagent-chat parser read WHATWG parts.
            const cut = value.indexOf('/', 2)
            return cut === -1 ? '' : value.slice(cut)
          }
          Object.defineProperty(proto, 'hostname', { ...hostDescriptor, get: hostname })
          const installed = [['hostname', hostDescriptor, hostname]]
          if (nativePathname !== undefined) {
            Object.defineProperty(proto, 'pathname', { ...pathDescriptor, get: pathname })
            installed.push(['pathname', pathDescriptor, pathname])
          }
          return () => {
            for (const [key, descriptor, get] of installed) {
              if (Object.getOwnPropertyDescriptor(proto, key)?.get === get) {
                Object.defineProperty(proto, key, descriptor)
              }
            }
          }
        }, 'firefox-plan-preview: dsh-resource URL compatibility')
      },
    }
  },
})
