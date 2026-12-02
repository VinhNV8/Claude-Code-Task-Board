// Mục tiêu và Planner (docs/SPEC-ENGINE.md P11, FR-120..127).
//   Tạo Mục tiêu → task Planner ("Chỉ kế hoạch") vào hàng đợi. Planner xong (task sang Review) → đọc khối JSON
//   trong kết quả thành bản kế hoạch; JSON hỏng thì tự góp ý cho Planner một lần (FR-122).
//   Duyệt kế hoạch → tạo task worker qua đúng luồng import (I1–I7, một transaction), gắn goal_id và mã kế hoạch.
import { bus, broadcast, type ServerMessage } from './bus.ts'
import { goalPlans, goalProposals, goals, projects, runs, settings, tasks, telegramToken } from './db.ts'
import { engineStoppedAt, isEngineStopped, setEngineStopped } from './engine.ts'
import { sendTelegram, type TelegramConfig } from './telegram.ts'
import { HttpError } from './httpError.ts'
import { importTasks } from './taskImport.ts'
import { approveTask, mergeReadiness, rejectTask, requestChanges, reviewHooks, withLock } from './review.ts'
import { branchAhead, branchChangedFiles, ensureGoalBranch, goalBranchName, mainRepoStatus, mergeBranch, removeGoalWorktree } from './git.ts'
import { hasSlot, pump, startRun, stopTask, updateTask } from './runner.ts'
import { normalizeModel } from './model.ts'
import {
  GOAL_ACTIVE,
  GOAL_CRITERIA_MAX,
  GOAL_IDEA_MAX,
  GOAL_MAX_TASKS,
  GOAL_TITLE_MAX,
  checkPlan,
  effectiveStatus,
  checkProposal,
  goalCriteria,
  goalFuse,
  nextGoalStatus,
  normalizePlan,
  parsePlannerOutput,
  planToRows,
  plannerPrompt,
  proposalToRows,
  uncoveredCriteria,
} from '../../web/src/lib/goal.ts'
import type { Goal, GoalBranchInfo, GoalPausedBy, GoalPlan, GoalPlanDoc, GoalProposal, GoalStatus, Task } from './types.ts'

const DEFAULT_PLANNER_MODEL = 'opus' // SPEC-ENGINE Q7

const sendGoal = (g: Goal | undefined) => g && broadcast({ type: 'goal', goal: g })
const sendPlan = (p: GoalPlan) => broadcast({ type: 'goal_plan', plan: p })
const sendProposal = (p: GoalProposal) => broadcast({ type: 'goal_proposal', proposal: p })

export function getGoal(id: number | string): Goal {
  const g = goals.get(Number(id))
  if (!g) throw new HttpError(404, `Không tìm thấy Mục tiêu G${id}`)
  return g
}

function setStatus(goalId: number, status: Goal['status'], statusReason?: string) {
  const g = goals.get(goalId)
  if (!g) return g
  // Đang tạm dừng: thay đổi do Planner/task chỉ ghi vào trạng thái sẽ quay lại khi Tiếp tục (FR-160)
  if (g.status === 'paused' && status !== 'paused' && status !== 'cancelled') {
    if (g.pausedFrom === status) return g
    const next = goals.patch(goalId, { pausedFrom: status })
    sendGoal(next)
    return next
  }
  if (g.status === status && (g.statusReason ?? '') === (statusReason ?? '')) return g
  const next = goals.patch(goalId, { status, statusReason: statusReason ?? null, ...(status === 'cancelled' ? { pausedBy: null, pausedFrom: null } : {}) })
  sendGoal(next)
  if (g.status !== status) notifyGoal(next!)
  return next
}

// ---------------------------------------------------------------- thông báo Telegram (FR-138)

export const goalDeps = {
  sendTelegram: (cfg: TelegramConfig, text: string) => sendTelegram(cfg, text),
  log: (msg: string) => console.warn(msg),
}

function goalLink(goalId: number) {
  const url = settings.get().telegram.appUrl
  return url ? `${url.replace(/\/+$/, '')}/goals/${goalId}` : ''
}

/** Gửi Telegram (nếu đã bật). Lỗi gửi chỉ ghi log. */
function telegram(text: string) {
  const s = settings.get()
  const token = telegramToken.get()
  if (!s.telegram.enabled || !s.telegram.chatId || !token) return
  goalDeps.sendTelegram({ token, chatId: s.telegram.chatId }, text).catch((e) => goalDeps.log(`Gửi Telegram về Mục tiêu thất bại: ${(e as Error).message}`))
}

