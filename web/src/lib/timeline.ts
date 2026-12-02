// View Tiến trình của trang Công việc: dựng biểu đồ Gantt từ run, review, phụ thuộc và yêu cầu quyền.
// Hàm thuần, không phụ thuộc React/DOM để test được (server/src/timeline.test.ts).
import type { PermissionRequest, ReviewAction, Run, Task } from '../types.ts'
import { tr } from './i18n.ts'

/**
 * run: agent đang làm (giữ slot) · manual: làm tay trong Claude Code (không giữ slot) ·
 * review: chờ bạn duyệt · input: chờ bạn cấp quyền / trả lời (vẫn giữ slot) · wait: hàng đợi hoặc chờ task khác
 */
export type SegKind = 'run' | 'manual' | 'review' | 'input' | 'wait'

export interface Seg {
  kind: SegKind
  from: number
  to: number
  runId?: string
  /** Ghi chú ngắn hiện trong thanh (ví dụ "Chờ #12") */
  note?: string
}

export interface TimelineRow {
  taskId: number
  segs: Seg[]
  /** Lúc task được chấp nhận (Done) */
  doneAt?: number
  /** Lúc run cuối của task lỗi kết thúc */
  failedAt?: number
  /** Thời điểm sớm nhất của task trên biểu đồ, dùng để sắp xếp */
  start: number
}

/** Mũi tên phụ thuộc: task `to` chờ task `from`. `pending`: task được chờ chưa xong. */
export interface DepArrow {
  from: number
  to: number
  /** Lúc task được chờ xong (hoặc `now` nếu chưa xong) */
  fromAt: number
  /** Lúc task chờ bắt đầu chạy (hoặc `now` nếu chưa chạy) */
  toAt: number
  pending: boolean
}

/** Một đoạn thời gian có cùng số task đang giữ slot. */
export interface ConcPiece {
  from: number
  to: number
  taskIds: number[]
}

export interface SlotLane {
  /** Các khoảng task giữ slot trên làn này */
  items: { taskId: number; from: number; to: number }[]
}

export interface Timeline {
  rows: TimelineRow[]
  arrows: DepArrow[]
  pieces: ConcPiece[]
  /** Số task giữ slot cùng lúc cao nhất trong khung thời gian, và các khoảng đạt mức đó */
  peak: { count: number; ranges: { from: number; to: number; taskIds: number[] }[] }
  lanes: SlotLane[]
}

export type TimelineRange = '6h' | '24h' | '7d'
export const TIMELINE_RANGES: TimelineRange[] = ['6h', '24h', '7d']
const H = 3600_000
export const RANGE_MS: Record<TimelineRange, number> = { '6h': 6 * H, '24h': 24 * H, '7d': 7 * 24 * H }
export const RANGE_LABEL: Record<TimelineRange, string> = { '6h': tr('6 giờ'), '24h': tr('24 giờ'), '7d': tr('7 ngày') }
export function parseRange(raw: string | null | undefined): TimelineRange {
  return (TIMELINE_RANGES as string[]).includes(raw ?? '') ? (raw as TimelineRange) : '24h'
}

/** Khung thời gian: kết thúc hơi sau `now` để vạch "Bây giờ" không dính mép phải. */
export function timeWindow(range: TimelineRange, now: number): { from: number; to: number } {
  const span = RANGE_MS[range]
  const to = now + Math.round(span * 0.04)
  return { from: to - span, to }
}

/** Mốc trên trục thời gian: 6 giờ mỗi 1 giờ, 24 giờ mỗi 3 giờ, 7 ngày mỗi ngày (theo giờ máy). */
export function timeTicks(from: number, to: number, range: TimelineRange): number[] {
  const step = range === '6h' ? H : range === '24h' ? 3 * H : 24 * H
  const d = new Date(from)
  if (range === '7d') d.setHours(0, 0, 0, 0)
  else d.setMinutes(0, 0, 0)
  let t = d.getTime()
  if (range !== '7d') while (new Date(t).getHours() % (step / H) !== 0) t += H
  const out: number[] = []
  for (; t <= to; t += step) if (t >= from) out.push(t)
  return out
}

type TaskLike = Pick<Task, 'id' | 'status' | 'updatedAt' | 'dependsOn'>
type RunLike = Pick<Run, 'id' | 'taskId' | 'kind' | 'startedAt' | 'endedAt'>
type ReviewLike = Pick<ReviewAction, 'taskId' | 'action' | 'createdAt'>
type PermLike = Pick<PermissionRequest, 'taskId' | 'status' | 'createdAt'>

