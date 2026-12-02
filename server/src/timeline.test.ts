// Test view Tiến trình (web/src/lib/timeline.ts): dựng Gantt, mũi tên phụ thuộc, số task chạy song song, làn slot.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildTimeline, laneOf, parseRange, timeTicks, timeWindow } from '../../web/src/lib/timeline.ts'
import type { PermissionRequest, ReviewAction, Run, Task, TaskStatus } from './types.ts'

const M = 60_000
const T0 = Date.UTC(2026, 11, 1, 2, 0) // mốc giả định
const at = (min: number) => T0 + min * M

type T = Pick<Task, 'id' | 'status' | 'updatedAt' | 'dependsOn'>
type R = Pick<Run, 'id' | 'taskId' | 'kind' | 'startedAt' | 'endedAt'>
const task = (id: number, status: TaskStatus, updated: number, dependsOn?: number[]): T => ({ id, status, updatedAt: at(updated), dependsOn })
const run = (id: string, taskId: number, from: number, to?: number, kind: Run['kind'] = 'initial'): R => ({ id, taskId, kind, startedAt: at(from), endedAt: to === undefined ? undefined : at(to) })
const review = (taskId: number, action: ReviewAction['action'], min: number): Pick<ReviewAction, 'taskId' | 'action' | 'createdAt'> => ({ taskId, action, createdAt: at(min) })

const build = (tasks: T[], runs: R[], reviews: ReturnType<typeof review>[] = [], permissions: Pick<PermissionRequest, 'taskId' | 'status' | 'createdAt'>[] = [], maxParallel = 3, nowMin = 120) =>
  buildTimeline({ tasks, runs, reviews, permissions, now: at(nowMin), from: at(0), to: at(130), maxParallel })

test('đoạn của task: run, chờ duyệt tới lần review, Done lấy lúc approve', () => {
  const tl = build([task(1, 'done', 40)], [run('a', 1, 10, 20)], [review(1, 'approve', 35)])
  const r = tl.rows[0]
  assert.deepEqual(
    r.segs.map((s) => [s.kind, (s.from - T0) / M, (s.to - T0) / M]),
    [
      ['run', 10, 20],
      ['review', 20, 35],
    ],
  )
  assert.equal(r.doneAt, at(35))
})

test('Request changes rồi resume: hai run, đoạn chờ duyệt ở giữa, task đang Review thì chờ tới bây giờ', () => {
  const tl = build([task(1, 'review', 70)], [run('a', 1, 10, 20), run('b', 1, 40, 60, 'resume')], [review(1, 'request_changes', 30)])
  assert.deepEqual(
    tl.rows[0].segs.map((s) => [s.kind, (s.from - T0) / M, (s.to - T0) / M]),
    [
      ['run', 10, 20],
      ['review', 20, 30],
      ['run', 40, 60],
      ['review', 60, 120],
    ],
  )
})

test('task đang chạy kéo tới bây giờ; Needs Input có đoạn chờ quyền chồng lên run', () => {
  const tl = build([task(1, 'needs_input', 50)], [run('a', 1, 30)], [], [{ taskId: 1, status: 'pending', createdAt: at(100) }])
  const kinds = tl.rows[0].segs.map((s) => [s.kind, (s.from - T0) / M, (s.to - T0) / M])
  assert.deepEqual(kinds, [
    ['run', 30, 120],
    ['input', 100, 120],
  ])
})