const GOAL_NOTICE: Partial<Record<GoalStatus, string>> = {
  awaiting_plan_approval: '📋 Kế hoạch chờ duyệt',
  needs_human: '⚠️ Cần bạn xử lý',
  awaiting_acceptance: '✅ Mọi task đã xong, chờ nghiệm thu',
  paused: '⏸️ Tạm dừng',
}

function notifyGoal(g: Goal) {
  const head = GOAL_NOTICE[g.status]
  // Người dùng tự tạm dừng thì không cần báo lại
  if (!head || (g.status === 'paused' && g.pausedBy === 'user')) return
  telegram([`${head}: G${g.id} ${g.title}`, g.statusReason, goalLink(g.id)].filter(Boolean).join('\n'))
}

// ---------------------------------------------------------------- tạo Mục tiêu (FR-120, FR-121)

export interface GoalBody {
  projectId?: unknown
  title?: unknown
  idea?: unknown
  criteria?: unknown
  budgetUsd?: unknown
  maxTasks?: unknown
  plannerModel?: unknown
}

export function validateGoal(b: GoalBody | undefined) {
  const body = b ?? {}
  const project = typeof body.projectId === 'string' ? projects.get(body.projectId) : undefined
  if (!project) throw new HttpError(400, 'Project không hợp lệ')
  const title = typeof body.title === 'string' ? body.title.trim() : ''
  if (!title) throw new HttpError(400, 'Mục tiêu cần tiêu đề')
  if (title.length > GOAL_TITLE_MAX) throw new HttpError(400, `Tiêu đề tối đa ${GOAL_TITLE_MAX} ký tự`)
  const idea = typeof body.idea === 'string' ? body.idea.trim() : ''
  if (idea.length < 10) throw new HttpError(400, 'Hãy mô tả ý tưởng rõ hơn (ít nhất 10 ký tự)')
  if (idea.length > GOAL_IDEA_MAX) throw new HttpError(400, `Ý tưởng tối đa ${GOAL_IDEA_MAX.toLocaleString('vi-VN')} ký tự`)
  const rawCrit = Array.isArray(body.criteria) ? body.criteria : typeof body.criteria === 'string' ? body.criteria.split('\n') : []
  const criteria = rawCrit
    .map((c) => (typeof c === 'string' ? c.replace(/^\s*[-*•\d.)]+\s*/, '').trim() : ''))
    .filter(Boolean)
  if (criteria.length > GOAL_CRITERIA_MAX) throw new HttpError(400, `Tối đa ${GOAL_CRITERIA_MAX} tiêu chí`)
  let budgetUsd: number | undefined
  if (body.budgetUsd !== undefined && body.budgetUsd !== null && body.budgetUsd !== '') {
    budgetUsd = Number(body.budgetUsd)
    if (!Number.isFinite(budgetUsd) || budgetUsd <= 0) throw new HttpError(400, 'Budget phải là số dương')
  }
  const maxTasks = body.maxTasks === undefined || body.maxTasks === null || body.maxTasks === '' ? GOAL_MAX_TASKS : Number(body.maxTasks)
  if (!Number.isInteger(maxTasks) || maxTasks < 1 || maxTasks > 50) throw new HttpError(400, 'Số task tối đa phải từ 1 đến 50')
  let plannerModel: string | undefined
  if (typeof body.plannerModel === 'string' && body.plannerModel.trim()) {
    const m = normalizeModel(body.plannerModel)
    if (m === 'auto') throw new HttpError(400, 'Planner cần một model cụ thể, không dùng Tự động')
    plannerModel = m || undefined
  }
  return { project, title, idea, criteria, budgetUsd, maxTasks, plannerModel }
}

function createPlanner(goal: Goal, feedback?: string): Task {
  const project = projects.get(goal.projectId)!
  const t = tasks.create({
    projectId: goal.projectId,
    title: `[G${goal.id}] Lập kế hoạch: ${goal.title}`.slice(0, GOAL_TITLE_MAX),
    prompt: plannerPrompt(goal, feedback),
    status: 'queued',
    priority: 'high',
    permissionMode: project.permissionMode,
    tags: [],
    model: goal.plannerModel ?? DEFAULT_PLANNER_MODEL,
    planMode: 'only',
  })
  return tasks.patch(t.id, { goalId: goal.id, goalRole: 'planner', goalRound: goal.round })!
}