const ACTIVE = new Set(['running', 'needs_input'])
const overlaps = (a: number, b: number, from: number, to: number) => a < to && b > from

/** Lúc task được chấp nhận: lần approve/merge cuối, không có thì lúc run cuối kết thúc. */
function doneTime(t: TaskLike, runs: RunLike[], reviews: ReviewLike[]): number | undefined {
  if (t.status !== 'done') return undefined
  const ok = reviews.filter((r) => r.taskId === t.id && (r.action === 'approve' || r.action === 'merge'))
  if (ok.length) return Math.max(...ok.map((r) => r.createdAt))
  const ends = runs.filter((r) => r.taskId === t.id && r.endedAt).map((r) => r.endedAt!)
  return ends.length ? Math.max(...ends) : t.updatedAt
}

/** Các đoạn của một task, theo thứ tự thời gian (đoạn `input` nằm chồng lên run, đặt sau cùng). */
function taskSegs(t: TaskLike, runs: RunLike[], reviews: ReviewLike[], perms: PermLike[], statusOf: (id: number) => string | undefined, now: number): Seg[] {
  const segs: Seg[] = []
  const own = runs.filter((r) => r.taskId === t.id).sort((a, b) => a.startedAt - b.startedAt)
  const rv = reviews.filter((r) => r.taskId === t.id).sort((a, b) => a.createdAt - b.createdAt)
  own.forEach((r, i) => {
    const last = i === own.length - 1
    // Run chưa có endedAt: đang chạy thì kéo tới bây giờ, còn lại (server tắt giữa chừng) thì lấy lúc task cập nhật cuối
    const end = r.endedAt ?? (last && ACTIVE.has(t.status) ? now : Math.max(r.startedAt, t.updatedAt))
    segs.push({ kind: r.kind === 'manual' ? 'manual' : 'run', from: r.startedAt, to: end, runId: r.id })
    if (!r.endedAt) return
    // Sau run là chờ duyệt: tới lần review kế tiếp, hoặc tới bây giờ nếu task còn ở Review
    const next = own[i + 1]?.startedAt ?? Infinity
    const review = rv.find((x) => x.createdAt >= r.endedAt! && x.createdAt <= next)
    if (review) segs.push({ kind: 'review', from: r.endedAt, to: review.createdAt })
    else if (last && t.status === 'review') segs.push({ kind: 'review', from: r.endedAt, to: now })
  })
  // Đang chờ: hàng đợi, hoặc chờ task khác (kể cả ở Backlog)
  if (t.status === 'queued' || t.status === 'backlog') {
    const unmet = (t.dependsOn ?? []).filter((d) => statusOf(d) !== 'done')
    const lastEnd = own.length ? Math.max(...own.map((r) => r.endedAt ?? r.startedAt)) : undefined
    const from = Math.max(lastEnd ?? 0, t.updatedAt)
    if (unmet.length) segs.push({ kind: 'wait', from, to: now, note: tr('Chờ {ids}', { ids: unmet.map((d) => `#${d}`).join(', ') }) })
    else if (t.status === 'queued') segs.push({ kind: 'wait', from, to: now, note: tr('Hàng đợi') })
  }
  for (const p of perms) if (p.taskId === t.id && p.status === 'pending' && t.status === 'needs_input') segs.push({ kind: 'input', from: p.createdAt, to: now })
  return segs.filter((s) => s.to >= s.from)
}

/** Khoảng task giữ slot: run (không tính làm tay). Run liền nhau được gộp. */
function slotIntervals(row: TimelineRow): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = []
  for (const s of row.segs.filter((x) => x.kind === 'run').sort((a, b) => a.from - b.from)) {
    const l = out[out.length - 1]
    if (l && l.to >= s.from) l.to = Math.max(l.to, s.to)
    else out.push({ from: s.from, to: s.to })
  }
  return out
}

