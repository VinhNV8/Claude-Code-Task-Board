// Mục tiêu và Planner (docs/SPEC-ENGINE.md P11). Hàm thuần, dùng chung cho server và giao diện,
// test ở server/src/goal.test.ts.
//   - Prompt của Planner (FR-121) và cách đọc bản kế hoạch JSON trong kết quả (FR-122).
//   - Chuyển bản kế hoạch thành dòng import để đi qua đúng quy tắc I1–I7 của import task (D2).
import type { Goal, GoalPlanDoc, GoalPlanTask, GoalStatus, Run, Task } from '../types.ts'
import type { ImportRow } from './taskImport.ts'

export const GOAL_MAX_TASKS = 20
export const GOAL_TITLE_MAX = 200
export const GOAL_IDEA_MAX = 20_000
export const GOAL_CRITERIA_MAX = 20
const CODE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,11}$/

/** Mã tiêu chí theo thứ tự: C1, C2… */
export const criterionId = (i: number) => `C${i + 1}`

export const GOAL_ACTIVE: GoalStatus[] = ['planning', 'awaiting_plan_approval', 'running', 'awaiting_acceptance', 'needs_human', 'paused']

/**
 * Prompt của Planner. Planner chạy "Chỉ kế hoạch" (mode plan, không sửa file), đọc project rồi trả về
 * một khối JSON ở cuối câu trả lời.
 */
export function plannerPrompt(goal: Pick<Goal, 'id' | 'title' | 'idea' | 'criteria' | 'maxTasks'>, feedback?: string): string {
  const criteria = goal.criteria.length
    ? goal.criteria.map((c, i) => `- ${criterionId(i)}: ${c}`).join('\n')
    : '(Chưa có. Hãy đề xuất 2–6 tiêu chí kiểm chứng được trong trường "criteria", mã C1, C2… theo thứ tự.)'
  return [
    `Bạn là Planner của Mục tiêu G${goal.id} trên Agent Task Board. Nhiệm vụ: đọc project trong thư mục hiện tại, rồi chia ý tưởng dưới đây thành các task để agent khác thực hiện. KHÔNG sửa file nào.`,
    '',
    `## Mục tiêu: ${goal.title}`,
    '',
    goal.idea.trim(),
    '',
    '## Tiêu chí hoàn thành',
    criteria,
    '',
    '## Cách chia task',
    '- Mỗi task làm xong được trong một lượt chạy của agent (khoảng dưới 30 phút), có kết quả kiểm chứng được.',
    '- Prompt của task phải tự đủ: ghi rõ file/module liên quan, việc cần làm, cách kiểm tra. Agent làm task không đọc được kế hoạch này.',
    '- Phạm vi ghi (writeScope) hẹp nhất có thể, dạng mẫu đường dẫn như `server/src/stats*.ts`. Bỏ trống nếu không xác định được.',
    '- dependsOn chỉ ghi khi task thật sự cần kết quả của task khác. Task không phụ thuộc nhau sẽ chạy song song.',
    '- covers: mã tiêu chí hoàn thành mà task góp phần đạt. Mỗi tiêu chí phải có ít nhất một task phủ.',
    `- Tối đa ${goal.maxTasks} task. Ưu tiên ít task, mỗi task rõ ràng.`,
    '',
    '## Định dạng trả lời',
    'Trình bày ngắn gọn phân tích của bạn, sau đó kết thúc câu trả lời bằng ĐÚNG MỘT khối ```json có dạng:',
    '```json',
    JSON.stringify(
      {
        criteria: ['(chỉ khi Mục tiêu chưa có tiêu chí)'],
        tasks: [
          {
            code: 'T1',
            title: 'Tiêu đề ngắn',
            prompt: 'Yêu cầu đầy đủ cho agent thực hiện',
            dependsOn: [],
            covers: ['C1'],
            acceptance: ['Điều kiện để coi task là xong'],
            writeScope: ['src/module/**'],
            model: 'sonnet',
          },
        ],
        notes: 'Giả định, rủi ro (nếu có)',
      },
      null,
      2,
    ),
    '```',
    'model là một trong haiku, sonnet, opus (chọn theo độ khó), có thể bỏ trống.',
    ...(feedback?.trim() ? ['', '## Góp ý của người dùng cho bản kế hoạch trước', feedback.trim()] : []),
  ].join('\n')
}

