import { APP_DISPLAY_VERSION, displayVersion } from '../../shared/version'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { Activity, ArrowUpRight, ChevronDown, Clock3, RefreshCw, TriangleAlert } from 'lucide-react'
import type { AppMeta, BackendStatus, OverviewDTO, QuotaSnapshotDTO, Settings } from '../../shared/types'
import { makeQuotaCards, type QuotaCard } from '../../shared/quotas'
import { api } from './lib/ipc'
import { fmtUsd } from './lib/format'
import './popover.css'

const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

function safeInvoke(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
  if (!isTauri) return Promise.resolve(undefined)
  return invoke(cmd, args).catch(() => undefined)
}

function resetLabel(at: number | null | undefined, now: number): string {
  if (!at || !Number.isFinite(at)) return 'Reset time unavailable'
  const minutes = Math.ceil((at - now) / 60_000)
  if (minutes <= 0) return 'Reset due · refresh'
  if (minutes >= 1440) return `Resets in ${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`
  if (minutes >= 60) return `Resets in ${Math.floor(minutes / 60)}h ${minutes % 60}m`
  return `Resets in ${minutes}m`
}

function barTone(remaining: number, fallback: string): string {
  if (remaining <= 10) return 'var(--bad)'
  if (remaining <= 25) return 'var(--warn)'
  return fallback
}

function QuotaCardView({
  card,
  color,
  now,
  index
}: {
  card: QuotaCard
  color: string
  now: number
  index: number
}): React.ReactElement {
  const [expanded, setExpanded] = useState(false)
  const ordered = card.id === 'antigravity' ? [...card.windows].sort((a, b) => a.remaining - b.remaining) : card.windows
  const primary = card.id === 'antigravity' ? ordered.slice(0, 2) : ordered
  const extra = card.id === 'antigravity' ? ordered.slice(2) : []
  const stale = !!card.fetchedAt && (now - card.fetchedAt > 45 * 60_000 || card.windows.some(w => w.resetAt && w.resetAt <= now))
  const tightest = card.windows.length ? Math.min(...card.windows.map(w => w.remaining)) : null
  const low = tightest !== null && tightest <= 10

  const renderWindow = (w: QuotaCard['windows'][number]): React.ReactElement => {
    const pct = Math.max(0, Math.min(100, w.remaining))
    const fill = stale ? 'var(--faint)' : barTone(pct, color)
    return (
      <div className="popover-window" key={w.id}>
        <div className="popover-window-head">
          <span title={w.label}>{w.label}</span>
          <b>{Math.round(pct)}%</b>
        </div>
        <div className="popover-track">
          <i style={{ width: `${pct}%`, background: fill }} />
        </div>
        <small>
          <Clock3 size={9} aria-hidden="true" />
          {resetLabel(w.resetAt, now)}
        </small>
      </div>
    )
  }

  return (
    <section
      className={`popover-card ${low ? 'popover-card-low' : ''} ${stale ? 'popover-card-stale' : ''}`}
      style={{ '--quota-color': color, '--card-index': index } as React.CSSProperties}
    >
      <div className="popover-card-heading">
        <span className="popover-provider-dot" />
        <h2>{card.name}</h2>
        <span className="popover-plan">{card.plan || 'Not connected'}</span>
      </div>
      <div className="popover-capacity">
        <strong>
          {tightest === null
            ? '—'
            : card.id === 'openrouter' && card.remainingUsd !== undefined
              ? fmtUsd(card.remainingUsd)
              : `${Math.round(tightest)}%`}
        </strong>
        <span>
          {tightest === null
            ? 'Waiting for account data'
            : card.id === 'openrouter' && card.allowance !== undefined
              ? `left of ${fmtUsd(card.allowance)} this month`
              : card.error
                ? 'Last known remaining'
                : stale
                  ? 'Last known · refresh needed'
                  : 'remaining in tightest window'}
        </span>
      </div>

      {primary.map(renderWindow)}

      {extra.length > 0 && (
        <>
          <div className="popover-accordion" data-open={expanded ? '1' : '0'}>
            <div className="popover-accordion-inner">
              {extra.map(renderWindow)}
            </div>
          </div>
          <button
            type="button"
            className="popover-more-btn"
            aria-expanded={expanded}
            onClick={() => setExpanded(v => !v)}
          >
            <span>{expanded ? 'Show fewer limits' : `Show ${extra.length} more limit${extra.length === 1 ? '' : 's'}`}</span>
            <ChevronDown size={12} className={expanded ? 'rotated' : ''} />
          </button>
        </>
      )}

      {card.error && <p className="popover-error">{card.error}</p>}
      {!card.windows.length && !card.error && <p className="popover-hint">{card.detail}</p>}
    </section>
  )
}