export function createGoal(body: GoalBody | undefined): { goal: Goal; planner: Task } {
  if (isEngineStopped()) throw new HttpError(409, 'Engine đang dừng: bật lại engine để tạo Mục tiêu mới', 'ENGINE_STOPPED')
  const v = validateGoal(body)
  const goal = goals.create({
    projectId: v.project.id,
    title: v.title,
    idea: v.idea,
    criteria: v.criteria,
    autonomy: 'L1',
    status: 'planning',
    maxTasks: v.maxTasks,
    budgetUsd: v.budgetUsd,
    plannerModel: v.plannerModel,
  })
  const planner = createPlanner(goal)
  sendGoal(goal)
  broadcast({ type: 'task', task: planner })
  pump()
  return { goal, planner }
}

// ---------------------------------------------------------------- Planner xong (FR-122)

const currentPlanner = (goalId: number, round?: number) =>
  tasks
    .byGoal(goalId)
    .filter((t) => t.goalRole === 'planner' && (round === undefined || t.goalRound === round))
    .at(-1)

export const latestDraft = (goalId: number) => goalPlans.byGoal(goalId).filter((p) => p.status === 'draft').at(-1)

/** Feedback tự gửi cho Planner khi bản kế hoạch không đọc được. */
export const fixFeedback = (errors: string[]) =>
  [
    'Bản kế hoạch của bạn chưa dùng được:',
    ...errors.slice(0, 10).map((e) => `- ${e}`),
    'Hãy trả lời lại. Kết thúc câu trả lời bằng đúng một khối ```json theo định dạng đã nêu ở yêu cầu ban đầu.',
  ].join('\n')

export async function handlePlannerDone(task: Task): Promise<GoalPlan | undefined> {
  const goal = task.goalId ? goals.get(task.goalId) : undefined
  if (!goal || goal.status === 'cancelled') return undefined
  const run = runs.byTask(task.id).at(-1)
  if (!run || goalPlans.byRun(run.id)) return undefined
  const parsed = parsePlannerOutput(run.summary ?? '', goal.criteria, goal.maxTasks)
  const earlier = goalPlans.byGoal(goal.id).filter((p) => p.round === goal.round)
  const plan = goalPlans.add({ goalId: goal.id, round: goal.round, plannerTaskId: task.id, runId: run.id, raw: run.summary ?? '', plan: parsed.plan, errors: parsed.errors })
  sendPlan(plan)
  // FR-122: lần đầu hỏng trong vòng này thì tự góp ý để Planner trả lời lại; lần sau để người quyết định.
  const autoFixed = earlier.some((p) => p.errors.length > 0)
  const held = isEngineStopped() || goals.get(goal.id)?.status === 'paused'
  if (parsed.errors.length && !autoFixed && !held) {
    try {
      await requestChanges(task.id, fixFeedback(parsed.errors), { hasSlot, startRun })
      setStatus(goal.id, 'planning')
      return plan
    } catch (err) {
      console.error(`[goal] G${goal.id}: không tự góp ý được cho Planner: ${(err as Error).message}`)
    }
  }
  setStatus(goal.id, 'awaiting_plan_approval')
  return plan
}

// ---------------------------------------------------------------- theo dõi task của Mục tiêu

function onTask(task: Task) {
  if (!task.goalId) return
  const goal = goals.get(task.goalId)
  if (!goal || goal.status === 'cancelled' || goal.status === 'done') return
  if (task.goalRole === 'planner') {
    if (task.status === 'review') {
      // Chạy sau khi runner xử lý xong việc chuyển trạng thái (cùng tick với broadcast)
      setImmediate(() => void handlePlannerDone(tasks.get(task.id) ?? task).catch((e) => console.error(`[goal] G${goal.id}: ${(e as Error).message}`)))
    } else if (task.status === 'failed' && goal.status === 'planning') {
      setStatus(goal.id, 'needs_human', `Planner #${task.id} lỗi: ${task.failReason ?? 'không rõ lý do'}`)
    } else if ((task.status === 'running' || task.status === 'queued') && goal.status !== 'planning' && goal.status !== 'running') {
      setStatus(goal.id, 'planning')
    }
    return
  }
  const goalTasks = tasks.byGoal(goal.id)
  // Cần người vì task (conflict khi merge): task được xử lý (duyệt, bỏ, chạy lại xong) thì Mục tiêu chạy tiếp
  const base = goal.status === 'needs_human' && goalTasks.some((t) => t.goalRole === 'worker') && task.status !== 'review' && task.status !== 'running' ? { ...goal, status: 'running' as const } : goal
  const next = nextGoalStatus(base, goalTasks)
  if (next !== goal.status) setStatus(goal.id, next)
  checkFuse(goal.id)
}