/** Lấy khối JSON cuối cùng trong kết quả: ưu tiên khối ```json, không có thì từ `{` đầu tới `}` cuối. */
export function extractJson(text: string): string | undefined {
  const fences = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gi)].map((m) => m[1].trim()).filter((s) => s.startsWith('{'))
  if (fences.length) return fences[fences.length - 1]
  const a = text.indexOf('{')
  const b = text.lastIndexOf('}')
  return a >= 0 && b > a ? text.slice(a, b + 1) : undefined
}

const strList = (v: unknown): string[] | undefined => {
  if (v === undefined || v === null) return undefined
  if (typeof v === 'string') return v.split(',').map((s) => s.trim()).filter(Boolean)
  if (!Array.isArray(v)) return undefined
  return v.map((x) => (typeof x === 'string' ? x.trim() : typeof x === 'number' ? String(x) : '')).filter(Boolean)
}
const optStr = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

/** Đọc một object kế hoạch (từ Planner hoặc người dùng đã sửa) thành GoalPlanDoc, không kiểm tra quan hệ. */
export function normalizePlan(raw: unknown): GoalPlanDoc | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  if (!Array.isArray(o.tasks)) return undefined
  const tasks: GoalPlanTask[] = o.tasks.map((t) => {
    const x = (t && typeof t === 'object' ? t : {}) as Record<string, unknown>
    return {
      code: typeof x.code === 'string' ? x.code.trim() : typeof x.code === 'number' ? String(x.code) : '',
      title: typeof x.title === 'string' ? x.title.trim() : '',
      prompt: typeof x.prompt === 'string' ? x.prompt.trim() : '',
      dependsOn: strList(x.dependsOn),
      covers: strList(x.covers)?.map((c) => c.toUpperCase()),
      acceptance: strList(x.acceptance),
      writeScope: strList(x.writeScope),
      model: optStr(x.model)?.toLowerCase(),
      priority: optStr(x.priority),
      tags: strList(x.tags),
    }
  })
  const criteria = strList(o.criteria)?.filter((c) => !/^\(.*\)$/.test(c))
  return { tasks, criteria: criteria?.length ? criteria : undefined, notes: optStr(o.notes) }
}

/**
 * Kiểm tra bản kế hoạch: mã task, tiêu đề, prompt, phụ thuộc trỏ tới mã có trong bản, mã tiêu chí tồn tại,
 * số task. Vòng tròn phụ thuộc do import kiểm tra (I4). Trả về danh sách lỗi (rỗng = hợp lệ).
 */
export function checkPlan(plan: GoalPlanDoc, criteria: string[], maxTasks: number): string[] {
  const errors: string[] = []
  const crit = criteria.length ? criteria : (plan.criteria ?? [])
  const critIds = new Set(crit.map((_, i) => criterionId(i)))
  if (!plan.tasks.length) errors.push('Bản kế hoạch không có task nào')
  if (plan.tasks.length > maxTasks) errors.push(`Bản kế hoạch có ${plan.tasks.length} task, vượt giới hạn ${maxTasks} task của Mục tiêu`)
  const codes = new Map<string, number>()
  for (const t of plan.tasks) codes.set(t.code.toUpperCase(), (codes.get(t.code.toUpperCase()) ?? 0) + 1)
  plan.tasks.forEach((t, i) => {
    const at = t.code ? `Task ${t.code}` : `Task thứ ${i + 1}`
    if (!CODE_RE.test(t.code)) errors.push(`${at}: mã task phải bắt đầu bằng chữ cái, tối đa 12 ký tự (ví dụ T1)`)
    else if ((codes.get(t.code.toUpperCase()) ?? 0) > 1) errors.push(`${at}: mã task bị trùng`)
    if (!t.title) errors.push(`${at}: thiếu tiêu đề`)
    if (t.prompt.length < 10) errors.push(`${at}: prompt quá ngắn`)
    for (const d of t.dependsOn ?? []) {
      if (d.toUpperCase() === t.code.toUpperCase()) errors.push(`${at}: không thể chờ chính nó`)
      else if (!codes.has(d.toUpperCase())) errors.push(`${at}: chờ mã "${d}" không có trong bản kế hoạch`)
    }
    for (const c of t.covers ?? []) if (critIds.size && !critIds.has(c)) errors.push(`${at}: tiêu chí "${c}" không tồn tại`)
  })
  return errors
}