export function buildTimeline(input: {
  tasks: TaskLike[]
  runs: RunLike[]
  reviews: ReviewLike[]
  permissions: PermLike[]
  now: number
  from: number
  to: number
  maxParallel: number
}): Timeline {
  const { tasks, runs, reviews, permissions, now, from, to } = input
  const statusOf = (id: number) => tasks.find((t) => t.id === id)?.status
  const rows: TimelineRow[] = []
  for (const t of tasks) {
    const segs = taskSegs(t, runs, reviews, permissions, statusOf, now)
    const doneAt = doneTime(t, runs, reviews)
    const failedAt = t.status === 'failed' ? Math.max(...segs.filter((s) => s.kind === 'run' || s.kind === 'manual').map((s) => s.to), -Infinity) : undefined
    const visible = segs.some((s) => overlaps(s.from, Math.max(s.to, s.from + 1), from, to)) || (doneAt !== undefined && doneAt >= from && doneAt <= to)
    if (!visible) continue
    rows.push({ taskId: t.id, segs, doneAt, failedAt: failedAt !== undefined && Number.isFinite(failedAt) ? failedAt : undefined, start: Math.min(...segs.map((s) => s.from), doneAt ?? Infinity) })
  }
  rows.sort((a, b) => a.start - b.start || a.taskId - b.taskId)

  // Mũi tên phụ thuộc giữa các task đang hiện
  const shown = new Map(rows.map((r) => [r.taskId, r]))
  const arrows: DepArrow[] = []
  for (const t of tasks) {
    const row = shown.get(t.id)
    if (!row) continue
    for (const d of t.dependsOn ?? []) {
      const dep = shown.get(d)
      if (!dep) continue
      const pending = statusOf(d) !== 'done'
      const lastRunEnd = Math.max(...dep.segs.filter((s) => s.kind === 'run' || s.kind === 'manual').map((s) => s.to), -Infinity)
      const fromAt = pending ? now : (dep.doneAt ?? (Number.isFinite(lastRunEnd) ? lastRunEnd : now))
      const firstRun = row.segs.find((s) => (s.kind === 'run' || s.kind === 'manual') && s.from >= fromAt - 60_000)
      arrows.push({ from: d, to: t.id, fromAt, toAt: firstRun?.from ?? now, pending })
    }
  }

  // Số task giữ slot theo thời gian (cắt theo khung)
  const ivs = rows.flatMap((r) => slotIntervals(r).map((iv) => ({ taskId: r.taskId, from: Math.max(iv.from, from), to: Math.min(iv.to, to) }))).filter((iv) => iv.to > iv.from)
  const cuts = [...new Set(ivs.flatMap((iv) => [iv.from, iv.to]))].sort((a, b) => a - b)
  const pieces: ConcPiece[] = []
  for (let i = 0; i < cuts.length - 1; i++) {
    const mid = (cuts[i] + cuts[i + 1]) / 2
    const ids = ivs.filter((iv) => iv.from <= mid && iv.to > mid).map((iv) => iv.taskId)
    if (ids.length) pieces.push({ from: cuts[i], to: cuts[i + 1], taskIds: [...new Set(ids)] })
  }
  const count = Math.max(0, ...pieces.map((p) => p.taskIds.length))
  const ranges: Timeline['peak']['ranges'] = []
  for (const p of pieces) {
    if (!count || p.taskIds.length !== count) continue
    const l = ranges[ranges.length - 1]
    if (l && l.to === p.from) {
      l.to = p.to
      for (const id of p.taskIds) if (!l.taskIds.includes(id)) l.taskIds.push(id)
    } else ranges.push({ from: p.from, to: p.to, taskIds: [...p.taskIds] })
  }

  // Xếp vào làn slot: khoảng bắt đầu sớm trước, vào làn trống đầu tiên
  const lanes: SlotLane[] = Array.from({ length: Math.max(1, input.maxParallel, count) }, () => ({ items: [] }))
  const ends = lanes.map(() => -Infinity)
  for (const iv of [...ivs].sort((a, b) => a.from - b.from || a.taskId - b.taskId)) {
    let i = ends.findIndex((e) => e <= iv.from)
    if (i < 0) i = ends.indexOf(Math.min(...ends))
    ends[i] = iv.to
    lanes[i].items.push(iv)
  }

  return { rows, arrows, pieces, peak: { count, ranges }, lanes }
}

/** Làn slot của một task tại thời điểm `at` (dùng để nối mũi tên ở chế độ xếp theo slot). */
export function laneOf(lanes: SlotLane[], taskId: number, at: number, which: 'first' | 'last'): number | undefined {
  let found: { lane: number; from: number } | undefined
  lanes.forEach((l, lane) =>
    l.items.forEach((it) => {
      if (it.taskId !== taskId) return
      if (which === 'last' && it.from <= at && (!found || it.from > found.from)) found = { lane, from: it.from }
      if (which === 'first' && it.from >= at - 60_000 && (!found || it.from < found.from)) found = { lane, from: it.from }
    }),
  )
  return found?.lane
}