let watching = false
export function watchGoals() {
  if (watching) return
  watching = true
  reviewHooks.goalNeedsHuman = (goalId, reason) => void setStatus(goalId, 'needs_human', reason)
  bus.on('message', (m: ServerMessage) => {
    if (m.type === 'task') onTask(m.task)
    // Chi phí của run được ghi khi run kết thúc
    else if (m.type === 'run' && m.run.endedAt !== undefined) {
      const gid = tasks.get(m.run.taskId)?.goalId
      if (gid) checkFuse(gid)
    }
  })
}

// ---------------------------------------------------------------- duyệt kế hoạch (FR-123, FR-124)

export interface PlanBody {
  plan?: unknown
  run?: unknown
  confirmAuto?: unknown
}

function planFor(goal: Goal, body: PlanBody | undefined): { draft: GoalPlan; doc: GoalPlanDoc } {
  const draft = latestDraft(goal.id)
  if (!draft) throw new HttpError(409, `Mục tiêu G${goal.id} chưa có bản kế hoạch chờ duyệt`)
  const doc = body?.plan !== undefined ? normalizePlan(body.plan) : draft.plan
  if (!doc) throw new HttpError(400, 'Bản kế hoạch không đọc được. Hãy Góp ý để Planner lập lại')
  return { draft, doc }
}

/** Kiểm tra bản kế hoạch (có thể đã sửa) như khi tạo thật, không ghi gì. */
export function checkGoalPlan(goalId: number, body: PlanBody | undefined) {
  const goal = getGoal(goalId)
  const { doc } = planFor(goal, body)
  const criteria = goalCriteria(goal, doc)
  const errors = checkPlan(doc, criteria, goal.maxTasks)
  const rows = errors.length ? [] : importTasks({ projectId: goal.projectId, rows: planToRows(doc, goal, criteria), onDuplicate: 'create', dryRun: true }).rows
  return { plan: doc, criteria, errors, rows, uncovered: uncoveredCriteria(doc, criteria) }
}

export async function approveGoalPlan(goalId: number, body: PlanBody | undefined) {
  const goal = getGoal(goalId)
  if (effectiveStatus(goal) !== 'awaiting_plan_approval') throw new HttpError(409, `Mục tiêu G${goal.id} không ở bước duyệt kế hoạch`)
  const { draft, doc } = planFor(goal, body)
  const criteria = goalCriteria(goal, doc)
  const errors = checkPlan(doc, criteria, goal.maxTasks)
  if (errors.length) throw new HttpError(400, `Bản kế hoạch còn ${errors.length} lỗi: ${errors[0]}`, 'PLAN_INVALID')
  await prepareGoalBranch(goal)
  const byLine = new Map(doc.tasks.map((t, i) => [i + 2, t]))
  const result = importTasks(
    {
      projectId: goal.projectId,
      rows: planToRows(doc, goal, criteria),
      onDuplicate: 'create',
      run: body?.run !== false,
      confirmAuto: body?.confirmAuto === true,
      dryRun: false,
    },
    (line, taskId) => {
      const t = byLine.get(line)!
      tasks.patch(taskId, { goalId: goal.id, goalRole: 'worker', goalRound: goal.round, planCode: t.code, covers: t.covers ?? [] })
    },
  )
  const created = result.tasks.map((t) => tasks.get(t.id)!)
  const approved = goalPlans.approve(draft.id, doc)
  // Tiêu chí do Planner đề xuất trở thành tiêu chí của Mục tiêu
  const patched = !goal.criteria.length && criteria.length ? goals.patch(goal.id, { criteria }) : goal
  // Planner "Chỉ kế hoạch": chấp nhận kết quả → Done
  const planner = tasks.get(draft.plannerTaskId)
  if (planner?.status === 'review') {
    try {
      await approveTask(planner.id)
    } catch (err) {
      console.error(`[goal] G${goal.id}: không chuyển Planner #${planner.id} sang Done: ${(err as Error).message}`)
      updateTask(planner.id, { status: 'done' })
    }
    broadcast({ type: 'task', task: tasks.get(planner.id)! })
  }
  for (const t of created) broadcast({ type: 'task', task: t })
  sendPlan(approved)
  const next = setStatus(patched!.id, 'running') ?? goals.get(goal.id)!
  pump()
  return { goal: next, plan: approved, tasks: created }
}

