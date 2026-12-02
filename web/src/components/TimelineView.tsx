import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { Layers, Link2 } from 'lucide-react'
import { useStore } from '../store/store'
import { EmptyState, StatusGlyph, useMediaQuery, useNow } from './ui'
import { duration, hhmm } from '../lib/format'
import { RANGE_LABEL, TIMELINE_RANGES, buildTimeline, laneOf, parseRange, timeTicks, timeWindow, type Seg, type SegKind, type TimelineRange } from '../lib/timeline'
import type { Project, Task } from '../types'
import { tr } from '../lib/i18n'

type Mode = 'task' | 'slot'
const RANGE_KEY = 'timeline-range'
const MODE_KEY = 'timeline-mode'
const ROW_H = 34

const SEG_CLS: Record<SegKind, string> = {
  run: 'bg-indigo-500 dark:bg-indigo-400',
  manual: 'bg-slate-400 dark:bg-slate-500',
  review: 'border border-violet-400/80',
  input: 'bg-amber-400 dark:bg-amber-500',
  wait: 'border border-dashed border-slate-400 dark:border-slate-500',
}
const SEG_STYLE: Partial<Record<SegKind, CSSProperties>> = {
  review: { backgroundImage: 'repeating-linear-gradient(135deg, rgba(139,92,246,.45) 0 4px, rgba(139,92,246,.12) 4px 8px)' },
}
const SEG_LABEL: Record<SegKind, string> = {
  run: tr('Agent làm'),
  manual: tr('Làm tay trong Claude Code'),
  review: tr('Chờ bạn duyệt'),
  input: tr('Chờ bạn cấp quyền'),
  wait: tr('Hàng đợi / chờ task khác'),
}

