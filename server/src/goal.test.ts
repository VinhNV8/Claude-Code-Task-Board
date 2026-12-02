// Logic Mục tiêu dùng chung (web/src/lib/goal.ts): đọc bản kế hoạch của Planner, kiểm tra, chuyển thành dòng import.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  checkPlan,
  effectiveStatus,
  failStreak,
  goalFuse,
  goalHoldReason,
  checkProposal,
  proposalToRows,
  taskDepth,
  extractJson,
  goalProgress,
  nextGoalStatus,
  normalizePlan,
  parsePlannerOutput,
  planToRows,
  plannerPrompt,
  uncoveredCriteria,
  workerPrompt,
} from '../../web/src/lib/goal.ts'
import type { GoalPlanDoc } from './types.ts'

const goal = { id: 3, title: 'Xuất báo cáo Excel', idea: 'Thêm nút xuất báo cáo chi phí ra file Excel', criteria: ['Có nút Xuất', 'Có test'], maxTasks: 20 }
const plan = (tasks: object[], extra: object = {}): GoalPlanDoc => normalizePlan({ tasks, ...extra })!
const T = (code: string, o: object = {}) => ({ code, title: `Task ${code}`, prompt: `Làm phần ${code} thật cẩn thận`, ...o })

test('extractJson: lấy khối ```json cuối cùng, không có thì từ { đầu tới } cuối', () => {
  const text = 'Phân tích...\n```json\n{"tasks":[1]}\n```\nSửa lại:\n```json\n{"tasks":[2]}\n```\nHết.'
  assert.equal(extractJson(text), '{"tasks":[2]}')
  assert.equal(extractJson('Kết quả: {"tasks": []} xong'), '{"tasks": []}')
  assert.equal(extractJson('không có json'), undefined)
  // Khối ``` không phải JSON object bị bỏ qua
  assert.equal(extractJson('```bash\nnpm test\n```\n```json\n{"a":1}\n```'), '{"a":1}')
})

test('parsePlannerOutput: JSON hỏng, thiếu tasks, hợp lệ', () => {
  assert.match(parsePlannerOutput('xin chào', [], 20).errors[0], /Không tìm thấy khối JSON/)
  assert.match(parsePlannerOutput('```json\n{tasks: [}\n```', [], 20).errors[0], /JSON không hợp lệ/)
  assert.match(parsePlannerOutput('```json\n{"steps": []}\n```', [], 20).errors[0], /thiếu trường "tasks"/)
  const ok = parsePlannerOutput('```json\n' + JSON.stringify({ tasks: [T('T1', { covers: ['c1'] }), T('T2', { dependsOn: ['T1'], covers: ['C2'] })] }) + '\n```', goal.criteria, 20)
  assert.deepEqual(ok.errors, [])
  assert.equal(ok.plan!.tasks.length, 2)
  assert.deepEqual(ok.plan!.tasks[0].covers, ['C1']) // chuẩn hoá chữ hoa
})

test('normalizePlan: chấp nhận danh sách dạng chuỗi, bỏ tiêu chí mẫu trong ngoặc', () => {
  const p = normalizePlan({ criteria: ['(chỉ khi Mục tiêu chưa có tiêu chí)'], tasks: [{ code: 1, title: ' A ', prompt: 'x', dependsOn: 'T2, T3', model: 'Sonnet' }] })!
  assert.equal(p.criteria, undefined)
  assert.deepEqual(p.tasks[0], { code: '1', title: 'A', prompt: 'x', dependsOn: ['T2', 'T3'], covers: undefined, acceptance: undefined, writeScope: undefined, model: 'sonnet', priority: undefined, tags: undefined })
  assert.equal(normalizePlan([]), undefined)
  assert.equal(normalizePlan({ tasks: 'x' }), undefined)
})

test('checkPlan: mã, tiêu đề, prompt, phụ thuộc, tiêu chí, số task', () => {
  const errs = checkPlan(
    plan([T('T1', { dependsOn: ['T9', 'T1'] }), T('T1'), { code: '1x', title: '', prompt: 'ngắn' }, T('T4', { covers: ['C7'] })]),
    goal.criteria,
    3,
  )
  const all = errs.join('\n')
  assert.match(all, /4 task, vượt giới hạn 3/)
  assert.match(all, /Task T1: mã task bị trùng/)
  assert.match(all, /chờ mã "T9" không có/)
  assert.match(all, /không thể chờ chính nó/)
  assert.match(all, /Task 1x: mã task phải bắt đầu bằng chữ cái/)
  assert.match(all, /thiếu tiêu đề/)
  assert.match(all, /prompt quá ngắn/)
  assert.match(all, /tiêu chí "C7" không tồn tại/)
  assert.match(checkPlan(plan([]), [], 5)[0], /không có task nào/)
})