/** Góp ý: Planner lập lại kế hoạch trong đúng phiên cũ (requestChanges, vẫn ở mode plan). */
export async function feedbackGoalPlan(goalId: number, feedback: unknown) {
  const goal = getGoal(goalId)
  if (effectiveStatus(goal) !== 'awaiting_plan_approval') throw new HttpError(409, `Mục tiêu G${goal.id} không ở bước duyệt kế hoạch`)
  if (isEngineStopped()) throw new HttpError(409, 'Engine đang dừng: bật lại engine để Planner lập lại kế hoạch', 'ENGINE_STOPPED')
  const planner = currentPlanner(goal.id, goal.round)
  if (!planner || planner.status !== 'review') throw new HttpError(409, 'Planner không ở trạng thái chờ duyệt')
  const r = await requestChanges(planner.id, feedback, { hasSlot, startRun })
  const next = setStatus(goal.id, 'planning')
  return { goal: next, planner: r.task }
}

// ---------------------------------------------------------------- huỷ, nghiệm thu (FR-127, FR-137 bản đơn giản)

export async function cancelGoal(goalId: number) {
  const goal = getGoal(goalId)
  if (!GOAL_ACTIVE.includes(goal.status)) throw new HttpError(409, `Mục tiêu G${goal.id} đã kết thúc`)
  // Đặt trạng thái trước để bộ theo dõi bỏ qua các thay đổi của task dưới đây
  setStatus(goal.id, 'cancelled')
  for (const t of tasks.byGoal(goal.id)) {
    if (t.status === 'running' || t.status === 'needs_input') await stopTask(t.id)
    else if (t.status === 'queued') updateTask(t.id, { status: 'backlog' })
    else if (t.status === 'review' && t.goalRole === 'planner') await rejectTask(t.id, 'Mục tiêu đã huỷ').catch(() => undefined)
  }
  for (const p of goalPlans.byGoal(goal.id)) if (p.status === 'draft') sendPlan(p)
  for (const p of goalProposals.byGoal(goal.id))
    if (p.status === 'pending') sendProposal(goalProposals.decide(p.id, { status: 'rejected', rejectReason: 'Mục tiêu đã huỷ' }))
  // FR-127: giữ nhánh goal/<id> để người dùng xem lại, chỉ bỏ worktree
  const project = projects.get(goal.projectId)
  if (goal.branch && project) await removeGoalWorktree(project, goal.id).catch((e) => console.error(`[goal] G${goal.id}: ${(e as Error).message}`))
  return goals.get(goal.id)!
}

export interface AcceptBody {
  /** true: merge `goal/<id>` vào nhánh chính rồi xoá nhánh. false: giữ nhánh để tự merge/PR. Mặc định true. */
  merge?: unknown
}

/** FR-137 (bản đầu): nghiệm thu, kèm merge nhánh Mục tiêu vào nhánh chính hoặc giữ nhánh lại. */
export async function acceptGoal(goalId: number, body?: AcceptBody): Promise<Goal> {
  const goal = getGoal(goalId)
  if (goal.status !== 'awaiting_acceptance') throw new HttpError(409, `Mục tiêu G${goal.id} chưa xong hết task, chưa nghiệm thu được`)
  const project = projects.get(goal.projectId)
  if (goal.branch && project) {
    const merge = body?.merge !== false
    await withLock(project.id, async () => {
      const ahead = await branchAhead(project.repoPath, goal.branch!, project.mainBranch)
      if (merge && ahead > 0) {
        const [st, files] = await Promise.all([mainRepoStatus(project), branchChangedFiles(project.repoPath, goal.branch!, project.mainBranch)])
        const r = mergeReadiness(st, project.mainBranch, files)
        if (!r.ready) throw new HttpError(409, r.warning ?? 'Repo chính chưa sẵn sàng để merge', 'MERGE_NOT_READY')
        const m = await mergeBranch(project.repoPath, goal.branch!, `Merge Mục tiêu G${goal.id}: ${goal.title}`)
        if (!m.ok)
          throw new HttpError(
            409,
            m.conflicts.length
              ? `Merge "${goal.branch}" vào "${project.mainBranch}" bị conflict ở ${m.conflicts.length} file: ${m.conflicts.slice(0, 5).join(', ')}. Đã huỷ merge, repo chính giữ nguyên.`
              : `Merge "${goal.branch}" thất bại: ${m.error}`,
            'MERGE_CONFLICT',
          )
      }
      // Đã merge (hoặc nhánh không có gì mới): xoá nhánh. Không merge: giữ nhánh để tự merge/PR.
      await removeGoalWorktree(project, goal.id, { deleteBranch: merge || ahead <= 0 })
    })
    if (merge || (await branchAhead(project.repoPath, goal.branch, project.mainBranch)) < 0) goals.patch(goal.id, { branch: null })
  }
  return setStatus(goal.id, 'done')!
}