/** Đọc kết quả thô của Planner. */
export function parsePlannerOutput(text: string, criteria: string[], maxTasks: number): { plan?: GoalPlanDoc; errors: string[] } {
  const json = extractJson(text ?? '')
  if (!json) return { errors: ['Không tìm thấy khối JSON của bản kế hoạch trong kết quả của Planner'] }
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch (e) {
    return { errors: [`Khối JSON không hợp lệ: ${(e as Error).message}`] }
  }
  const plan = normalizePlan(raw)
  if (!plan) return { errors: ['Khối JSON thiếu trường "tasks" dạng danh sách'] }
  return { plan, errors: checkPlan(plan, criteria, maxTasks) }
}

/** Tiêu chí chưa có task nào phủ (FR-123 cảnh báo). */
export function uncoveredCriteria(plan: GoalPlanDoc, criteria: string[]): string[] {
  const crit = criteria.length ? criteria : (plan.criteria ?? [])
  const covered = new Set(plan.tasks.flatMap((t) => t.covers ?? []))
  return crit.map((_, i) => criterionId(i)).filter((id) => !covered.has(id))
}

/** Prompt của task worker: yêu cầu + tiêu chí chấp nhận + tiêu chí Mục tiêu mà task phủ (FR-124). */
export function workerPrompt(t: GoalPlanTask, goal: Pick<Goal, 'id' | 'title'>, criteria: string[]): string {
  const parts = [t.prompt.trim()]
  if (t.acceptance?.length) parts.push('', '## Tiêu chí chấp nhận', ...t.acceptance.map((a) => `- ${a}`))
  const covers = (t.covers ?? []).map((c) => ({ c, text: criteria[Number(c.slice(1)) - 1] })).filter((x) => x.text)
  parts.push('', `## Thuộc Mục tiêu G${goal.id}: ${goal.title}`)
  if (covers.length) parts.push('Task này góp phần đạt các tiêu chí:', ...covers.map((x) => `- ${x.c}: ${x.text}`))
  return parts.join('\n')
}

/** Dòng import cho từng task trong bản kế hoạch (dòng 2, 3…), phụ thuộc theo mã (cột Mã). */
export function planToRows(plan: GoalPlanDoc, goal: Pick<Goal, 'id' | 'title'>, criteria: string[]): ImportRow[] {
  return plan.tasks.map((t, i) => ({
    line: i + 2,
    key: t.code,
    title: t.title,
    prompt: workerPrompt(t, goal, criteria),
    dependsOn: t.dependsOn ?? [],
    priority: t.priority,
    tags: t.tags ?? [],
    model: t.model,
    writeScope: t.writeScope?.join(', '),
  }))
}

/** Tiêu chí dùng cho Mục tiêu: của người dùng, không có thì của bản kế hoạch. */
export const goalCriteria = (goal: Pick<Goal, 'criteria'>, plan?: GoalPlanDoc) => (goal.criteria.length ? goal.criteria : (plan?.criteria ?? []))