test('task chờ task khác: đoạn wait ghi "Chờ #id", mũi tên đang chờ tới bây giờ', () => {
  const tl = build([task(1, 'running', 10), task(2, 'queued', 15, [1])], [run('a', 1, 10)])
  const w = tl.rows.find((r) => r.taskId === 2)!.segs[0]
  assert.equal(w.kind, 'wait')
  assert.match(w.note!, /#1/)
  assert.deepEqual(tl.arrows, [{ from: 1, to: 2, fromAt: at(120), toAt: at(120), pending: true }])
})

test('mũi tên phụ thuộc đã xong: từ lúc task được chờ Done tới lúc task chờ bắt đầu', () => {
  const tl = build(
    [task(1, 'done', 30), task(2, 'done', 80, [1])],
    [run('a', 1, 0, 20), run('b', 2, 31, 50)],
    [review(1, 'merge', 30), review(2, 'approve', 60)],
  )
  assert.deepEqual(tl.arrows, [{ from: 1, to: 2, fromAt: at(30), toAt: at(31), pending: false }])
})

test('phụ thuộc tới task không hiện trong khung thì không vẽ mũi tên', () => {
  const tl = build([task(2, 'running', 50, [99])], [run('b', 2, 50)])
  assert.equal(tl.arrows.length, 0)
})

test('song song: đếm task giữ slot, đỉnh và các task ở đỉnh; làm tay không giữ slot', () => {
  const tl = build(
    [task(1, 'done', 60), task(2, 'done', 60), task(3, 'done', 60), task(4, 'done', 60)],
    [run('a', 1, 0, 40), run('b', 2, 10, 30), run('c', 3, 20, 50), run('m', 4, 0, 100, 'manual')],
  )
  assert.equal(tl.peak.count, 3)
  assert.deepEqual(tl.peak.ranges.map((r) => [(r.from - T0) / M, (r.to - T0) / M, r.taskIds.sort()]), [[20, 30, [1, 2, 3]]])
  assert.ok(tl.pieces.every((p) => !p.taskIds.includes(4)))
})

test('làn slot: không chồng nhau, task chạy sau vào làn trống; laneOf tìm đúng làn', () => {
  const tl = build(
    [task(1, 'done', 60), task(2, 'done', 60), task(3, 'done', 60)],
    [run('a', 1, 0, 40), run('b', 2, 10, 30), run('c', 3, 35, 50)],
    [],
    [],
    2,
  )
  assert.equal(tl.lanes.length, 2)
  for (const lane of tl.lanes) {
    const items = [...lane.items].sort((a, b) => a.from - b.from)
    for (let i = 1; i < items.length; i++) assert.ok(items[i].from >= items[i - 1].to)
  }
  // task 3 bắt đầu lúc 35: làn của task 2 (xong lúc 30) đã trống
  assert.equal(laneOf(tl.lanes, 3, at(35), 'first'), laneOf(tl.lanes, 2, at(30), 'last'))
})

test('chỉ hiện task có hoạt động trong khung, sắp xếp theo lúc bắt đầu', () => {
  const tl = buildTimeline({
    tasks: [task(1, 'done', -500), task(2, 'done', 60), task(3, 'backlog', 5)],
    runs: [run('a', 1, -600, -500), run('b', 2, 40, 50), run('c', 3, -10, 5, 'initial')],
    reviews: [review(1, 'approve', -490)],
    permissions: [],
    now: at(120),
    from: at(0),
    to: at(130),
    maxParallel: 3,
  })
  assert.deepEqual(
    tl.rows.map((r) => r.taskId),
    [3, 2],
  )
})

test('khung thời gian, mốc trục và đọc tham số', () => {
  const now = Date.UTC(2026, 11, 1, 5, 30)
  const w = timeWindow('24h', now)
  assert.ok(w.to > now && w.to - w.from === 24 * 3600_000)
  const ticks = timeTicks(w.from, w.to, '24h')
  assert.ok(ticks.length >= 7 && ticks.length <= 9)
  assert.ok(ticks.every((t) => new Date(t).getMinutes() === 0 && new Date(t).getHours() % 3 === 0))
  const w6 = timeWindow('6h', now)
  const t6 = timeTicks(w6.from, w6.to, '6h')
  assert.ok(t6.length >= 5 && t6.length <= 7 && t6.every((t) => new Date(t).getMinutes() === 0))
  assert.equal(parseRange('7d'), '7d')
  assert.equal(parseRange('x'), '24h')
})