interface PopoverOpenPayload {
  generation: number
  caretX?: number
  placement?: 'top' | 'bottom'
}

export default function QuotaPopover(): React.ReactElement {
  const initialParams = new URLSearchParams(location.search)
  const initialGen = Number(initialParams.get('gen') ?? '1')
  const initialCaret = Number(initialParams.get('caret') ?? '188')
  const initialPlace = initialParams.get('place') === 'bottom' ? 'bottom' : 'top'

  const [quota, setQuota] = useState<QuotaSnapshotDTO | null>(null)
  const [meta, setMeta] = useState<AppMeta | null>(null)
  const [settings, setSettings] = useState<Settings | null>(null)
  const [overview, setOverview] = useState<OverviewDTO | null>(null)
  const [backend, setBackend] = useState<BackendStatus>({ state: 'connected', attempt: 0, reason: null })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [now, setNow] = useState(Date.now)
  const [phase, setPhase] = useState<'entering' | 'open' | 'closing'>('entering')
  const [caretX, setCaretX] = useState(Number.isFinite(initialCaret) ? initialCaret : 202)
  const [placement, setPlacement] = useState<'top' | 'bottom'>(initialPlace)

  const shellRef = useRef<HTMLDivElement>(null)
  const headerRef = useRef<HTMLElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const footerRef = useRef<HTMLElement>(null)
  const generationRef = useRef(Number.isFinite(initialGen) ? initialGen : 1)
  const closingRef = useRef(false)
  const lastHeightRef = useRef(0)

  const load = useCallback(async () => {
    const [q, m, s, o, b] = await Promise.all([
      api().getQuota(),
      api().meta(),
      api().getSettings(),
      api().getOverview(),
      api().backendStatus().catch((): BackendStatus => ({ state: 'connected', attempt: 0, reason: null }))
    ])
    document.documentElement.dataset.theme = s.theme
    setQuota(q)
    setMeta(m)
    setSettings(s)
    setOverview(o)
    setBackend(b)
    setError('')
  }, [])

  const measureAndResize = useCallback(() => {
    const header = headerRef.current?.offsetHeight ?? 0
    const content = contentRef.current?.scrollHeight ?? 0
    const footer = footerRef.current?.offsetHeight ?? 0
    if (!header || !footer) return
    // Scroll container vertical padding (22px) + card border (2px) + stage padding (28px)
    const desired = Math.round(Math.min(588, Math.max(240, header + content + footer + 52)))
    if (Math.abs(desired - lastHeightRef.current) >= 2) {
      lastHeightRef.current = desired
      void safeInvoke('resize_popover', { generation: generationRef.current, height: desired })
    }
  }, [])

  useLayoutEffect(() => {
    measureAndResize()
  }, [measureAndResize, quota, settings, overview, backend, error])

  useEffect(() => {
    const el = contentRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => measureAndResize())
    observer.observe(el)
    return () => observer.disconnect()
  }, [measureAndResize])

  useEffect(() => {
    document.documentElement.dataset.popover = '1'
    document.documentElement.dataset.theme = 'system'

    let cancelled = false
    let raf1 = 0
    let raf2 = 0
    let unlistenClose: (() => void) | undefined
    let unlistenOpen: (() => void) | undefined

    const triggerOpenAnimation = (): void => {
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
      setPhase('entering')
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          if (!cancelled && !closingRef.current) setPhase('open')
        })
      })
    }

    const runExit = async (gen: number): Promise<void> => {
      if (closingRef.current) return
      closingRef.current = true
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
      setPhase('closing')
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      const el = shellRef.current
      if (el) {
        const animations = el.getAnimations()
        if (animations.length > 0) {
          await Promise.race([
            Promise.allSettled(animations.map(a => a.finished)),
            new Promise<void>(resolve => setTimeout(resolve, 175))
          ])
        }
      }
      if (!cancelled && closingRef.current && generationRef.current === gen) {
        await safeInvoke('finish_close_popover', { generation: gen })
      }
    }

    const unsubData = api().onDataUpdated(() => {
      void load().catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)) })
    })
    const unsubBackend = api().onBackendStatus(status => {
      if (cancelled) return
      setBackend(status)
      if (status.state === 'connected') {
        setError('')
        void load().catch(() => undefined)
      }
    })
    const unsubReady = api().onBackendReady(() => {
      if (cancelled) return
      setBackend({ state: 'connected', attempt: 0, reason: null })
      setError('')
      void load().catch(() => undefined)
    })

    const timer = setInterval(() => setNow(Date.now()), 30_000)
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') void safeInvoke('hide_popover')
    }
    window.addEventListener('keydown', onKey)

    if (isTauri) {
      void listen<number>('popover:closing', event => {
        const gen = typeof event.payload === 'number' ? event.payload : generationRef.current
        if (gen !== generationRef.current) return
        void runExit(gen)
      }).then(fn => { if (cancelled) fn(); else unlistenClose = fn }).catch(() => undefined)

      void listen<PopoverOpenPayload>('popover:open', event => {
        if (cancelled) return
        const payload = event.payload
        const wasClosing = closingRef.current
        generationRef.current = payload.generation
        closingRef.current = false
        if (typeof payload.caretX === 'number' && Number.isFinite(payload.caretX)) setCaretX(payload.caretX)
        if (payload.placement === 'top' || payload.placement === 'bottom') setPlacement(payload.placement)
        setNow(Date.now())
        if (wasClosing) {
          cancelAnimationFrame(raf1)
          cancelAnimationFrame(raf2)
          setPhase('open')
        } else {
          // Re-arm CSS transition cleanly on warm re-open, then refresh data silently in background.
          triggerOpenAnimation()
        }
        void load().catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)) })
      }).then(fn => { if (cancelled) fn(); else unlistenOpen = fn }).catch(() => undefined)
    }

    // Cold boot: pull exact tray anchor + initial data/theme before showing the window so the
    // very first visible frame is already positioned, sized, themed, and populated.
    const anchorPromise = safeInvoke('popover_anchor').then(res => {
      if (cancelled || !res || typeof res !== 'object') return
      const payload = res as Partial<PopoverOpenPayload>
      if (typeof payload.generation === 'number' && Number.isFinite(payload.generation)) generationRef.current = payload.generation
      if (typeof payload.caretX === 'number' && Number.isFinite(payload.caretX)) setCaretX(payload.caretX)
      if (payload.placement === 'top' || payload.placement === 'bottom') setPlacement(payload.placement)
    })

    void Promise.race([
      Promise.all([
        anchorPromise,
        load().catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)) })
      ]),
      new Promise<void>(resolve => setTimeout(resolve, 360))
    ]).then(() => {
      if (cancelled || closingRef.current) return
      raf1 = requestAnimationFrame(() => {
        if (cancelled || closingRef.current) return
        measureAndResize()
        void safeInvoke('show_popover', { generation: generationRef.current }).then(() => {
          if (cancelled || closingRef.current) return
          raf2 = requestAnimationFrame(() => {
            if (!cancelled && !closingRef.current) setPhase('open')
          })
        })
      })
    })

    return () => {
      cancelled = true
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
      unlistenClose?.()
      unlistenOpen?.()
      unsubData()
      unsubBackend()
      unsubReady()
      clearInterval(timer)
      window.removeEventListener('keydown', onKey)
    }
  }, [load, measureAndResize])

  const refresh = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      setQuota(await api().refreshQuota())
      setNow(Date.now())
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const reconnect = async (): Promise<void> => {
    if (restarting) return
    setRestarting(true)
    setError('')
    try {
      const next = await api().restartBackend()
      setBackend(next)
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setRestarting(false)
    }
  }

  const cards = settings && overview ? makeQuotaCards(quota, settings, overview) : []
  const pinned = settings ? settings.pinnedQuotas.map(id => cards.find(card => card.id === id)).filter((card): card is QuotaCard => !!card) : []
  const colors: Record<string, string> = {
    codex: 'var(--quota-codex)',
    antigravity: 'var(--quota-antigravity)',
    openrouter: 'var(--quota-openrouter)',
    claude: 'var(--quota-claude)'
  }
  const fetched = pinned.map(card => card.fetchedAt).filter((v): v is number => !!v)

  const lowestPinned = pinned.reduce<number | null>((min, card) => {
    const low = card.windows.length ? Math.min(...card.windows.map(w => w.remaining)) : null
    if (low === null) return min
    return min === null ? low : Math.min(min, low)
  }, null)

  const statusTone = backend.state === 'disconnected'
    ? 'bad'
    : backend.state === 'reconnecting' || backend.state === 'starting'
      ? 'warn'
      : lowestPinned !== null && lowestPinned <= 10
        ? 'warn'
        : 'good'

  const statusText = backend.state === 'disconnected'
    ? 'Backend offline'
    : backend.state === 'reconnecting'
      ? `Reconnecting${backend.attempt > 1 ? ` (${backend.attempt})` : ''}…`
      : backend.state === 'starting'
        ? 'Starting backend…'
        : lowestPinned !== null && lowestPinned <= 10
          ? 'Capacity running low'
          : pinned.length
            ? 'All capacities healthy'
            : 'Monitoring locally'

  // Card inner width is 404 - 28 = 376px; keep 22px corner clearance on both sides.
  const caretOffset = Math.round(Math.max(22, Math.min(354, caretX - 14)))

  return (
    <div
      className="popover-stage"
      data-placement={placement}
      onMouseDown={e => { if (e.target === e.currentTarget) void safeInvoke('hide_popover') }}
    >
      <div
        ref={shellRef}
        className="popover-shell"
        data-phase={phase}
        data-placement={placement}
        style={{ '--caret-x': `${caretOffset}px` } as React.CSSProperties}
      >
        <div className="popover-caret" aria-hidden="true" />
        <main className="quota-popover" data-phase={phase} data-placement={placement}>
          <header ref={headerRef}>
            <div className="popover-brand">
              <span className={`popover-logo tone-${statusTone}`}>
                <Activity size={17} strokeWidth={2.2} />
              </span>
              <div>
                <div className="popover-title-row">
                  <h1>AI Usage</h1>
                  <span className="popover-version">v{meta?.version ? displayVersion(meta.version) : APP_DISPLAY_VERSION}</span>
                </div>
                <span className={`popover-status tone-${statusTone}`}>
                  <i className={backend.state === 'reconnecting' || backend.state === 'starting' ? 'pulse' : ''} />
                  {statusText}
                </span>
              </div>
            </div>
            <button
              type="button"
              className="popover-icon-btn"
              title="Refresh quotas"
              aria-label="Refresh quotas"
              onClick={() => void refresh()}
              disabled={busy || backend.state !== 'connected'}
            >
              <RefreshCw size={14} className={busy ? 'popover-spin' : ''} />
            </button>
          </header>

          <div className="popover-scroll">
            <div ref={contentRef} className="popover-scroll-inner">
              {(backend.state === 'disconnected' || backend.state === 'reconnecting') && (
                <div className={`popover-alert tone-${statusTone}`} role="alert">
                  <TriangleAlert size={14} />
                  <div>
                    <strong>{backend.state === 'reconnecting' ? 'Reconnecting backend…' : 'Backend disconnected'}</strong>
                    <p>{backend.reason || 'Local monitoring stopped unexpectedly.'}</p>
                  </div>
                  {backend.state === 'disconnected' && (
                    <button type="button" className="popover-retry-btn" disabled={restarting} onClick={() => void reconnect()}>
                      {restarting ? 'Restarting…' : 'Retry'}
                    </button>
                  )}
                </div>
              )}

              {pinned.map((card, index) => (
                <QuotaCardView key={card.id} card={card} color={colors[card.id] ?? 'var(--accent)'} now={now} index={index} />
              ))}

              {settings && !pinned.length && (
                <p className="popover-hint">No pinned quotas yet. Pin plans on the Overview to see them here.</p>
              )}
              {!settings && !error && backend.state === 'connected' && (
                <div className="popover-loading">
                  <div className="popover-skel" />
                  <div className="popover-skel short" />
                </div>
              )}
              {error && backend.state === 'connected' && (
                <p className="popover-error" role="alert">{error}</p>
              )}
              {meta?.managerError && (
                <p className="popover-error">Shared library needs attention. Open Dashboard for details.</p>
              )}
            </div>
          </div>

          <footer ref={footerRef}>
            <small>
              {fetched.length
                ? `Updated ${new Date(Math.min(...fetched)).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                : 'Stays local on this device'}
            </small>
            <button type="button" className="popover-open" onClick={() => void safeInvoke('open_dashboard')}>
              Open Dashboard
              <ArrowUpRight size={13} />
            </button>
          </footer>
        </main>
      </div>
    </div>
  )
}