/** Tiến độ Mục tiêu theo task worker. */
export function goalProgress(goalId: number, tasks: Pick<Task, 'goalId' | 'goalRole' | 'status'>[]) {
  const ws = tasks.filter((t) => t.goalId === goalId && t.goalRole === 'worker')
  const count = (s: Task['status']) => ws.filter((t) => t.status === s).length
  return { total: ws.length, done: count('done'), running: count('running') + count('needs_input'), review: count('review'), failed: count('failed'), queued: count('queued') + count('backlog') }
}

/**
 * Trạng thái Mục tiêu suy ra khi task worker đổi trạng thái: mọi task xong thì chờ nghiệm thu.
 * Trạng thái khác giữ nguyên (do thao tác của người dùng hoặc Planner quyết định).
 */
export function nextGoalStatus(goal: Pick<Goal, 'id' | 'status'>, tasks: Pick<Task, 'goalId' | 'goalRole' | 'status'>[]): GoalStatus {
  if (goal.status !== 'running' && goal.status !== 'awaiting_acceptance') return goal.status
  const p = goalProgress(goal.id, tasks)
  if (p.total > 0 && p.done === p.total) return 'awaiting_acceptance'
  return 'running'
}

// ---------------------------------------------------------------- đề xuất task từ agent (FR-126)

/** Số task tối đa trong một lần `propose_tasks`. */
export const PROPOSAL_MAX_TASKS = 5
/** Độ sâu tối đa của chuỗi "task đề xuất ra task" (FR-160 ③). Task trong bản kế hoạch có độ sâu 0. */
export const GOAL_MAX_DEPTH = 2

type DepthTask = Pick<Task, 'id' | 'parentTaskId'>

/** Độ sâu của task: số lần đi ngược theo `parentTaskId`. */
export function taskDepth(taskId: number, all: DepthTask[]): number {
  const byId = new Map(all.map((t) => [t.id, t]))
  let depth = 0
  const seen = new Set<number>()
  for (let t = byId.get(taskId); t?.parentTaskId && !seen.has(t.id); t = byId.get(t.parentTaskId)) {
    seen.add(t.id)
    depth++
  }
  return depth
}

export interface ProposalContext {
  goal: Pick<Goal, 'id' | 'status' | 'maxTasks'>
  /** Task gọi `propose_tasks` */
  source: Pick<Task, 'id' | 'goalId' | 'goalRole'>
  /** Mọi task của Mục tiêu */
  goalTasks: Pick<Task, 'id' | 'goalId' | 'goalRole' | 'planCode' | 'parentTaskId'>[]
  criteria: string[]
  maxDepth?: number
}

/**
 * Kiểm tra một đề xuất trước khi lưu (FR-126, FR-160 ②③): đúng Mục tiêu, không vượt số task và độ sâu,
 * mã không trùng task đã có, phụ thuộc trỏ tới mã trong đề xuất, mã task đã có của Mục tiêu hoặc `#id`.
 * Lỗi I1–I7 còn lại do import dry-run kiểm tra.
 */