/** Tạo nhánh `goal/<id>` khi project giao output qua nhánh (worktree). Mode Ghi thẳng thì không có nhánh. */
export async function prepareGoalBranch(goal: Goal) {
  const project = projects.get(goal.projectId)
  if (!project || project.deliveryMode === 'direct' || goal.branch) return
  try {
    const wt = await ensureGoalBranch(project, goal.id)
    sendGoal(goals.patch(goal.id, { branch: wt.branch }))
  } catch (e) {
    throw new HttpError(500, `Không tạo được nhánh ${goalBranchName(goal.id)}: ${(e as Error).message}`)
  }
}

/** Nhánh Mục tiêu so với nhánh chính: số commit, file thay đổi, repo chính có merge được không. */
export async function goalBranchInfo(goalId: number): Promise<GoalBranchInfo | null> {
  const goal = getGoal(goalId)
  const project = projects.get(goal.projectId)
  if (!goal.branch || !project) return null
  const base: GoalBranchInfo = { branch: goal.branch, mainBranch: project.mainBranch, exists: false, ahead: 0, files: [], ready: false }
  try {
    const ahead = await branchAhead(project.repoPath, goal.branch, project.mainBranch)
    if (ahead < 0) return { ...base, warning: `Nhánh "${goal.branch}" không còn trong repo` }
    const files = ahead > 0 ? await branchChangedFiles(project.repoPath, goal.branch, project.mainBranch) : []
    const r = mergeReadiness(await mainRepoStatus(project), project.mainBranch, files)
    return { ...base, exists: true, ahead, files, ready: r.ready, warning: r.warning }
  } catch (e) {
    return { ...base, warning: `Không đọc được repo (${project.repoPath}): ${(e as Error).message}` }
  }
}

// ---------------------------------------------------------------- đề xuất task từ agent (FR-126)

export interface ProposeBody {
  taskId?: unknown
  reason?: unknown
  tasks?: unknown
}

export type ProposeResult =
  | { status: 'pending'; proposalId: number; message: string }
  | { status: 'rejected'; proposalId?: number; errors: string[]; message: string }

const PROPOSE_REASON_MAX = 2_000

/** Kiểm tra đề xuất như khi tạo thật (luật riêng + import dry-run I1–I7). Trả về lỗi, rỗng là hợp lệ. */
function validateProposal(goal: Goal, source: Task, doc: GoalPlanDoc): string[] {
  const goalTasks = tasks.byGoal(goal.id)
  const criteria = goal.criteria
  const errors = checkProposal(doc, { goal, source, goalTasks, criteria })
  if (errors.length) return errors
  const dry = importTasks({ projectId: goal.projectId, rows: proposalToRows(doc, goal, criteria, goalTasks), onDuplicate: 'create', dryRun: true })
  return dry.rows.flatMap((r) => (r.errors ?? []).map((e) => `${doc.tasks[r.line - 2]?.code ?? `Dòng ${r.line}`}: ${e}`))
}

/**
 * MCP `propose_tasks` gọi về (qua /api/internal/propose-tasks). Không bao giờ tạo task ở L1:
 * đề xuất hợp lệ chờ người duyệt, đề xuất sai bị từ chối ngay và agent nhận lý do.
 */
export function proposeTasks(body: ProposeBody | undefined): ProposeResult {
  const b = body ?? {}
  const source = tasks.get(Number(b.taskId))
  if (!source) throw new HttpError(404, 'Không tìm thấy task gọi propose_tasks')
  const goal = source.goalId ? goals.get(source.goalId) : undefined
  if (!goal) return { status: 'rejected', errors: [`Task #${source.id} không thuộc Mục tiêu nào`], message: 'Đề xuất bị từ chối: task không thuộc Mục tiêu nào.' }
  const reason = typeof b.reason === 'string' ? b.reason.trim().slice(0, PROPOSE_REASON_MAX) : ''
  const doc = normalizePlan({ tasks: b.tasks }) ?? { tasks: [] }
  const errors = reason ? validateProposal(goal, source, doc) : ['Thiếu reason: hãy nêu vì sao cần các task này']
  // Lưu cả đề xuất bị từ chối để người dùng xem agent đã muốn gì
  const saved = goalProposals.add({ goalId: goal.id, taskId: source.id, reason, tasks: doc.tasks, rejectReason: errors.length ? errors.join('\n') : undefined })
  sendProposal(saved)
  if (!errors.length) telegram([`💡 G${goal.id}: agent đề xuất ${doc.tasks.length} task`, reason, goalLink(goal.id)].filter(Boolean).join('\n'))
  if (errors.length)
    return {
      status: 'rejected',
      proposalId: saved.id,
      errors,
      message: `Đề xuất bị từ chối, chưa tạo task nào:\n${errors.map((e) => `- ${e}`).join('\n')}`,
    }
  return {
    status: 'pending',
    proposalId: saved.id,
    message: `Đã nhận đề xuất P${saved.id} (${doc.tasks.length} task), đang chờ người dùng duyệt. Hãy tiếp tục phần việc của task hiện tại, không tự làm các task đã đề xuất.`,
  }
}

