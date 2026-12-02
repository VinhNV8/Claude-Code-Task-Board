// SPEC-ENGINE P11: luồng Mục tiêu qua API thật (DB in-memory, không spawn agent).
//   Tạo Mục tiêu → Planner vào hàng đợi → Planner xong → bản kế hoạch → duyệt → task worker có goal_id, phụ thuộc theo mã.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

process.env.TASKBOARD_DATA = mkdtempSync(join(tmpdir(), 'taskboard goals '))
process.env.TASKBOARD_DB = ':memory:'
const { projects, runs, settings, tasks, goals, goalPlans, goalProposals } = await import('./db.ts')
const { INTERNAL_TOKEN } = await import('./config.ts')
const { setLauncherForTest, updateTask } = await import('./runner.ts')
const { setAdapterForTest } = await import('./agents/index.ts')
const { claudeAdapter } = await import('./agents/claude.ts')
const { routes } = await import('./routes.ts')
const { default: Fastify } = await import('fastify')
import type { Goal, GoalPlan, GoalProposal, Task } from './types.ts'

const launched: number[] = []
setLauncherForTest((t) => {
  launched.push(t.id)
  tasks.patch(t.id, { status: 'running' })
})
setAdapterForTest('claude', { ...claudeAdapter, findBin: () => ({ path: 'C:\\Tools\\claude.exe', source: 'test' }) })
const app = Fastify()
await app.register(routes)
after(async () => {
  setLauncherForTest()
  setAdapterForTest('claude')
  await app.close()
})

settings.set({ ...settings.get(), maxParallel: 5 })
const DIR = process.env.TASKBOARD_DATA!
const project = (id: string, o: object = {}) =>
  projects.upsert({ id, name: id, repoPath: DIR, mainBranch: 'main', permissionMode: 'acceptEdits', allowedTools: [], maxParallel: 5, budgetAction: 'warn', deliveryMode: 'direct', ...o })
project('p')
// Project chỉ chạy 1 task một lúc và đang bận: góp ý cho Planner vào hàng đợi, không spawn agent thật.
project('busy', { maxParallel: 1 })
tasks.create({ projectId: 'busy', title: 'đang chạy', prompt: 'giữ slot của project', status: 'running', priority: 'normal', permissionMode: 'acceptEdits', tags: [] })

async function api<T = Record<string, unknown>>(method: string, url: string, payload?: unknown) {
  const res = await app.inject({ method: method as 'GET', url, payload: payload as object })
  return { status: res.statusCode, body: res.json() as T & { error?: string; code?: string } }
}
const ticks = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
}

/** Giả lập Planner chạy xong: run có kết quả `summary`, task sang Review ở giai đoạn Kế hoạch. */
async function plannerFinishes(planner: Task, summary: string) {
  const run = runs.create({ id: randomUUID(), taskId: planner.id, kind: 'initial', sessionId: 's-' + planner.id, startedAt: Date.now(), agent: 'claude', phase: 'plan' })
  runs.finish(run.id, { endedAt: Date.now(), exitCode: 0, summary })
  // baseRef: mode Ghi thẳng, Approve chỉ đánh dấu Done
  updateTask(planner.id, { status: 'review', planPhase: 'plan', sessionId: 's-' + planner.id, baseRef: 'base' })
  await ticks()
}

const json = (o: object) => 'Phân tích xong.\n```json\n' + JSON.stringify(o) + '\n```'
const PLAN = {
  tasks: [
    { code: 'T1', title: 'API xuất dữ liệu', prompt: 'Thêm API /api/stats/export trả dữ liệu chi phí', covers: ['C1'], writeScope: ['server/**'] },
    { code: 'T2', title: 'Nút Xuất Excel', prompt: 'Thêm nút Xuất Excel ở trang Thống kê gọi API', dependsOn: ['T1'], covers: ['C1'], acceptance: ['Bấm nút tải file'] },
    { code: 'T3', title: 'Test cho API xuất', prompt: 'Viết test cho API /api/stats/export', dependsOn: ['T1'], covers: ['C2'] },
  ],
}