export function checkProposal(doc: GoalPlanDoc, ctx: ProposalContext): string[] {
  const { goal, source, goalTasks } = ctx
  const errors: string[] = []
  if (source.goalId !== goal.id || source.goalRole !== 'worker') return [`Task #${source.id} không thuộc Mục tiêu G${goal.id}, không được đề xuất task`]
  if (goal.status !== 'running' && goal.status !== 'awaiting_acceptance') return [`Mục tiêu G${goal.id} không còn chạy, không nhận đề xuất`]
  if (!doc.tasks.length) return ['Đề xuất không có task nào']
  if (doc.tasks.length > PROPOSAL_MAX_TASKS) errors.push(`Mỗi lần đề xuất tối đa ${PROPOSAL_MAX_TASKS} task (đang có ${doc.tasks.length})`)
  const workers = goalTasks.filter((t) => t.goalId === goal.id && t.goalRole === 'worker')
  if (workers.length + doc.tasks.length > goal.maxTasks)
    errors.push(`Mục tiêu đã có ${workers.length} task, thêm ${doc.tasks.length} sẽ vượt giới hạn ${goal.maxTasks} task`)
  const maxDepth = ctx.maxDepth ?? GOAL_MAX_DEPTH
  const depth = taskDepth(source.id, goalTasks as DepthTask[]) + 1
  if (depth > maxDepth) errors.push(`Task đề xuất sẽ ở độ sâu ${depth}, vượt giới hạn ${maxDepth}. Hãy ghi việc còn lại vào kết quả để người dùng quyết định`)

  const existing = new Map(workers.filter((t) => t.planCode).map((t) => [t.planCode!.toUpperCase(), t.id]))
  const workerIds = new Set(workers.map((t) => t.id))
  const codes = new Map<string, number>()
  for (const t of doc.tasks) codes.set(t.code.toUpperCase(), (codes.get(t.code.toUpperCase()) ?? 0) + 1)
  const critIds = new Set(ctx.criteria.map((_, i) => criterionId(i)))
  doc.tasks.forEach((t, i) => {
    const at = t.code ? `Task ${t.code}` : `Task thứ ${i + 1}`
    if (!CODE_RE.test(t.code)) errors.push(`${at}: mã task phải bắt đầu bằng chữ cái, tối đa 12 ký tự (ví dụ T9)`)
    else if ((codes.get(t.code.toUpperCase()) ?? 0) > 1) errors.push(`${at}: mã task bị trùng`)
    else if (existing.has(t.code.toUpperCase())) errors.push(`${at}: mã đã dùng cho task #${existing.get(t.code.toUpperCase())}, hãy chọn mã khác`)
    if (!t.title) errors.push(`${at}: thiếu tiêu đề`)
    if (t.prompt.length < 10) errors.push(`${at}: prompt quá ngắn`)
    for (const d of t.dependsOn ?? []) {
      const id = d.match(/^#(\d{1,9})$/)
      if (d.toUpperCase() === t.code.toUpperCase()) errors.push(`${at}: không thể chờ chính nó`)
      else if (id ? !workerIds.has(Number(id[1])) : !codes.has(d.toUpperCase()) && !existing.has(d.toUpperCase()))
        errors.push(`${at}: chờ "${d}" không phải task của Mục tiêu hoặc của đề xuất này`)
    }
    for (const c of t.covers ?? []) if (critIds.size && !critIds.has(c)) errors.push(`${at}: tiêu chí "${c}" không tồn tại`)
  })
  return errors
}

/** Dòng import cho đề xuất: phụ thuộc vào mã task đã có của Mục tiêu được đổi thành `#id`. */
export function proposalToRows(
  doc: GoalPlanDoc,
  goal: Pick<Goal, 'id' | 'title'>,
  criteria: string[],
  goalTasks: Pick<Task, 'id' | 'goalId' | 'goalRole' | 'planCode'>[],
): ImportRow[] {
  const existing = new Map(
    goalTasks.filter((t) => t.goalId === goal.id && t.goalRole === 'worker' && t.planCode).map((t) => [t.planCode!.toUpperCase(), t.id]),
  )
  const own = new Set(doc.tasks.map((t) => t.code.toUpperCase()))
  return planToRows(doc, goal, criteria).map((r) => ({
    ...r,
    dependsOn: (r.dependsOn ?? []).map((d) => (!own.has(d.toUpperCase()) && existing.has(d.toUpperCase()) ? `#${existing.get(d.toUpperCase())}` : d)),
  }))
}

/**
 * Chỉ dẫn nối vào system prompt của task worker trong Mục tiêu (một dòng, không dấu nháy kép).
 */
export const PROPOSE_INSTRUCTION =
  'Task này thuộc một Mục tiêu của Task Board. Nếu phát hiện việc cần làm thêm nằm ngoài phạm vi task (lỗi cần sửa riêng, phần còn thiếu để đạt tiêu chí), đừng tự làm luôn: gọi tool mcp__taskboard__propose_tasks với reason và danh sách task (code, title, prompt, dependsOn, covers, acceptance). Đề xuất chờ người dùng duyệt. Chỉ đề xuất việc thật sự cần, tối đa ' +
  `${PROPOSAL_MAX_TASKS} task mỗi lần.`

// ---------------------------------------------------------------- cầu chì, tạm dừng (FR-160, FR-162)

/** Số task worker lỗi liên tiếp làm Mục tiêu tạm dừng (FR-160 ⑤). */
export const GOAL_MAX_CONSECUTIVE_FAILS = 3

/** Chi phí của Mục tiêu: cộng chi phí các lần chạy của mọi task thuộc Mục tiêu (gồm Planner). */
export function goalCost(goalId: number, tasks: Pick<Task, 'id' | 'goalId'>[], runs: Pick<Run, 'taskId' | 'costUsd'>[]): number {
  const ids = new Set(tasks.filter((t) => t.goalId === goalId).map((t) => t.id))
  return runs.reduce((sum, r) => (ids.has(r.taskId) ? sum + (r.costUsd ?? 0) : sum), 0)
}

/** Số task worker kết thúc gần nhất liên tiếp ở Failed (task Done cắt chuỗi). Chỉ tính task kết thúc sau `since`. */
export function failStreak(goalId: number, tasks: Pick<Task, 'goalId' | 'goalRole' | 'status' | 'updatedAt'>[], since = 0): number {
  const ended = tasks
    .filter((t) => t.goalId === goalId && t.goalRole === 'worker' && (t.status === 'done' || t.status === 'failed') && t.updatedAt > since)
    .sort((a, b) => b.updatedAt - a.updatedAt)
  let n = 0
  for (const t of ended) {
    if (t.status !== 'failed') break
    n++
  }
  return n
}

const usd = (v: number) => `$${v.toFixed(2)}`

/**
 * Cầu chì đang chạm (FR-160 ① budget, ② số task, ⑤ lỗi liên tiếp). Độ sâu (③) bị chặn ngay khi đề xuất (checkProposal),
 * số vòng (④) làm cùng vòng lập lại kế hoạch (P12-04). Trả về lý do, undefined nếu không chạm.
 */
export function goalFuse(
  goal: Pick<Goal, 'id' | 'budgetUsd' | 'maxTasks' | 'resumedAt'>,
  tasks: Pick<Task, 'id' | 'goalId' | 'goalRole' | 'status' | 'updatedAt'>[],
  runs: Pick<Run, 'taskId' | 'costUsd'>[],
): string | undefined {
  const cost = goalCost(goal.id, tasks, runs)
  if (goal.budgetUsd !== undefined && cost >= goal.budgetUsd) return `Chi phí ${usd(cost)} đã chạm budget ${usd(goal.budgetUsd)} của Mục tiêu`
  const workers = tasks.filter((t) => t.goalId === goal.id && t.goalRole === 'worker').length
  if (workers > goal.maxTasks) return `Mục tiêu có ${workers} task, vượt giới hạn ${goal.maxTasks} task`
  const streak = failStreak(goal.id, tasks, goal.resumedAt)
  if (streak >= GOAL_MAX_CONSECUTIVE_FAILS) return `${streak} task lỗi liên tiếp`
  return undefined
}

/** Lý do giữ task của Mục tiêu trong hàng đợi (không chạy): engine đã dừng hoặc Mục tiêu tạm dừng. */
export function goalHoldReason(task: Pick<Task, 'goalId'>, goal: Pick<Goal, 'id' | 'status'> | undefined, engineStopped: boolean): string | undefined {
  if (!task.goalId || !goal) return undefined
  if (engineStopped) return 'Engine đang dừng: task của Mục tiêu chờ bật lại'
  if (goal.status === 'paused') return `Mục tiêu G${goal.id} đang tạm dừng`
  return undefined
}

/** Trạng thái dùng để hiển thị bước làm việc: đang tạm dừng thì là trạng thái trước khi dừng. */
export const effectiveStatus = (g: Pick<Goal, 'status' | 'pausedFrom'>): GoalStatus => (g.status === 'paused' && g.pausedFrom ? g.pausedFrom : g.status)