function getProposal(id: number | string): GoalProposal {
  const p = goalProposals.get(Number(id))
  if (!p) throw new HttpError(404, `Không tìm thấy đề xuất P${id}`)
  return p
}

export interface ProposalDecisionBody {
  run?: unknown
  confirmAuto?: unknown
  reason?: unknown
}

/** Duyệt đề xuất: kiểm tra lại theo trạng thái hiện tại rồi tạo task trong một transaction (như import). */
export function approveProposal(id: number, body: ProposalDecisionBody | undefined) {
  const p = getProposal(id)
  if (p.status !== 'pending') throw new HttpError(409, `Đề xuất P${p.id} đã được xử lý`)
  const goal = getGoal(p.goalId)
  const source = tasks.get(p.taskId)
  if (!source) throw new HttpError(409, `Task #${p.taskId} đã bị xoá`)
  const doc: GoalPlanDoc = { tasks: p.tasks }
  const errors = validateProposal(goal, source, doc)
  if (errors.length) throw new HttpError(400, `Đề xuất không còn hợp lệ: ${errors[0]}`, 'PROPOSAL_INVALID')
  const goalTasks = tasks.byGoal(goal.id)
  const byLine = new Map(doc.tasks.map((t, i) => [i + 2, t]))
  const result = importTasks(
    {
      projectId: goal.projectId,
      rows: proposalToRows(doc, goal, goal.criteria, goalTasks),
      onDuplicate: 'create',
      run: body?.run !== false,
      confirmAuto: body?.confirmAuto === true,
      dryRun: false,
    },
    (line, taskId) => {
      const t = byLine.get(line)!
      tasks.patch(taskId, { goalId: goal.id, goalRole: 'worker', goalRound: goal.round, planCode: t.code, covers: t.covers ?? [], parentTaskId: source.id })
    },
  )
  const created = result.tasks.map((t) => tasks.get(t.id)!)
  const decided = goalProposals.decide(p.id, { status: 'approved', createdTaskIds: created.map((t) => t.id) })
  for (const t of created) broadcast({ type: 'task', task: t })
  sendProposal(decided)
  // Có task mới chưa xong: Mục tiêu đang chờ nghiệm thu quay lại chạy
  const next = nextGoalStatus(goal, tasks.byGoal(goal.id))
  if (next !== goal.status) setStatus(goal.id, next)
  pump()
  return { proposal: decided, tasks: created, goal: goals.get(goal.id)! }
}

export function rejectProposal(id: number, body: ProposalDecisionBody | undefined) {
  const p = getProposal(id)
  if (p.status !== 'pending') throw new HttpError(409, `Đề xuất P${p.id} đã được xử lý`)
  const reason = typeof body?.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, PROPOSE_REASON_MAX) : 'Người dùng từ chối'
  const decided = goalProposals.decide(p.id, { status: 'rejected', rejectReason: reason })
  sendProposal(decided)
  return { proposal: decided }
}

// ---------------------------------------------------------------- tạm dừng, cầu chì, Dừng engine (FR-160, FR-162)

/** Trạng thái có thể tạm dừng: Mục tiêu đang tốn tiền hoặc sắp tốn tiền. */
const PAUSABLE: GoalStatus[] = ['planning', 'awaiting_plan_approval', 'running', 'awaiting_acceptance', 'needs_human']
/** Trạng thái cầu chì được kiểm tra. */
const FUSED: GoalStatus[] = ['planning', 'running']

/** Gửi lại task Queued của Mục tiêu để web thấy `blockedReason` mới. */
function refreshHeld(goalId: number) {
  for (const t of tasks.byGoal(goalId)) if (t.status === 'queued') broadcast({ type: 'task', task: t })
}

const PAUSE_REASON: Record<GoalPausedBy, string> = {
  user: 'Bạn đã tạm dừng Mục tiêu',
  fuse: 'Chạm cầu chì',
  engine: 'Engine đã dừng',
}