test('tạo Mục tiêu: kiểm tra đầu vào', async () => {
  assert.equal((await api('POST', '/api/goals', { projectId: 'x', title: 'a', idea: 'ý tưởng đủ dài' })).status, 400)
  assert.match((await api('POST', '/api/goals', { projectId: 'p', title: '', idea: 'ý tưởng đủ dài' })).body.error!, /tiêu đề/)
  assert.match((await api('POST', '/api/goals', { projectId: 'p', title: 'a', idea: 'ngắn' })).body.error!, /ý tưởng/)
  assert.match((await api('POST', '/api/goals', { projectId: 'p', title: 'a', idea: 'ý tưởng đủ dài', plannerModel: 'auto' })).body.error!, /model cụ thể/)
  assert.match((await api('POST', '/api/goals', { projectId: 'p', title: 'a', idea: 'ý tưởng đủ dài', maxTasks: 0 })).body.error!, /từ 1 đến 50/)
})

test('luồng chính: Planner vào hàng đợi → bản kế hoạch → duyệt → task worker gắn Mục tiêu, chờ nhau theo mã', async () => {
  const r = await api<{ goal: Goal; planner: Task }>('POST', '/api/goals', {
    projectId: 'p',
    title: 'Xuất báo cáo Excel',
    idea: 'Thêm chức năng xuất báo cáo chi phí ra Excel',
    criteria: '- Có nút Xuất ở trang Thống kê\n- Có test cho API',
  })
  assert.equal(r.status, 200)
  const { goal, planner } = r.body
  assert.deepEqual(goal.criteria, ['Có nút Xuất ở trang Thống kê', 'Có test cho API'])
  assert.equal(goal.status, 'planning')
  assert.equal(planner.goalId, goal.id)
  assert.equal(planner.goalRole, 'planner')
  assert.equal(planner.planMode, 'only')
  assert.equal(planner.model, 'opus')
  assert.match(planner.prompt, /- C1: Có nút Xuất/)
  assert.ok(launched.includes(planner.id), 'Planner được chạy ngay khi có slot')

  await plannerFinishes(tasks.get(planner.id)!, json(PLAN))
  let g = (await api<{ goal: Goal; plans: GoalPlan[] }>('GET', `/api/goals/${goal.id}`)).body
  assert.equal(g.goal.status, 'awaiting_plan_approval')
  assert.equal(g.plans.length, 1)
  assert.deepEqual(g.plans[0].errors, [])
  assert.equal(g.plans[0].plan!.tasks.length, 3)

  // Kiểm tra trước (dry run) không tạo task
  const before = tasks.all().length
  const check = await api<{ errors: string[]; rows: { status: string }[]; uncovered: string[] }>('POST', `/api/goals/${goal.id}/plan/check`, {})
  assert.deepEqual(check.body.errors, [])
  assert.deepEqual(check.body.rows.map((x) => x.status), ['ok', 'ok', 'ok'])
  assert.deepEqual(check.body.uncovered, [])
  assert.equal(tasks.all().length, before)

  // Người dùng sửa tiêu đề T3 rồi duyệt, chưa chạy ngay
  const edited = { tasks: PLAN.tasks.map((t) => (t.code === 'T3' ? { ...t, title: 'Test API xuất (đã sửa)' } : t)) }
  const ok = await api<{ goal: Goal; tasks: Task[] }>('POST', `/api/goals/${goal.id}/plan/approve`, { plan: edited, run: false })
  assert.equal(ok.status, 200, ok.body.error)
  assert.equal(ok.body.goal.status, 'running')
  const ws = ok.body.tasks
  assert.deepEqual(ws.map((t) => [t.planCode, t.goalRole, t.goalId, t.status]), [
    ['T1', 'worker', goal.id, 'backlog'],
    ['T2', 'worker', goal.id, 'backlog'],
    ['T3', 'worker', goal.id, 'backlog'],
  ])
  assert.equal(ws[2].title, 'Test API xuất (đã sửa)')
  assert.deepEqual(ws[1].dependsOn, [ws[0].id])
  assert.deepEqual(ws[2].dependsOn, [ws[0].id])
  assert.deepEqual(ws[1].covers, ['C1'])
  assert.deepEqual(ws[0].writeScope, ['server/**'])
  assert.match(ws[1].prompt, /## Tiêu chí chấp nhận\n- Bấm nút tải file/)
  assert.equal(tasks.get(planner.id)!.status, 'done', 'Planner "Chỉ kế hoạch" được chấp nhận')
  assert.equal(goalPlans.byGoal(goal.id)[0].status, 'approved')
  assert.equal(goalPlans.byGoal(goal.id)[0].approved!.tasks[2].title, 'Test API xuất (đã sửa)')

  // Duyệt lần nữa: không còn ở bước duyệt
  assert.equal((await api('POST', `/api/goals/${goal.id}/plan/approve`, {})).status, 409)
  // Chưa xong hết task: chưa nghiệm thu được
  assert.equal((await api('POST', `/api/goals/${goal.id}/accept`)).status, 409)

  // Mọi task worker xong → chờ nghiệm thu → nghiệm thu
  for (const t of ws) updateTask(t.id, { status: 'done' })
  g = (await api<{ goal: Goal; plans: GoalPlan[] }>('GET', `/api/goals/${goal.id}`)).body
  assert.equal(g.goal.status, 'awaiting_acceptance')
  const acc = await api<Goal>('POST', `/api/goals/${goal.id}/accept`)
  assert.equal(acc.body.status, 'done')
})

test('bản kế hoạch hỏng: tự góp ý cho Planner một lần, lần sau chờ người', async () => {
  const { body } = await api<{ goal: Goal; planner: Task }>('POST', '/api/goals', { projectId: 'busy', title: 'Hỏng', idea: 'Ý tưởng để thử JSON hỏng' })
  const planner = tasks.get(body.planner.id)!
  await plannerFinishes(planner, 'Không có JSON nào cả')
  let t = tasks.get(planner.id)!
  assert.equal(t.status, 'queued', 'tự góp ý → Planner chờ slot để lập lại')
  assert.match(t.pendingFeedback!, /chưa dùng được[\s\S]*Không tìm thấy khối JSON/)
  let g = (await api<{ goal: Goal; plans: GoalPlan[] }>('GET', `/api/goals/${body.goal.id}`)).body
  assert.equal(g.goal.status, 'planning')

  // Lần hai vẫn hỏng: không tự góp ý nữa, người dùng thấy lỗi
  await plannerFinishes(t, '```json\n{"tasks": [{"code": "T1"}]}\n```')
  t = tasks.get(planner.id)!
  assert.equal(t.status, 'review')
  g = (await api<{ goal: Goal; plans: GoalPlan[] }>('GET', `/api/goals/${body.goal.id}`)).body
  assert.equal(g.goal.status, 'awaiting_plan_approval')
  assert.equal(g.plans.length, 2)
  assert.equal(g.plans[0].status, 'superseded')
  assert.ok(g.plans[1].errors.some((e) => /thiếu tiêu đề/.test(e)))
  const bad = await api('POST', `/api/goals/${body.goal.id}/plan/approve`, {})
  assert.equal(bad.status, 400)
  assert.equal(bad.body.code, 'PLAN_INVALID')

  // Góp ý của người dùng: Planner lập lại (vào hàng đợi vì project bận)
  const fb = await api<{ goal: Goal }>('POST', `/api/goals/${body.goal.id}/plan/feedback`, { feedback: 'Chia nhỏ hơn và ghi đủ tiêu đề' })
  assert.equal(fb.status, 200, fb.body.error)
  assert.equal(fb.body.goal.status, 'planning')
  assert.match(tasks.get(planner.id)!.pendingFeedback!, /Chia nhỏ hơn/)
})

test('Mục tiêu chưa có tiêu chí: tiêu chí Planner đề xuất được lưu khi duyệt', async () => {
  const { body } = await api<{ goal: Goal; planner: Task }>('POST', '/api/goals', { projectId: 'p', title: 'Không tiêu chí', idea: 'Ý tưởng chưa có tiêu chí' })
  assert.match(body.planner.prompt, /Hãy đề xuất 2–6 tiêu chí/)
  await plannerFinishes(tasks.get(body.planner.id)!, json({ criteria: ['Trang chạy được'], tasks: [{ code: 'A', title: 'Làm trang', prompt: 'Làm trang giới thiệu', covers: ['C1'] }] }))
  const ok = await api<{ goal: Goal; tasks: Task[] }>('POST', `/api/goals/${body.goal.id}/plan/approve`, {})
  assert.equal(ok.status, 200, ok.body.error)
  assert.deepEqual(ok.body.goal.criteria, ['Trang chạy được'])
  // run mặc định: task vào hàng đợi và được chạy
  assert.ok(launched.includes(ok.body.tasks[0].id))
})

test('huỷ Mục tiêu: task đang chạy dừng, task trong hàng đợi về Backlog', async () => {
  const { body } = await api<{ goal: Goal; planner: Task }>('POST', '/api/goals', { projectId: 'p', title: 'Sẽ huỷ', idea: 'Ý tưởng sẽ bị huỷ', criteria: ['x'] })
  await plannerFinishes(tasks.get(body.planner.id)!, json({ tasks: [{ code: 'A', title: 'A', prompt: 'Làm phần A', covers: ['C1'] }, { code: 'B', title: 'B', prompt: 'Làm phần B', dependsOn: ['A'] }] }))
  const ok = await api<{ tasks: Task[] }>('POST', `/api/goals/${body.goal.id}/plan/approve`, {})
  const [a, b] = ok.body.tasks
  // Mode Ghi thẳng chạy mỗi lúc 1 task trong project: giả lập A đang chạy
  updateTask(a.id, { status: 'running' })
  assert.equal(tasks.get(b.id)!.status, 'queued')
  const c = await api<Goal>('POST', `/api/goals/${body.goal.id}/cancel`)
  assert.equal(c.body.status, 'cancelled')
  assert.equal(tasks.get(a.id)!.status, 'failed')
  assert.equal(tasks.get(b.id)!.status, 'backlog')
  assert.equal((await api('POST', `/api/goals/${body.goal.id}/cancel`)).status, 409)
})

test('propose_tasks (AC-76): L1 chờ duyệt, sai thì từ chối kèm lý do, duyệt thì tạo task con', async () => {
  const { body } = await api<{ goal: Goal; planner: Task }>('POST', '/api/goals', { projectId: 'p', title: 'Đề xuất', idea: 'Ý tưởng để thử đề xuất task', criteria: ['x'], maxTasks: 4 })
  await plannerFinishes(tasks.get(body.planner.id)!, json({ tasks: [{ code: 'T1', title: 'Một', prompt: 'Làm phần một', covers: ['C1'] }] }))
  const ok = await api<{ tasks: Task[] }>('POST', `/api/goals/${body.goal.id}/plan/approve`, { run: false })
  const [t1] = ok.body.tasks
  const propose = (payload: object, token = INTERNAL_TOKEN) =>
    app
      .inject({ method: 'POST', url: '/api/internal/propose-tasks', headers: { 'x-taskboard-token': token }, payload })
      .then((r) => ({ status: r.statusCode, body: r.json() as { status: string; message: string; proposalId: number } }))
  assert.equal((await propose({ taskId: t1.id, reason: 'x', tasks: [] }, 'sai')).status, 401)

  // Sai: thiếu reason, mã trùng T1 → từ chối, không tạo task, vẫn lưu để người xem
  const before = tasks.all().length
  let r = await propose({ taskId: t1.id, reason: '', tasks: [{ code: 'T2', title: 'Hai', prompt: 'Làm phần hai' }] })
  assert.equal(r.body.status, 'rejected')
  assert.match(r.body.message, /reason/)
  r = await propose({ taskId: t1.id, reason: 'thiếu', tasks: [{ code: 'T1', title: 'Hai', prompt: 'Làm phần hai' }] })
  assert.equal(r.body.status, 'rejected')
  assert.match(r.body.message, /mã đã dùng/)
  assert.equal(tasks.all().length, before)

  // Hợp lệ: chờ duyệt (L1), chưa có task mới
  r = await propose({ taskId: t1.id, reason: 'Còn thiếu test', tasks: [{ code: 'T2', title: 'Test', prompt: 'Viết test cho phần một', dependsOn: ['T1'], covers: ['C1'] }] })
  assert.equal(r.body.status, 'pending', r.body.message)
  assert.match(r.body.message, /chờ người dùng duyệt/)
  assert.equal(tasks.all().length, before)
  const pid = r.body.proposalId
  const g = await api<{ proposals: GoalProposal[] }>('GET', `/api/goals/${body.goal.id}`)
  assert.deepEqual(g.body.proposals.map((p) => [p.status, !!p.autoRejected]), [['rejected', true], ['rejected', true], ['pending', false]])

  // Duyệt: task con gắn Mục tiêu, parentTaskId, chờ T1 qua #id
  const a = await api<{ proposal: GoalProposal; tasks: Task[] }>('POST', `/api/goal-proposals/${pid}/approve`, { run: false })
  assert.equal(a.status, 200, a.body.error)
  const [t2] = a.body.tasks
  assert.deepEqual([t2.goalId, t2.goalRole, t2.planCode, t2.parentTaskId, t2.status], [body.goal.id, 'worker', 'T2', t1.id, 'backlog'])
  assert.deepEqual(t2.dependsOn, [t1.id])
  assert.deepEqual(a.body.proposal.createdTaskIds, [t2.id])
  assert.equal((await api('POST', `/api/goal-proposals/${pid}/approve`, {})).status, 409)

  // Độ sâu: T2 (độ sâu 1) đề xuất T3 (2) được; T3 đề xuất tiếp (3) bị từ chối
  r = await propose({ taskId: t2.id, reason: 'thêm', tasks: [{ code: 'T3', title: 'Ba', prompt: 'Làm phần ba' }] })
  assert.equal(r.body.status, 'pending', r.body.message)
  const a3 = await api<{ tasks: Task[] }>('POST', `/api/goal-proposals/${r.body.proposalId}/approve`, { run: false })
  r = await propose({ taskId: a3.body.tasks[0].id, reason: 'thêm nữa', tasks: [{ code: 'T4', title: 'Bốn', prompt: 'Làm phần bốn' }] })
  assert.equal(r.body.status, 'rejected')
  assert.match(r.body.message, /độ sâu 3/)

  // Từ chối thủ công kèm lý do; số task vượt maxTasks (4) bị từ chối
  r = await propose({ taskId: t1.id, reason: 'thêm', tasks: [{ code: 'T5', title: 'Năm', prompt: 'Làm phần năm' }] })
  const rej = await api<{ proposal: GoalProposal }>('POST', `/api/goal-proposals/${r.body.proposalId}/reject`, { reason: 'Không cần' })
  assert.deepEqual([rej.body.proposal.status, rej.body.proposal.rejectReason], ['rejected', 'Không cần'])
  r = await propose({ taskId: t1.id, reason: 'thêm', tasks: [{ code: 'T6', title: 'Sáu', prompt: 'Làm phần sáu' }, { code: 'T7', title: 'Bảy', prompt: 'Làm phần bảy' }] })
  assert.match(r.body.message, /vượt giới hạn 4 task/)

  // Huỷ Mục tiêu: đề xuất đang chờ bị từ chối
  r = await propose({ taskId: t1.id, reason: 'thêm', tasks: [{ code: 'T8', title: 'Tám', prompt: 'Làm phần tám' }] })
  assert.equal(r.body.status, 'pending', r.body.message)
  await api('POST', `/api/goals/${body.goal.id}/cancel`)
  assert.equal(goalProposals.get(r.body.proposalId)!.status, 'rejected')
})

/** Mục tiêu đã duyệt kế hoạch (chưa chạy task nào), budget tuỳ chọn. */
let projectSeq = 0
async function runningGoal(title: string, extra: object = {}, codes = ['A', 'B']) {
  // Project riêng: mode Ghi thẳng chỉ chạy 1 task mỗi project
  const projectId = 'rg' + ++projectSeq
  project(projectId)
  const { body } = await api<{ goal: Goal; planner: Task }>('POST', '/api/goals', { projectId, title, idea: `Ý tưởng cho ${title}`, criteria: ['x'], ...extra })
  await plannerFinishes(tasks.get(body.planner.id)!, json({ tasks: codes.map((c) => ({ code: c, title: c, prompt: `Làm phần ${c} cẩn thận`, covers: ['C1'] })) }))
  const ok = await api<{ tasks: Task[]; goal: Goal }>('POST', `/api/goals/${body.goal.id}/plan/approve`, { run: false })
  assert.equal(ok.status, 200, ok.body.error)
  return { goal: ok.body.goal, planner: body.planner, workers: ok.body.tasks }
}

test('tạm dừng / tiếp tục: task Mục tiêu giữ trong hàng đợi, có blockedReason, task thường vẫn chạy (FR-160)', async () => {
  const { goal, workers } = await runningGoal('Tạm dừng')
  const p = await api<Goal>('POST', `/api/goals/${goal.id}/pause`)
  assert.deepEqual([p.body.status, p.body.pausedBy, p.body.pausedFrom], ['paused', 'user', 'running'])
  launched.length = 0
  await api('POST', `/api/tasks/${workers[0].id}/queue`)
  updateTask(workers[0].id, { status: 'queued' })
  const { pump } = await import('./runner.ts')
  pump()
  assert.ok(!launched.includes(workers[0].id), 'task của Mục tiêu tạm dừng không được chạy')
  const st = await api<{ tasks: Task[] }>('GET', '/api/state')
  assert.match(st.body.tasks.find((t) => t.id === workers[0].id)!.blockedReason!, /đang tạm dừng/)
  // Task xong khi đang dừng: trạng thái chờ nghiệm thu được ghi vào pausedFrom, không ghi đè paused
  updateTask(workers[1].id, { status: 'done' })
  assert.equal(goals.get(goal.id)!.status, 'paused')
  const r = await api<Goal>('POST', `/api/goals/${goal.id}/resume`)
  assert.equal(r.status, 200, r.body.error)
  assert.deepEqual([r.body.status, r.body.pausedBy, r.body.pausedFrom], ['running', undefined, undefined])
  assert.ok(launched.includes(workers[0].id), 'Tiếp tục thì task trong hàng đợi được chạy')
  assert.equal((await api('POST', `/api/goals/${goal.id}/resume`)).status, 409)
})

test('cầu chì budget: chạm budget thì tạm dừng, Tiếp tục phải tăng budget; lỗi liên tiếp (FR-160, AC-95)', async () => {
  const { goal, workers } = await runningGoal('Cầu chì', { budgetUsd: 1 }, ['A', 'B', 'C', 'D'])
  const run = runs.create({ id: randomUUID(), taskId: workers[0].id, kind: 'initial', sessionId: 's', startedAt: Date.now(), agent: 'claude' })
  runs.finish(run.id, { endedAt: Date.now(), exitCode: 0, costUsd: 1.2 })
  updateTask(workers[0].id, { status: 'review' })
  await ticks()
  let g = goals.get(goal.id)!
  assert.deepEqual([g.status, g.pausedBy], ['paused', 'fuse'])
  assert.match(g.statusReason!, /Cầu chì: Chi phí \$1\.20 đã chạm budget \$1\.00/)
  const no = await api('POST', `/api/goals/${goal.id}/resume`)
  assert.deepEqual([no.status, no.body.code], [409, 'FUSE'])
  const yes = await api<Goal>('POST', `/api/goals/${goal.id}/resume`, { budgetUsd: 5 })
  assert.deepEqual([yes.status, yes.body.status, yes.body.budgetUsd], [200, 'running', 5])

  // 3 task lỗi liên tiếp → tạm dừng; Tiếp tục tính lại chuỗi lỗi từ đầu
  for (const t of workers.slice(1)) updateTask(t.id, { status: 'failed', failReason: 'x' })
  await ticks()
  g = goals.get(goal.id)!
  assert.equal(g.status, 'paused')
  assert.match(g.statusReason!, /3 task lỗi liên tiếp/)
  assert.equal((await api<Goal>('POST', `/api/goals/${goal.id}/resume`)).body.status, 'running')
})

test('Dừng engine: Mục tiêu đang chạy tạm dừng, không tạo Mục tiêu mới; bật lại thì tiếp tục (FR-162, AC-95)', async () => {
  const a = await runningGoal('Engine A')
  const b = await runningGoal('Engine B')
  await api('POST', `/api/goals/${b.goal.id}/pause`) // người dùng tự dừng: bật engine không tự tiếp tục
  const stop = await api<{ stoppedAt?: number }>('POST', '/api/engine/stop')
  assert.ok(stop.body.stoppedAt)
  assert.deepEqual([goals.get(a.goal.id)!.status, goals.get(a.goal.id)!.pausedBy], ['paused', 'engine'])
  assert.equal(goals.get(b.goal.id)!.pausedBy, 'user')
  const blocked = await api('POST', '/api/goals', { projectId: 'p', title: 'Mới', idea: 'Ý tưởng khi engine dừng' })
  assert.deepEqual([blocked.status, blocked.body.code], [409, 'ENGINE_STOPPED'])
  assert.equal((await api('POST', `/api/goals/${a.goal.id}/resume`)).body.code, 'ENGINE_STOPPED')
  // Task thường vẫn chạy được
  const plain = tasks.create({ projectId: 'busy', title: 'thường', prompt: 'task thường ngoài Mục tiêu', status: 'queued', priority: 'normal', permissionMode: 'acceptEdits', tags: [] })
  const { goalHold } = await import('./engine.ts')
  assert.equal(goalHold(plain), undefined)
  assert.match(goalHold({ ...a.workers[0], status: 'queued' })!, /Engine đang dừng/)
  assert.ok((await api<{ engine: { stoppedAt?: number } }>('GET', '/api/state')).body.engine.stoppedAt)

  const start = await api<{ stoppedAt?: number }>('POST', '/api/engine/start')
  assert.equal(start.body.stoppedAt, undefined)
  assert.equal(goals.get(a.goal.id)!.status, 'running')
  assert.equal(goals.get(b.goal.id)!.status, 'paused')
})

test('/api/state có goals và goalPlans', async () => {
  const s = await api<{ goals: Goal[]; goalPlans: GoalPlan[] }>('GET', '/api/state')
  assert.ok(s.body.goals.length >= 4)
  assert.ok(s.body.goalPlans.length >= 4)
})