test('Mục tiêu chưa có tiêu chí: dùng tiêu chí Planner đề xuất', () => {
  const p = plan([T('T1', { covers: ['C1'] })], { criteria: ['Chạy được'] })
  assert.deepEqual(checkPlan(p, [], 20), [])
  assert.deepEqual(uncoveredCriteria(p, []), [])
  assert.deepEqual(uncoveredCriteria(plan([T('T1', { covers: ['C1'] })]), goal.criteria), ['C2'])
})

test('planToRows: mỗi task một dòng (từ dòng 2), mã làm cột Mã, prompt có tiêu chí', () => {
  const p = plan([T('T1', { covers: ['C1'], acceptance: ['Nút hiện ở trang Thống kê'], writeScope: ['web/**', 'docs/*.md'], model: 'haiku' }), T('T2', { dependsOn: ['T1'] })])
  const rows = planToRows(p, goal, goal.criteria)
  assert.deepEqual(
    rows.map((r) => [r.line, r.key, r.dependsOn, r.writeScope, r.model]),
    [
      [2, 'T1', [], 'web/**, docs/*.md', 'haiku'],
      [3, 'T2', ['T1'], undefined, undefined],
    ],
  )
  assert.match(rows[0].prompt, /## Tiêu chí chấp nhận\n- Nút hiện ở trang Thống kê/)
  assert.match(rows[0].prompt, /Thuộc Mục tiêu G3: Xuất báo cáo Excel/)
  assert.match(rows[0].prompt, /- C1: Có nút Xuất/)
  assert.doesNotMatch(workerPrompt(p.tasks[1], goal, goal.criteria), /góp phần đạt/)
})

test('plannerPrompt: có ý tưởng, tiêu chí theo mã, giới hạn task, góp ý', () => {
  const s = plannerPrompt(goal, 'Gộp T2 vào T1')
  assert.match(s, /Mục tiêu G3/)
  assert.match(s, /- C1: Có nút Xuất/)
  assert.match(s, /Tối đa 20 task/)
  assert.match(s, /```json/)
  assert.match(s, /## Góp ý của người dùng[\s\S]*Gộp T2 vào T1/)
  assert.match(plannerPrompt({ ...goal, criteria: [] }), /Hãy đề xuất 2–6 tiêu chí/)
})

test('goalProgress / nextGoalStatus: mọi task worker xong thì chờ nghiệm thu', () => {
  const ts = [
    { goalId: 3, goalRole: 'planner' as const, status: 'done' as const },
    { goalId: 3, goalRole: 'worker' as const, status: 'done' as const },
    { goalId: 3, goalRole: 'worker' as const, status: 'running' as const },
    { goalId: 4, goalRole: 'worker' as const, status: 'review' as const },
  ]
  assert.deepEqual(goalProgress(3, ts), { total: 2, done: 1, running: 1, review: 0, failed: 0, queued: 0 })
  assert.equal(nextGoalStatus({ id: 3, status: 'running' }, ts), 'running')
  ts[2].status = 'done'
  assert.equal(nextGoalStatus({ id: 3, status: 'running' }, ts), 'awaiting_acceptance')
  // Trạng thái khác do người dùng / Planner quyết định
  assert.equal(nextGoalStatus({ id: 3, status: 'cancelled' }, ts), 'cancelled')
})

test('taskDepth: đếm theo parentTaskId, không lặp vô hạn khi dữ liệu vòng', () => {
  const all = [{ id: 1 }, { id: 2, parentTaskId: 1 }, { id: 3, parentTaskId: 2 }, { id: 8, parentTaskId: 9 }, { id: 9, parentTaskId: 8 }]
  assert.equal(taskDepth(1, all), 0)
  assert.equal(taskDepth(3, all), 2)
  assert.ok(taskDepth(8, all) <= 2)
})

test('checkProposal: đúng Mục tiêu, số task, độ sâu, mã trùng, phụ thuộc (FR-126, FR-160)', () => {
  const g = { id: 3, status: 'running' as const, maxTasks: 4 }
  const goalTasks = [
    { id: 10, goalId: 3, goalRole: 'worker' as const, planCode: 'T1' },
    { id: 11, goalId: 3, goalRole: 'worker' as const, planCode: 'T2', parentTaskId: 10 },
    { id: 12, goalId: 3, goalRole: 'planner' as const },
  ]
  const ctx = (source: object, o: object = {}) => ({ goal: g, source: { id: 10, goalId: 3, goalRole: 'worker' as const, ...source }, goalTasks, criteria: ['Có nút'], ...o })
  assert.deepEqual(checkProposal(plan([T('T3', { dependsOn: ['T1', '#11'], covers: ['C1'] })]), ctx({})), [])
  assert.match(checkProposal(plan([T('T3')]), ctx({ goalRole: 'planner' }))[0], /không thuộc/)
  assert.match(checkProposal(plan([T('T3')]), ctx({}, { goal: { ...g, status: 'done' } }))[0], /không còn chạy/)
  assert.match(checkProposal(plan([T('T3'), T('T4'), T('T5')]), ctx({})).join(), /vượt giới hạn 4 task/)
  // Task #11 đã là task đề xuất (độ sâu 1): đề xuất tiếp được (2); giới hạn 1 thì không
  assert.deepEqual(checkProposal(plan([T('T3')]), ctx({ id: 11 })), [])
  assert.match(checkProposal(plan([T('T3')]), ctx({ id: 11 }, { maxDepth: 1 })).join(), /độ sâu 2/)
  const errs = checkProposal(plan([T('T1'), T('T4', { dependsOn: ['X9', '#12'], covers: ['C7'] })]), ctx({})).join('\n')
  assert.match(errs, /T1: mã đã dùng cho task #10/)
  assert.match(errs, /chờ "X9"/)
  assert.match(errs, /chờ "#12"/)
  assert.match(errs, /C7/)
})

test('proposalToRows: phụ thuộc vào mã task đã có đổi thành #id', () => {
  const goalTasks = [{ id: 10, goalId: 3, goalRole: 'worker' as const, planCode: 'T1' }]
  const rows = proposalToRows(plan([T('T3', { dependsOn: ['T1'] }), T('T4', { dependsOn: ['T3', '#10'] })]), goal, goal.criteria, goalTasks)
  assert.deepEqual(rows.map((r) => r.dependsOn), [['#10'], ['T3', '#10']])
  assert.match(rows[0].prompt, /Thuộc Mục tiêu G3/)
})

test('failStreak / goalFuse: budget, số task, lỗi liên tiếp tính từ lần Tiếp tục (FR-160)', () => {
  const w = (id: number, status: string, updatedAt: number) => ({ id, goalId: 1, goalRole: 'worker' as const, status: status as 'done', updatedAt })
  const ts = [w(1, 'done', 10), w(2, 'failed', 20), w(3, 'failed', 30), w(4, 'failed', 40), w(5, 'running', 50)]
  assert.equal(failStreak(1, ts), 3)
  assert.equal(failStreak(1, ts, 25), 2)
  assert.equal(failStreak(1, [...ts, w(6, 'done', 60)]), 0)
  const g = { id: 1, maxTasks: 20 }
  assert.match(goalFuse(g, ts, [])!, /3 task lỗi liên tiếp/)
  assert.equal(goalFuse({ ...g, resumedAt: 35 }, ts, []), undefined)
  const runs = [{ taskId: 1, costUsd: 3 }, { taskId: 2, costUsd: 2.5 }, { taskId: 99, costUsd: 100 }]
  assert.match(goalFuse({ ...g, budgetUsd: 5, resumedAt: 100 }, ts, runs)!, /Chi phí \$5\.50 đã chạm budget \$5\.00/)
  assert.equal(goalFuse({ ...g, budgetUsd: 6, resumedAt: 100 }, ts, runs), undefined)
  assert.match(goalFuse({ ...g, maxTasks: 4, resumedAt: 100 }, ts, [])!, /5 task, vượt giới hạn 4/)
})

test('goalHoldReason / effectiveStatus: task Mục tiêu chờ khi tạm dừng hoặc engine dừng (FR-160, FR-162)', () => {
  assert.equal(goalHoldReason({}, { id: 1, status: 'paused' }, true), undefined, 'task thường không bị giữ')
  assert.match(goalHoldReason({ goalId: 1 }, { id: 1, status: 'running' }, true)!, /Engine đang dừng/)
  assert.match(goalHoldReason({ goalId: 1 }, { id: 1, status: 'paused' }, false)!, /G1 đang tạm dừng/)
  assert.equal(goalHoldReason({ goalId: 1 }, { id: 1, status: 'running' }, false), undefined)
  assert.equal(effectiveStatus({ status: 'paused', pausedFrom: 'awaiting_plan_approval' }), 'awaiting_plan_approval')
  assert.equal(effectiveStatus({ status: 'running' }), 'running')
})