/** Tạm dừng: task trong hàng đợi chờ lại, task đang chạy được chạy hết. */
export function pauseGoal(goalId: number, by: GoalPausedBy, reason?: string): Goal {
  const g = getGoal(goalId)
  if (g.status === 'paused') return g
  if (!PAUSABLE.includes(g.status)) throw new HttpError(409, `Mục tiêu G${g.id} không ở trạng thái tạm dừng được`)
  const next = goals.patch(g.id, { status: 'paused', statusReason: reason ?? PAUSE_REASON[by], pausedBy: by, pausedFrom: g.status })!
  sendGoal(next)
  notifyGoal(next)
  refreshHeld(g.id)
  return next
}

/** Kiểm tra cầu chì (FR-160). Chạm thì tạm dừng Mục tiêu. */
export function checkFuse(goalId: number): Goal | undefined {
  const g = goals.get(goalId)
  if (!g || !FUSED.includes(g.status)) return undefined
  const reason = goalFuse(g, tasks.byGoal(g.id), tasks.byGoal(g.id).flatMap((t) => runs.byTask(t.id)))
  return reason ? pauseGoal(g.id, 'fuse', `Cầu chì: ${reason}`) : undefined
}

export interface ResumeBody {
  budgetUsd?: unknown
}

/** Tiếp tục: quay lại trạng thái trước khi dừng. Cầu chì budget còn chạm thì phải tăng budget. */
export function resumeGoal(goalId: number, body?: ResumeBody): Goal {
  const g = getGoal(goalId)
  if (g.status !== 'paused') throw new HttpError(409, `Mục tiêu G${g.id} không tạm dừng`)
  if (isEngineStopped()) throw new HttpError(409, 'Engine đang dừng: bật lại engine trước', 'ENGINE_STOPPED')
  let budgetUsd = g.budgetUsd
  if (body?.budgetUsd !== undefined && body.budgetUsd !== null && body.budgetUsd !== '') {
    budgetUsd = Number(body.budgetUsd)
    if (!Number.isFinite(budgetUsd) || budgetUsd <= 0) throw new HttpError(400, 'Budget phải là số dương')
  }
  const now = Date.now()
  const goalTasks = tasks.byGoal(g.id)
  // Chuỗi lỗi liên tiếp tính lại từ lúc Tiếp tục; budget và số task vẫn phải dưới giới hạn
  const fuse = goalFuse({ ...g, budgetUsd, resumedAt: now }, goalTasks, goalTasks.flatMap((t) => runs.byTask(t.id)))
  if (fuse) throw new HttpError(409, `${fuse}. Hãy tăng budget hoặc giới hạn trước khi tiếp tục`, 'FUSE')
  const back = g.pausedFrom && g.pausedFrom !== 'paused' ? g.pausedFrom : 'running'
  const status = back === 'running' || back === 'awaiting_acceptance' ? nextGoalStatus({ id: g.id, status: back }, goalTasks) : back
  const next = goals.patch(g.id, { status, statusReason: null, pausedBy: null, pausedFrom: null, resumedAt: now, budgetUsd: budgetUsd ?? null })!
  sendGoal(next)
  refreshHeld(g.id)
  pump()
  return next
}

/** FR-162: Dừng engine. Mục tiêu đang chạy sang tạm dừng; task thường ngoài Mục tiêu không bị ảnh hưởng. */
export function stopEngine() {
  if (!isEngineStopped()) {
    setEngineStopped(true)
    for (const g of goals.all()) if (g.status === 'planning' || g.status === 'awaiting_plan_approval' || g.status === 'running') pauseGoal(g.id, 'engine')
    broadcast({ type: 'engine', stoppedAt: engineState().stoppedAt })
    telegram('⏹️ Đã dừng engine: Mục tiêu đang chạy được tạm dừng, task đang chạy được chạy hết.')
  }
  return engineState()
}

/** Bật lại engine: Mục tiêu bị dừng vì engine tự tiếp tục (trừ khi chạm cầu chì). */
export function startEngine() {
  if (isEngineStopped()) {
    setEngineStopped(false)
    broadcast({ type: 'engine', stoppedAt: undefined })
    for (const g of goals.all()) {
      if (g.status !== 'paused' || g.pausedBy !== 'engine') continue
      try {
        resumeGoal(g.id)
      } catch (e) {
        const reason = (e as Error).message
        sendGoal(goals.patch(g.id, { pausedBy: 'fuse', statusReason: `Cầu chì: ${reason}` }))
      }
    }
    pump()
  }
  return engineState()
}

export function engineState(): { stoppedAt?: number } {
  const at = engineStoppedAt()
  return at ? { stoppedAt: at } : {}
}