function load(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
function save(key: string, v: string) {
  try {
    localStorage.setItem(key, v)
  } catch {
    /* bỏ qua */
  }
}

const dayLabel = (ts: number) => {
  const d = new Date(ts)
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`
}

/**
 * View Tiến trình: Gantt của các task trong bộ lọc. Mũi tên là phụ thuộc (task chờ task), dải trên cùng đếm số task
 * giữ slot cùng lúc. Chế độ "Slot chạy" xếp mỗi slot một dòng để thấy task nào chạy song song.
 */
export function TimelineView({ tasks, projects, selectedId, onOpen }: { tasks: Task[]; projects: Project[]; selectedId?: number; onOpen: (id: number) => void }) {
  const s = useStore()
  const now = useNow(30_000)
  const wide = useMediaQuery('(min-width: 768px)')
  const [range, setRangeState] = useState<TimelineRange>(() => parseRange(load(RANGE_KEY)))
  const [mode, setModeState] = useState<Mode>(() => (load(MODE_KEY) === 'slot' ? 'slot' : 'task'))
  const setRange = (r: TimelineRange) => (setRangeState(r), save(RANGE_KEY, r))
  const setMode = (m: Mode) => (setModeState(m), save(MODE_KEY, m))

  const { from, to } = timeWindow(range, now)
  const maxParallel = s.settings.maxParallel
  const tl = useMemo(
    () => buildTimeline({ tasks, runs: s.runs, reviews: s.reviews, permissions: s.permissions, now, from, to, maxParallel }),
    [tasks, s.runs, s.reviews, s.permissions, now, from, to, maxParallel],
  )
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks])
  const ticks = timeTicks(from, to, range)
  const fmt = (ts: number) => (range === '7d' ? `${dayLabel(ts)} ${hhmm(ts)}` : hhmm(ts))
  const pct = (ts: number) => `${((Math.max(from, Math.min(to, ts)) - from) / (to - from)) * 100}%`
  const wid = (a: number, b: number) => `${((Math.max(from, Math.min(to, b)) - Math.max(from, Math.min(to, a))) / (to - from)) * 100}%`
  const multiProject = new Set(tasks.map((t) => t.projectId)).size > 1
  const labelW = wide ? 260 : 150
  const concMax = Math.max(1, maxParallel, tl.peak.count)

  // Task liên quan tới task đang chọn: task nó chờ và task chờ nó
  const related = useMemo(() => {
    const set = new Set<number>()
    if (selectedId === undefined) return set
    for (const a of tl.arrows) {
      if (a.to === selectedId) set.add(a.from)
      if (a.from === selectedId) set.add(a.to)
    }
    return set
  }, [tl.arrows, selectedId])

  // ---- Mũi tên: đo vị trí dòng sau khi vẽ
  type Arrow = { key: string; d: string; x: number; y: number; hot: boolean; pending: boolean }
  const box = useRef<HTMLDivElement>(null)
  const [arrows, setArrows] = useState<Arrow[]>([])
  const arrowSpec = useMemo(() => {
    if (mode === 'task') return tl.arrows.map((a) => ({ ...a, fromKey: `t${a.from}`, toKey: `t${a.to}` }))
    return tl.arrows
      .filter((a) => !a.pending)
      .map((a) => {
        const fl = laneOf(tl.lanes, a.from, a.fromAt, 'last')
        const tlane = laneOf(tl.lanes, a.to, a.toAt, 'first')
        return fl === undefined || tlane === undefined ? null : { ...a, fromKey: `l${fl}`, toKey: `l${tlane}` }
      })
      .filter((a): a is NonNullable<typeof a> => a !== null)
  }, [tl, mode])
  const measure = () => {
    const el = box.current
    if (!el) return
    const br = el.getBoundingClientRect()
    const pt = (key: string, ts: number) => {
      const tr_ = el.querySelector<HTMLElement>(`[data-track="${key}"]`)
      if (!tr_) return null
      const r = tr_.getBoundingClientRect()
      const t = Math.max(from, Math.min(to, ts))
      return { x: r.left - br.left + ((t - from) / (to - from)) * r.width, y: r.top - br.top + r.height / 2 }
    }
    const next: Arrow[] = []
    for (const a of arrowSpec) {
      const f = pt(a.fromKey, a.fromAt)
      const t = pt(a.toKey, a.toAt)
      if (!f || !t) continue
      const x2 = Math.max(t.x, f.x + 8)
      const d = f.y === t.y ? `M${f.x},${f.y} H${x2}` : `M${f.x},${f.y} V${t.y} H${x2}`
      next.push({ key: `${a.from}-${a.to}`, d, x: f.x, y: f.y, hot: selectedId !== undefined && (a.from === selectedId || a.to === selectedId), pending: a.pending })
    }
    setArrows((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next))
  }
  useLayoutEffect(measure)
  // Đổi kích thước khung (thu menu, xoay màn hình) thì đo lại; dùng ref để observer luôn gọi bản measure mới nhất
  const measureRef = useRef(measure)
  measureRef.current = measure
  const hasRows = tl.rows.length > 0
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => measureRef.current())
    ro.observe(el)
    return () => ro.disconnect()
  }, [hasRows])

  const segEl = (sg: Seg, key: string, opts: { taskId: number; label?: string }) => {
    const sel = opts.taskId === selectedId
    return (
      <button
        key={key}
        type="button"
        onClick={() => onOpen(opts.taskId)}
        title={`#${opts.taskId} · ${SEG_LABEL[sg.kind]}${sg.note ? `: ${sg.note}` : ''} · ${fmt(sg.from)}–${fmt(sg.to)} (${duration(sg.to - sg.from)})`}
        className={`absolute top-1/2 h-4 -translate-y-1/2 overflow-hidden rounded-sm ${SEG_CLS[sg.kind]} ${sg.kind === 'input' ? 'z-[1]' : ''} ${sel && mode === 'slot' ? 'ring-2 ring-indigo-600 ring-offset-1 dark:ring-offset-slate-900' : ''}`}
        style={{ left: pct(sg.from), width: `max(3px, ${wid(sg.from, sg.to)})`, ...SEG_STYLE[sg.kind] }}
      >
        {opts.label && (
          <span className={`block truncate px-1 text-left text-[10px] font-semibold leading-[14px] ${sg.kind === 'wait' ? 'font-medium text-slate-500 dark:text-slate-400' : 'text-white dark:text-slate-900'}`}>{opts.label}</span>
        )}
      </button>
    )
  }

  const peakText = tl.peak.count
    ? tl.peak.ranges
        .slice(0, 3)
        .map((r) => `${fmt(r.from)}–${fmt(r.to)} (${r.taskIds.map((id) => `#${id}`).join(', ')})`)
        .join('; ')
    : ''
  const depCount = tl.arrows.length
  const waiting = tl.arrows.filter((a) => a.pending)

  const segmented = <T extends string>(items: [T, string][], value: T, onChange: (v: T) => void, label: string) => (
    <div className="inline-flex rounded-md ring-1 ring-slate-300 dark:ring-slate-700" role="group" aria-label={label}>
      {items.map(([k, l], i) => (
        <button
          key={k}
          onClick={() => onChange(k)}
          aria-pressed={value === k}
          className={`px-3 py-1.5 text-sm font-medium ${i === 0 ? 'rounded-l-md' : ''} ${i === items.length - 1 ? 'rounded-r-md' : ''} ${
            value === k ? 'bg-indigo-600 text-white' : 'bg-white text-slate-700 hover:bg-slate-50 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700'
          }`}
        >
          {l}
        </button>
      ))}
    </div>
  )

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {segmented(TIMELINE_RANGES.map((r) => [r, RANGE_LABEL[r]] as [TimelineRange, string]), range, setRange, tr('Khoảng thời gian'))}
        {segmented<Mode>([['task', tr('Theo task')], ['slot', tr('Theo slot chạy')]], mode, setMode, tr('Xếp theo'))}
        <span className="text-xs text-slate-500 dark:text-slate-400">
          {mode === 'task' ? tr('Mũi tên đi từ lúc task được chờ xong tới lúc task chờ nó bắt đầu chạy.') : tr('Mỗi dòng là một slot. Các thanh cùng cột thời gian ở các slot khác nhau là chạy song song.')}
        </span>
      </div>

      {tl.rows.length > 0 && (
        <div className="grid gap-3 lg:grid-cols-2">
          <div className="rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-sm dark:border-slate-800 dark:bg-slate-900">
            <p className="mb-1 flex items-center gap-1.5 font-semibold">
              <Link2 size={14} className="text-slate-500" /> {tr('Phụ thuộc')}
            </p>
            <p className="text-slate-600 dark:text-slate-300">
              {depCount === 0
                ? tr('Không có task nào trong khoảng này phải chờ task khác.')
                : tr('{n} quan hệ chờ giữa các task đang hiện.', { n: depCount })}{' '}
              {waiting.length > 0 && tr('Đang chờ: {list}.', { list: waiting.map((a) => `#${a.to} ← #${a.from}`).join(', ') })}
            </p>
          </div>
          <div className="rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-sm dark:border-slate-800 dark:bg-slate-900">
            <p className="mb-1 flex items-center gap-1.5 font-semibold">
              <Layers size={14} className="text-indigo-500" /> {tr('Chạy song song')}
            </p>
            <p className="text-slate-600 dark:text-slate-300">
              {tl.peak.count === 0
                ? tr('Không có task nào chạy trong khoảng này.')
                : tr('Cao nhất {n}/{max} slot: {when}.', { n: tl.peak.count, max: maxParallel, when: peakText })}
            </p>
          </div>
        </div>
      )}

      {tl.rows.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-300 bg-white dark:border-slate-700 dark:bg-slate-900">
          <EmptyState icon={<Layers size={48} />} title={tr('Không có task nào hoạt động trong {range} qua', { range: RANGE_LABEL[range] })} body={tr('Chọn khoảng thời gian dài hơn hoặc đổi bộ lọc.')} />
        </div>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          <div ref={box} className="relative" style={{ minWidth: 720 }}>
            <svg className="pointer-events-none absolute inset-0 z-[3] h-full w-full overflow-visible" aria-hidden="true">
              <defs>
                {[
                  ['tl-a', 'fill-slate-500 dark:fill-slate-400'],
                  ['tl-h', 'fill-indigo-600 dark:fill-indigo-400'],
                  ['tl-p', 'fill-amber-500'],
                ].map(([id, c]) => (
                  <marker key={id} id={id} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
                    <path d="M0,0L8,4L0,8z" className={c} />
                  </marker>
                ))}
              </defs>
              {arrows.map((a) => {
                const cls = a.hot ? 'stroke-indigo-600 dark:stroke-indigo-400' : a.pending ? 'stroke-amber-500' : 'stroke-slate-500 dark:stroke-slate-400'
                const op = selectedId !== undefined && !a.hot ? 0.25 : 1
                return (
                  <g key={a.key} opacity={op}>
                    <path d={a.d} fill="none" strokeWidth={a.hot ? 2.2 : 1.4} className={cls} strokeDasharray={a.pending ? '4 3' : undefined} markerEnd={`url(#${a.hot ? 'tl-h' : a.pending ? 'tl-p' : 'tl-a'})`} />
                    <circle cx={a.x} cy={a.y} r={2.5} className={cls.replace(/stroke-/g, 'fill-')} />
                  </g>
                )
              })}
            </svg>

            {/* Lưới mốc thời gian và vạch Bây giờ */}
            <div className="pointer-events-none absolute bottom-0 right-0 top-8" style={{ left: labelW }}>
              {ticks.map((t) => (
                <div key={t} className="absolute inset-y-0 border-l border-dashed border-slate-100 dark:border-slate-800" style={{ left: pct(t) }} />
              ))}
              <div className="absolute inset-y-0 z-[2] border-l-2 border-rose-500" style={{ left: pct(now) }}>
                <span className="absolute left-1 top-0 whitespace-nowrap rounded bg-rose-500 px-1 text-[10px] font-semibold leading-4 text-white">{tr('Bây giờ')}</span>
              </div>
            </div>

            <div className="grid" style={{ gridTemplateColumns: `${labelW}px minmax(0,1fr)` }}>
              <div className="h-8 border-b border-r border-slate-200 px-3 text-xs leading-8 text-slate-500 dark:border-slate-800 dark:text-slate-400">{mode === 'task' ? 'Task' : 'Slot'}</div>
              <div className="relative h-8 border-b border-slate-200 dark:border-slate-800">
                {ticks.map((t) => (
                  <span key={t} className="absolute top-2 -translate-x-1/2 whitespace-nowrap text-[11px] tabular-nums text-slate-400" style={{ left: pct(t) }}>
                    {range === '7d' ? dayLabel(t) : hhmm(t)}
                  </span>
                ))}
              </div>

              {/* Dải số task giữ slot cùng lúc */}
              <div className="flex items-center gap-2 border-b border-r border-slate-200 px-3 text-xs font-medium text-slate-600 dark:border-slate-800 dark:text-slate-300" style={{ height: 44 }}>
                <Layers size={14} className="shrink-0 text-indigo-500" />
                <span className="truncate">{tr('Chạy cùng lúc')}</span>
                <span className="ml-auto hidden shrink-0 text-[11px] font-normal text-slate-400 md:inline">{tr('tối đa {n} slot', { n: maxParallel })}</span>
              </div>
              <div className="relative border-b border-slate-200 dark:border-slate-800" style={{ height: 44 }}>
                <div className="absolute inset-x-0 border-t border-dashed border-slate-300 dark:border-slate-600" style={{ top: 44 - 4 - (maxParallel / concMax) * 30 }} />
                {tl.pieces.map((p) => (
                  <div
                    key={p.from}
                    title={tr('{time}: {n} task chạy cùng lúc ({ids})', { time: `${fmt(p.from)}–${fmt(p.to)}`, n: p.taskIds.length, ids: p.taskIds.map((id) => `#${id}`).join(', ') })}
                    className={`absolute bottom-1 rounded-t-sm ${p.taskIds.length >= maxParallel ? 'bg-indigo-500 dark:bg-indigo-400' : 'bg-indigo-300 dark:bg-indigo-700'}`}
                    style={{ left: pct(p.from), width: wid(p.from, p.to), height: (p.taskIds.length / concMax) * 30 }}
                  />
                ))}
              </div>

              {mode === 'task'
                ? tl.rows.map((r) => {
                    const t = byId.get(r.taskId)
                    if (!t) return null
                    const sel = r.taskId === selectedId
                    const rel = related.has(r.taskId)
                    const bg = sel ? 'bg-indigo-50 dark:bg-indigo-950/40' : rel ? 'bg-amber-50/70 dark:bg-amber-950/20' : ''
                    const project = multiProject ? projects.find((p) => p.id === t.projectId)?.name : undefined
                    return [
                      <button
                        key={`l${r.taskId}`}
                        type="button"
                        onClick={() => onOpen(r.taskId)}
                        title={t.title}
                        className={`group flex min-w-0 items-center gap-2 border-b border-r border-slate-100 px-3 text-left dark:border-slate-800 ${bg || 'hover:bg-slate-50 dark:hover:bg-slate-800/40'}`}
                        style={{ height: ROW_H }}
                      >
                        <StatusGlyph status={t.status} size={13} />
                        <span className="font-mono text-[11px] text-slate-400">#{t.id}</span>
                        <span className="min-w-0 flex-1 truncate text-[13px] font-medium group-hover:text-indigo-600 dark:group-hover:text-indigo-400">{t.title}</span>
                        {project && <span className="hidden max-w-[5rem] shrink-0 truncate text-[11px] text-slate-400 lg:inline">{project}</span>}
                      </button>,
                      <div key={`t${r.taskId}`} data-track={`t${r.taskId}`} className={`relative border-b border-slate-100 dark:border-slate-800 ${bg}`} style={{ height: ROW_H }}>
                        {r.segs.map((sg, i) => segEl(sg, String(i), { taskId: r.taskId, label: sg.kind === 'wait' ? sg.note : undefined }))}
                        {r.doneAt !== undefined && r.doneAt >= from && (
                          <span className="absolute top-1/2 z-[1] -translate-y-1/2 translate-x-1" style={{ left: pct(r.doneAt) }} title={tr('Xong lúc {time}', { time: fmt(r.doneAt) })}>
                            <StatusGlyph status="done" size={13} />
                          </span>
                        )}
                        {r.failedAt !== undefined && r.failedAt >= from && (
                          <span className="absolute top-1/2 z-[1] -translate-y-1/2 translate-x-1" style={{ left: pct(r.failedAt) }} title={tr('Lỗi lúc {time}', { time: fmt(r.failedAt) })}>
                            <StatusGlyph status="failed" size={13} />
                          </span>
                        )}
                      </div>,
                    ]
                  })
                : tl.lanes.map((lane, i) => [
                    <div key={`ll${i}`} className="flex items-center gap-2 border-b border-r border-slate-100 px-3 dark:border-slate-800" style={{ height: ROW_H }}>
                      <span className="text-[13px] font-medium">Slot {i + 1}</span>
                      <span className="ml-auto text-[11px] text-slate-400">{tr('{n} task', { n: new Set(lane.items.map((it) => it.taskId)).size })}</span>
                    </div>,
                    <div key={`l${i}`} data-track={`l${i}`} className="relative border-b border-slate-100 dark:border-slate-800" style={{ height: ROW_H }}>
                      {lane.items.map((it, j) => segEl({ kind: 'run', from: it.from, to: it.to }, String(j), { taskId: it.taskId, label: `#${it.taskId}` }))}
                    </div>,
                  ])}
            </div>
          </div>
        </div>
      )}

      {tl.rows.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
          {(['run', 'input', 'review', 'wait', 'manual'] as SegKind[]).map((k) => (
            <span key={k} className="inline-flex items-center gap-1.5">
              <span className={`inline-block h-3 w-5 rounded-sm ${SEG_CLS[k]}`} style={SEG_STYLE[k]} />
              {SEG_LABEL[k]}
            </span>
          ))}
          <span className="inline-flex items-center gap-1.5">
            <svg width="28" height="12" aria-hidden="true">
              <circle cx="3" cy="3" r="2.5" className="fill-slate-500" />
              <path d="M3,3V9H22" fill="none" strokeWidth="1.4" className="stroke-slate-500" />
              <path d="M21,6L27,9L21,12z" className="fill-slate-500" />
            </svg>
            {tr('xong task này mới chạy task kia')}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <svg width="28" height="12" aria-hidden="true">
              <path d="M3,3V9H22" fill="none" strokeWidth="1.4" strokeDasharray="4 3" className="stroke-amber-500" />
              <path d="M21,6L27,9L21,12z" className="fill-amber-500" />
            </svg>
            {tr('đang chờ task chưa xong')}
          </span>
        </div>
      )}
    </div>
  )
}
