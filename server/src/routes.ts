import type { FastifyInstance } from 'fastify'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { bus, broadcast, decorateTask, type ServerMessage } from './bus.ts'
import { approveTask, checkMerge, mergeTask, rejectTask, requestChanges } from './review.ts'
import { readTaskFile, readTaskImage, saveTaskFile } from './reviewFiles.ts'
import { PREVIEW_PORT, PREVIEW_TTL_MS, signPreviewToken } from './preview.ts'
import { retryTask } from './retry.ts'
import { resumeTask } from './resume.ts'
import { checkKeyToken } from './apiKeyBroker.ts'
import { claudeApiKey, events, goalPlans, goalProposals, goals, inTransaction, projects, reviews, runs, scheduleRuns, schedules, settings, taskDeps, tasks, telegramToken, templates, testRuns } from './db.ts'
import { ClaudeAuthError, mergeAuth } from './claudeAuth.ts'
import { ScheduleError, checkCron, validateSchedule, type ScheduleInput } from './schedules.ts'
import { nextRuns } from './cron.ts'
import { TelegramError, mergeTelegram, sendTelegram, validateAppUrl, validateChatId, validateToken } from './telegram.ts'
import { TemplateError, validateTemplate, type TemplateInput } from './templates.ts'
import { StatsError, computeStats, parseStatsQuery, type StatsOptions, type StatsQuery } from './stats.ts'
import { hasSlot, isRunning, notifyFromClaude, pump, runNow, startRun, stopTask, updateTask } from './runner.ts'
import { TestCommandError, parseCommand } from './testCommand.ts'
import { isTesting, startTests, stopTests, testState } from './testRunner.ts'
import { findClaudeBin } from './claude.ts'
import { HttpError } from './httpError.ts'
import { modelSuggestFor, normalizeModel } from './model.ts'
import { adjustByHistory } from './modelHistoryService.ts'
import { removeWorktree, taskDiff } from './git.ts'
import { canDeleteTask } from '../../web/src/lib/taskDelete.ts'
import { INTERNAL_TOKEN } from './config.ts'
import { answerQuestion, decidePermission, decidePermissionsBatch, initPermissions, listPermissions, requestPermission, type Decision } from './permissions.ts'
import { BudgetError, parseBudgetAction, parseUsd } from './budget.ts'
import { PERMISSION_PRESETS } from './permissionPresets.ts'
import { dismissRule, ruleSuggestionsFor, watchRuleSuggestions } from './ruleSuggestions.ts'
import { getBudgets, isProjectBlocked, refreshBudgets } from './budgetService.ts'
import { getClaudeLimit } from './claudeLimit.ts'
import { DepsError, pendingDeps, suggestDeps, validateDeps } from './taskDeps.ts'
import { MODES, splitLegacyPlan, validateTask, type TaskBody } from './taskValidate.ts'
import { approvePlan } from './review.ts'
import { isHandedOff, LOCKED_MESSAGE } from './handoff.ts'
import { handoffRoutes } from './handoffRoutes.ts'
import { planPermissionSync } from './permissionSync.ts'
import { agentProblem, listAgents } from './agents/index.ts'
import { parseAgent, parseChain, resolveAgent } from '../../web/src/lib/agent.ts'
import { importTasks } from './taskImport.ts'
import {
  acceptGoal,
  approveGoalPlan,
  approveProposal,
  cancelGoal,
  checkGoalPlan,
  createGoal,
  engineState,
  feedbackGoalPlan,
  getGoal,
  goalBranchInfo,
  pauseGoal,
  proposeTasks,
  rejectProposal,
  resumeGoal,
  startEngine,
  stopEngine,
  watchGoals,
  type AcceptBody,
  type GoalBody,
  type PlanBody,
  type ProposalDecisionBody,
  type ProposeBody,
  type ResumeBody,
} from './goals.ts'
import { duplicateFields } from './taskDuplicate.ts'
import { MAX_FILE_BYTES, addAttachment, attachmentPath, copyAttachments, removeAllAttachments, removeAttachment } from './attachments.ts'
import { createReadStream } from 'node:fs'
import type { ImportRequest } from '../../web/src/lib/taskImport.ts'
import type { AgentId, FailoverMode, FailoverSettings, FileDiff, PermissionMode, Project, PromptTemplate, Schedule, Settings, TelegramSettingsInput, ClaudeAuthInput } from './types.ts'



function gitToplevel(path: string) {
  return new Promise<string | null>((res) =>
    execFile('git', ['-C', path, 'rev-parse', '--show-toplevel'], { windowsHide: true }, (err, out) =>
      res(err ? null : out.trim()),
    ),
  )
}

/** Thư mục nằm trong git repo đã có ít nhất một commit (worktree cần một commit để tạo nhánh task). */
function gitHasCommit(path: string) {
  return new Promise<boolean>((res) =>
    execFile('git', ['-C', path, 'rev-parse', '--verify', '--quiet', 'HEAD'], { windowsHide: true }, (err) => res(!err)),
  )
}

/** FR-63: project mới không chọn cách giao output → git repo có commit thì Nhánh git riêng, ngược lại Ghi thẳng. */
export async function defaultDeliveryMode(repoPath: string): Promise<Project['deliveryMode']> {
  return (await gitToplevel(repoPath)) && (await gitHasCommit(repoPath)) ? 'worktree' : 'direct'
}

/** Diff của task; lỗi git (repo bị xoá, nhánh chính đổi tên...) thì coi như không có diff. */
async function safeDiff(projectId: string, taskId: number): Promise<FileDiff[]> {
  const project = projects.get(projectId)
  if (!project) return []
  try {
    return await taskDiff(project, taskId)
  } catch {
    return []
  }
}

function getTask(id: string) {
  const t = tasks.get(Number(id))
  if (!t) throw new HttpError(404, `Không tìm thấy task #${id}`)
  return t
}

/** Số kết nối WebSocket đang mở (giao diện đang mở), dùng cho tự tắt khi rảnh (idle.ts). */
let wsClients = 0
export const openClients = () => wsClients

export async function routes(app: FastifyInstance) {
  app.setErrorHandler((err: Error & { status?: number; statusCode?: number }, _req, reply) => {
    const status = err instanceof HttpError ? err.status : err.statusCode ?? 500
    if (status >= 500) app.log.error(err)
    reply.code(status).send(err instanceof HttpError && err.code ? { error: err.message, code: err.code } : { error: err.message })
  })

  // ------------------------------------------------------------ trạng thái & sức khoẻ

  app.get('/api/health', async () => {
    const bin = findClaudeBin()
    return {
      ok: true,
      claude: bin ? { found: true, path: bin.path, source: bin.source, version: bin.version } : { found: false },
      authMode: settings.get().auth.mode,
      pid: process.pid,
      version: process.env.TASKBOARD_VERSION,
      time: new Date().toISOString(),
    }
  })

  app.get('/api/state', async () => {
    const inReview = tasks.all().filter((t) => t.status === 'review')
    const diffs: Record<number, FileDiff[]> = {}
    await Promise.all(inReview.map(async (t) => (diffs[t.id] = await safeDiff(t.projectId, t.id))))
    return {
      projects: projects.all(),
      tasks: tasks.all().map(decorateTask),
      runs: runs.all(),
      budgets: getBudgets(),
      settings: settings.get(),
      templates: templates.all(),
      schedules: schedules.all(),
      testRuns: testRuns.all(),
      permissions: listPermissions(),
      reviews: reviews.all(),
      diffs,
      claudeLimit: getClaudeLimit(),
      agents: listAgents(),
      goals: goals.all(),
      goalPlans: goalPlans.all(),
      goalProposals: goalProposals.all(),
      engine: engineState(),
    }
  })

  // ------------------------------------------------------------ Mục tiêu (SPEC-ENGINE P11)

  watchGoals()
  app.get('/api/goals', async () => ({ goals: goals.all(), plans: goalPlans.all() }))
  app.post<{ Body: GoalBody }>('/api/goals', async (req) => createGoal(req.body))
  app.get<{ Params: { id: string } }>('/api/goals/:id', async (req) => {
    const goal = getGoal(req.params.id)
    return { goal, plans: goalPlans.byGoal(goal.id), proposals: goalProposals.byGoal(goal.id), tasks: tasks.byGoal(goal.id).map(decorateTask) }
  })
  app.post<{ Params: { id: string }; Body: PlanBody }>('/api/goals/:id/plan/check', async (req) => checkGoalPlan(Number(req.params.id), req.body))
  app.post<{ Params: { id: string }; Body: PlanBody }>('/api/goals/:id/plan/approve', async (req) => approveGoalPlan(Number(req.params.id), req.body))
  app.post<{ Params: { id: string }; Body: { feedback?: unknown } }>('/api/goals/:id/plan/feedback', async (req) =>
    feedbackGoalPlan(Number(req.params.id), req.body?.feedback),
  )
  app.post<{ Params: { id: string } }>('/api/goals/:id/cancel', async (req) => cancelGoal(Number(req.params.id)))
  app.post<{ Params: { id: string }; Body: AcceptBody }>('/api/goals/:id/accept', async (req) => acceptGoal(Number(req.params.id), req.body))
  app.get<{ Params: { id: string } }>('/api/goals/:id/branch', async (req) => ({ branch: await goalBranchInfo(Number(req.params.id)) }))
  // FR-160, FR-162: tạm dừng / tiếp tục Mục tiêu, Dừng engine
  app.post<{ Params: { id: string } }>('/api/goals/:id/pause', async (req) => pauseGoal(Number(req.params.id), 'user'))
  app.post<{ Params: { id: string }; Body: ResumeBody }>('/api/goals/:id/resume', async (req) => resumeGoal(Number(req.params.id), req.body))
  app.get('/api/engine', async () => engineState())
  app.post('/api/engine/stop', async () => stopEngine())
  app.post('/api/engine/start', async () => startEngine())
  // FR-126: đề xuất task từ agent
  app.post<{ Params: { pid: string }; Body: ProposalDecisionBody }>('/api/goal-proposals/:pid/approve', async (req) => approveProposal(Number(req.params.pid), req.body))
  app.post<{ Params: { pid: string }; Body: ProposalDecisionBody }>('/api/goal-proposals/:pid/reject', async (req) => rejectProposal(Number(req.params.pid), req.body))

  // SPEC-MULTI-AGENT FR-92: trạng thái từng agent (đã hỗ trợ, đã cài, phiên bản). ?refresh=1: dò lại CLI.
  app.get<{ Querystring: { refresh?: string } }>('/api/agents', async (req) => listAgents(req.query.refresh === '1'))

  // Gói Claude hết lượt: endpoint nhẹ cho extension VS Code hỏi định kỳ (thanh trạng thái, thông báo)
  app.get('/api/claude-limit', async () => ({ limit: getClaudeLimit() }))

  app.get<{ Params: { id: string } }>('/api/tasks/:id/diff', async (req) => {
    const t = getTask(req.params.id)
    const project = projects.get(t.projectId)
    if (!project) throw new HttpError(404, `Không tìm thấy project của task #${t.id}`)
    try {
      return await taskDiff(project, t.id)
    } catch (e) {
      throw new HttpError(500, `Không lấy được diff của task #${t.id}: ${(e as Error).message}`)
    }
  })

  // G3: kiểm tra trước khi Merge (tuỳ chọn) (không thay đổi gì): repo chính có file trùng/đã stage, sai nhánh...
  app.get<{ Params: { id: string } }>('/api/tasks/:id/merge-check', async (req) => checkMerge(getTask(req.params.id).id))

  // G3: Preview / Edit file Markdown khi review (đọc từ worktree của task)
  app.get<{ Params: { id: string }; Querystring: { path?: string } }>('/api/tasks/:id/file', async (req) => {
    const t = getTask(req.params.id)
    return readTaskFile(t.id, req.query.path)
  })

  // Xem trước trang HTML: cấp token cho server xem trước (cổng riêng, xem preview.ts)
  app.post<{ Params: { id: string }; Body: { side?: string } }>('/api/tasks/:id/preview', async (req, reply) => {
    const t = getTask(req.params.id)
    reply.header('cache-control', 'no-store')
    return { token: signPreviewToken(t.id, req.body?.side === 'old' ? 'old' : 'new'), port: PREVIEW_PORT, ttlMs: PREVIEW_TTL_MS }
  })

  // Xem trước file ảnh khi review: bản trên nhánh task (side=new) hoặc nhánh chính (side=old)
  app.get<{ Params: { id: string }; Querystring: { path?: string; side?: string } }>('/api/tasks/:id/image', async (req, reply) => {
    const t = getTask(req.params.id)
    const { mime, data } = await readTaskImage(t.id, req.query.path, req.query.side === 'old' ? 'old' : 'new')
    // SVG có thể chứa script: chỉ hiển thị qua <img> (không chạy script); mở trực tiếp thì CSP sandbox chặn mọi script
    return reply
      .header('content-type', mime)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox")
      .header('cache-control', 'private, no-cache')
      .send(data)
  })

  app.put<{ Params: { id: string }; Body: { path?: string; content?: string } }>('/api/tasks/:id/file', async (req) => {
    const t = getTask(req.params.id)
    const { committed } = await saveTaskFile(t.id, req.body?.path, req.body?.content)
    const project = projects.get(t.projectId)!
    const files = await taskDiff(project, t.id)
    broadcast({ type: 'diff', taskId: t.id, files })
    return { committed, files }
  })

  app.get<{ Params: { id: string } }>('/api/runs/:id/events', async (req) => events.byRun(req.params.id))

  // ------------------------------------------------------------ thống kê (PLAN 4.4)

  app.get<{ Querystring: StatsQuery }>('/api/stats', async (req) => {
    let opts: StatsOptions
    try {
      opts = parseStatsQuery(req.query ?? {}, (id) => !!projects.get(id))
    } catch (e) {
      if (e instanceof StatsError) throw new HttpError(400, e.message)
      throw e
    }
    const now = Date.now()
    // Lấy dư một ngày để chắc chắn đủ dữ liệu khi lệch múi giờ; computeStats tự lọc đúng khoảng.
    const runList = runs.since(now - (opts.days + 1) * 86_400_000)
    // P5-07: bảng tag × model cần mọi run của task (run đầu tiên có thể cũ hơn khoảng thời gian đang xem).
    return computeStats(
      { tasks: tasks.all(), runs: runList, projects: projects.all(), reviews: reviews.all(), historyRuns: runs.all() },
      opts,
      now,
    )
  })

  // ------------------------------------------------------------ projects

  async function validateProject(body: Partial<Project>): Promise<Project> {
    const name = body.name?.trim()
    const repoPath = body.repoPath?.trim()
    if (!name) throw new HttpError(400, 'Nhập tên project')
    if (!repoPath || !isAbsolute(repoPath)) throw new HttpError(400, 'Đường dẫn repo phải là đường dẫn tuyệt đối')
    if (!existsSync(repoPath)) throw new HttpError(400, 'Thư mục không tồn tại')
    // Project mới mặc định direct (output ghi thẳng vào thư mục, không cần git); form cũ không gửi trường thì giữ giá trị đang có.
    const cur = body.id ? projects.get(body.id) : undefined
    // FR-63: project mới không gửi deliveryMode thì tự chọn theo thư mục; project đã có giữ lựa chọn hiện tại.
    const deliveryMode: Project['deliveryMode'] =
      body.deliveryMode === 'direct' || body.deliveryMode === 'worktree'
        ? body.deliveryMode
        : (cur?.deliveryMode ?? (await defaultDeliveryMode(repoPath)))
    if (deliveryMode === 'worktree' && !(await gitToplevel(repoPath)))
      throw new HttpError(400, 'Thư mục này không phải git repo (không tìm thấy .git). Chọn "Ghi thẳng vào thư mục project" hoặc khởi tạo git.')
    const mode = (body.permissionMode ?? 'acceptEdits') as PermissionMode
    if (!MODES.includes(mode)) throw new HttpError(400, `Mức quyền không hợp lệ: ${mode}`)
    // FR-91: agent mặc định của project (rỗng = kế thừa hệ thống) phải chạy được với mức quyền mặc định của project.
    const defaultAgent = parseAgent(body.defaultAgent)
    if (defaultAgent === null) throw new HttpError(400, 'Agent không hợp lệ')
    const agentErr = agentProblem(resolveAgent(undefined, { defaultAgent }, settings.get()), mode)
    if (agentErr) throw new HttpError(400, agentErr)
    // FR-99 (QA6): failover theo hệ thống / chuỗi riêng / tắt. Form cũ không gửi thì giữ giá trị đang có.
    const failoverMode: FailoverMode =
      body.failoverMode === 'custom' || body.failoverMode === 'off' || body.failoverMode === 'inherit' ? body.failoverMode : (cur?.failoverMode ?? 'inherit')
    let failoverChain = cur?.failoverChain
    if (body.failoverChain !== undefined) {
      const c = body.failoverChain === null ? [] : parseChain(body.failoverChain)
      if (!c) throw new HttpError(400, 'Chuỗi dự phòng không hợp lệ')
      failoverChain = c.length ? c : undefined
    }
    if (failoverMode === 'custom' && (failoverChain?.length ?? 0) < 2) throw new HttpError(400, 'Chuỗi dự phòng của project cần ít nhất 2 agent')
    return {
      id: body.id || `p-${randomUUID().slice(0, 8)}`,
      name,
      repoPath,
      mainBranch: body.mainBranch?.trim() || 'main',
      permissionMode: mode,
      allowedTools: (body.allowedTools ?? []).map((t) => t.trim()).filter(Boolean),
      maxParallel: Math.min(5, Math.max(1, Number(body.maxParallel) || 1)),
      testCommand: validateTestCommand(body.testCommand),
      defaultModel: normalizeModel(body.defaultModel) || undefined,
      defaultAgent,
      failoverMode: failoverMode === 'inherit' ? undefined : failoverMode,
      failoverChain,
      ...validateBudget(body),
      deliveryMode,
    }
  }

  /**
   * P6 (B1): budget tháng và hành động khi vượt. Trường không gửi lên (form cũ) thì giữ giá trị đang có của project;
   * gửi null/'' thì xoá budget (không giới hạn).
   */
  function validateBudget(body: Partial<Project>): Pick<Project, 'monthlyBudgetUsd' | 'budgetAction'> {
    const cur = body.id ? projects.get(body.id) : undefined
    try {
      return {
        monthlyBudgetUsd: 'monthlyBudgetUsd' in body ? parseUsd(body.monthlyBudgetUsd, 'Budget tháng') : cur?.monthlyBudgetUsd,
        budgetAction: 'budgetAction' in body ? parseBudgetAction(body.budgetAction) : (cur?.budgetAction ?? 'warn'),
      }
    } catch (e) {
      if (e instanceof BudgetError) throw new HttpError(400, e.message)
      throw e
    }
  }

  /** FR-34: lệnh test tuỳ chọn; kiểm tra cú pháp ngay khi lưu để báo lỗi sớm. */
  function validateTestCommand(raw: unknown): string | undefined {
    if (raw === undefined || raw === null) return undefined
    if (typeof raw !== 'string') throw new HttpError(400, 'Lệnh test không hợp lệ')
    const cmd = raw.trim()
    if (!cmd) return undefined
    if (cmd.length > 500) throw new HttpError(400, 'Lệnh test quá dài (tối đa 500 ký tự)')
    try {
      parseCommand(cmd)
    } catch (e) {
      if (e instanceof TestCommandError) throw new HttpError(400, e.message)
      throw e
    }
    return cmd
  }

  // FR-48: xem trước các task sẽ đổi theo mức quyền mới của project (form chưa lưu: dùng agent mặc định trong form).
  app.post<{ Body: { id?: unknown; permissionMode?: unknown; defaultAgent?: unknown } }>('/api/projects/permission-sync', async (req) => {
    const cur = typeof req.body?.id === 'string' ? projects.get(req.body.id) : undefined
    if (!cur) throw new HttpError(404, 'Không tìm thấy project')
    const mode = req.body.permissionMode as PermissionMode
    if (!MODES.includes(mode)) throw new HttpError(400, `Mức quyền không hợp lệ: ${String(mode)}`)
    const defaultAgent = 'defaultAgent' in req.body ? parseAgent(req.body.defaultAgent) : cur.defaultAgent
    if (defaultAgent === null) throw new HttpError(400, 'Agent không hợp lệ')
    return planPermissionSync({ id: cur.id, defaultAgent }, mode, tasks.all(), settings.get())
  })

  app.post<{ Body: Partial<Project> & { syncTaskPermissions?: unknown } }>('/api/projects', async (req) => {
    const next = await validateProject(req.body)
    const before = projects.get(next.id)
    // FR-48: tính lại lúc lưu (không dùng danh sách lúc xem trước): task vừa chuyển Running trong lúc hộp thoại mở thì giữ mức cũ.
    const sync = req.body.syncTaskPermissions === true && before && before.permissionMode !== next.permissionMode
    const { p, changed } = inTransaction(() => {
      const p = projects.upsert(next)
      const plan = sync ? planPermissionSync(p, p.permissionMode, tasks.all(), settings.get()) : undefined
      const changed = (plan?.apply ?? []).map((t) => tasks.patch(t.id, { permissionMode: p.permissionMode })!)
      return { p, changed }
    })
    for (const t of changed) broadcast({ type: 'task', task: t })
    broadcast({ type: 'project', project: p })
    refreshBudgets() // đổi budget/hành động: tính lại mức, cảnh báo và trạng thái chặn
    pump()
    return p
  })

  // FR-44: gợi ý thêm rule vào allowlist từ lịch sử duyệt. "Thêm" dùng POST /api/projects như form project.
  app.get<{ Params: { id: string } }>('/api/projects/:id/rule-suggestions', async (req) => {
    const p = projects.get(req.params.id)
    if (!p) throw new HttpError(404, `Không tìm thấy project ${req.params.id}`)
    return ruleSuggestionsFor(p)
  })

  app.post<{ Params: { id: string }; Body: { rule?: unknown } }>('/api/projects/:id/rule-suggestions/dismiss', async (req) => {
    const p = projects.get(req.params.id)
    if (!p) throw new HttpError(404, `Không tìm thấy project ${req.params.id}`)
    const rule = typeof req.body?.rule === 'string' ? req.body.rule.trim() : ''
    if (!rule) throw new HttpError(400, 'Thiếu rule cần bỏ qua')
    if (rule.length > 4000) throw new HttpError(400, 'Rule quá dài')
    dismissRule(p.id, rule)
    const suggestions = ruleSuggestionsFor(p)
    broadcast({ type: 'rule_suggestions', projectId: p.id, suggestions })
    return suggestions
  })

  app.delete<{ Params: { id: string } }>('/api/projects/:id', async (req) => {
    const busy = tasks.all().some((t) => t.projectId === req.params.id && isRunning(t.id))
    if (busy) throw new HttpError(409, 'Project đang có task chạy, hãy dừng trước khi xoá')
    for (const t of tasks.all().filter((t) => t.projectId === req.params.id)) {
      if (isTesting(t.id)) await stopTests(t.id, 'Project đã bị xoá.')
      removeAllAttachments(t.id)
      broadcast({ type: 'task_deleted', id: t.id })
    }
    // Template riêng của project bị xoá theo (ON DELETE CASCADE)
    for (const t of templates.byProject(req.params.id)) broadcast({ type: 'template_deleted', id: t.id })
    for (const s of schedules.byProject(req.params.id)) broadcast({ type: 'schedule_deleted', id: s.id })
    projects.remove(req.params.id)
    broadcast({ type: 'project_deleted', id: req.params.id })
    refreshBudgets()
    return { ok: true }
  })

  // ------------------------------------------------------------ tasks

  /** FR-113: task đang mở trong Claude Code thì không chạy / sửa / xoá được. */
  function assertNotLocked(taskId: number) {
    if (isHandedOff(taskId)) throw new HttpError(409, LOCKED_MESSAGE)
  }

  /** FR-91/FR-93: agent của task (sau khi kế thừa) phải chạy được với mức quyền của task (lỗi 400). */
  function checkTaskAgent(agent: AgentId | undefined, project: Project | undefined, mode: PermissionMode) {
    const err = agentProblem(resolveAgent({ agent }, project, settings.get()), mode)
    if (err) throw new HttpError(400, err)
  }

  /** Kiểm tra danh sách chờ (lỗi tiếng Việt 400). */
  function checkDeps(raw: unknown, o: { taskId?: number; projectId: string }) {
    try {
      return validateDeps(raw, o)
    } catch (e) {
      if (e instanceof DepsError) throw new HttpError(400, e.message)
      throw e
    }
  }


  app.post<{ Body: TaskBody }>('/api/tasks', async (req) => {
    const v = validateTask(req.body)
    const project = projects.get(v.projectId!)!
    const deps = checkDeps(req.body.dependsOn, { projectId: project.id })
    const legacy = splitLegacyPlan(v, project)
    const permissionMode = legacy.permissionMode ?? project.permissionMode
    const planMode = legacy.planMode ?? project.defaultPlanMode ?? 'none'
    checkTaskAgent(v.agent || undefined, project, permissionMode)
    const created = tasks.create({
      projectId: v.projectId!,
      title: v.title!,
      prompt: v.prompt!,
      priority: v.priority ?? 'normal',
      permissionMode,
      tags: v.tags ?? [],
      model: v.model || undefined,
      agent: v.agent || undefined,
      maxCostUsd: (v.maxCostUsd as number | null | undefined) ?? undefined,
      writeScope: (v.writeScope as string[] | undefined) ?? undefined,
      planMode,
      status: req.body.run ? 'queued' : 'backlog',
    })
    if (deps.length) taskDeps.set(created.id, deps)
    const t = deps.length ? tasks.get(created.id)! : created
    broadcast({ type: 'task', task: t })
    pump()
    return t
  })

  app.patch<{ Params: { id: string }; Body: TaskBody }>('/api/tasks/:id', async (req) => {
    const t = getTask(req.params.id)
    if (t.status !== 'backlog' && t.status !== 'queued') throw new HttpError(409, 'Chỉ sửa được task ở Backlog hoặc Queued')
    const parsed = validateTask(req.body, true)
    const projectId = parsed.projectId ?? t.projectId
    const legacy = splitLegacyPlan(parsed, projects.get(projectId) ?? { permissionMode: t.permissionMode })
    const v = {
      ...parsed,
      ...(legacy.permissionMode !== undefined ? { permissionMode: legacy.permissionMode } : {}),
      ...(legacy.planMode !== undefined ? { planMode: legacy.planMode } : {}),
    }
    // FR-08: phụ thuộc chỉ trong cùng project. Đổi project thì phải gỡ hết liên kết hai chiều trước.
    const deps = req.body.dependsOn !== undefined ? checkDeps(req.body.dependsOn, { taskId: t.id, projectId }) : undefined
    if (projectId !== t.projectId) {
      if ((deps ?? t.dependsOn ?? []).length) throw new HttpError(400, 'Gỡ các task đang chờ trước khi chuyển task sang project khác')
      if (taskDeps.dependents(t.id).length) throw new HttpError(400, 'Có task khác đang chờ task này, không chuyển sang project khác được')
    }
    // FR-91: agent sau khi sửa (của task, hoặc kế thừa project mới) phải hỗ trợ mức quyền sau khi sửa.
    checkTaskAgent(v.agent !== undefined ? v.agent || undefined : t.agent, projects.get(projectId), v.permissionMode ?? t.permissionMode)
    if (deps) taskDeps.set(t.id, deps)
    // Model / agent rỗng lưu NULL (kế thừa)
    const updated = updateTask(t.id, {
      ...v,
      ...(v.model !== undefined ? { model: v.model || null } : {}),
      // Đổi agent bằng tay: bỏ agent dự phòng đang dùng (FR-97, QA7), lần sau chạy đúng agent vừa chọn.
      ...(v.agent !== undefined ? { agent: v.agent || null, activeAgent: null } : {}),
    })
    // Bớt phụ thuộc có thể làm task Queued chạy được ngay.
    if (deps) pump()
    return updated
  })

  // F2: nhân bản task (bản sao ở Backlog, hoặc Queued khi `run`). Task gốc không đổi; phụ thuộc không sao chép.
  app.post<{ Params: { id: string }; Body: { run?: boolean } }>('/api/tasks/:id/duplicate', async (req) => {
    const src = getTask(req.params.id)
    const project = projects.get(src.projectId)
    if (!project) throw new HttpError(409, 'Project của task không còn, không nhân bản được')
    const run = !!req.body?.run
    checkTaskAgent(src.agent, project, src.permissionMode)
    const created = tasks.create(duplicateFields(src, run))
    copyAttachments(src.id, created.id)
    const t = tasks.get(created.id)!
    broadcast({ type: 'task', task: t })
    if (run) pump()
    return { task: t, droppedDeps: src.dependsOn?.length ?? 0 }
  })

  // F1: tệp đính kèm. Tải lên bằng body nhị phân (application/octet-stream), tên file ở query `name`.
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_FILE_BYTES + 1024 }, (_req, body, done) =>
    done(null, body),
  )
  app.post<{ Params: { id: string }; Querystring: { name?: string }; Body: Buffer }>(
    '/api/tasks/:id/attachments',
    { bodyLimit: MAX_FILE_BYTES + 1024 },
    async (req) => {
      const t = getTask(req.params.id)
      if (!Buffer.isBuffer(req.body)) throw new HttpError(415, 'Gửi file dạng application/octet-stream')
      const a = addAttachment(t, String(req.query.name ?? ''), req.body)
      const updated = tasks.get(t.id)!
      broadcast({ type: 'task', task: updated })
      return { attachment: a, task: updated }
    },
  )
  app.get<{ Params: { id: string; name: string } }>('/api/tasks/:id/attachments/:name', async (req, reply) => {
    const { path, attachment } = attachmentPath(getTask(req.params.id), req.params.name)
    return reply
      .type(attachment.type)
      .header('content-disposition', `inline; filename*=UTF-8''${encodeURIComponent(attachment.name)}`)
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, no-store')
      .send(createReadStream(path))
  })
  app.delete<{ Params: { id: string; name: string } }>('/api/tasks/:id/attachments/:name', async (req) => {
    const t = getTask(req.params.id)
    removeAttachment(t, req.params.name)
    const updated = tasks.get(t.id)!
    broadcast({ type: 'task', task: updated })
    return updated
  })

  // FR-01a: import task hàng loạt (docs/SPEC-IMPORT.md). 200 dòng × ô tới 32k ký tự vượt bodyLimit mặc định 1 MB.
  app.post<{ Body: Partial<ImportRequest> }>('/api/tasks/import', { bodyLimit: 12 * 1024 * 1024 }, async (req) => {
    const { tasks: created, ...result } = importTasks(req.body)
    for (const t of created) broadcast({ type: 'task', task: t })
    if (created.length) pump()
    return { ...result, tasks: created }
  })

  // FR-08 nguồn ③: gợi ý phụ thuộc từ `#id` / mã task trong tiêu đề + prompt (không tự thêm).
  app.post<{ Body: { projectId?: string; title?: string; prompt?: string; taskId?: number; dependsOn?: number[] } }>(
    '/api/tasks/dep-suggest',
    async (req) => {
      const b = req.body ?? {}
      if (!b.projectId || !projects.get(b.projectId)) throw new HttpError(400, 'Project không hợp lệ')
      return suggestDeps({
        projectId: b.projectId,
        text: `${b.title ?? ''}\n${b.prompt ?? ''}`,
        taskId: b.taskId === undefined ? undefined : Number(b.taskId),
        current: Array.isArray(b.dependsOn) ? b.dependsOn.map(Number) : [],
      })
    },
  )

  app.delete<{ Params: { id: string } }>('/api/tasks/:id', async (req) => {
    const t = getTask(req.params.id)
    assertNotLocked(t.id)
    if (isRunning(t.id)) throw new HttpError(409, 'Task đang chạy, hãy dừng trước khi xoá')
    if (!canDeleteTask(t.status)) throw new HttpError(409, 'Chỉ xoá được task chưa chạy (Backlog, Hàng đợi) hoặc đã thất bại/bị dừng')
    await stopTests(t.id, 'Task đã bị xoá.')
    // Task thất bại có thể còn worktree + nhánh riêng: dọn để không để rác trong repo.
    // Mode direct (baseRef) làm thẳng trong thư mục người dùng nên không đụng vào.
    if (!t.baseRef && (t.branch || t.worktreePath)) {
      const project = projects.get(t.projectId)
      if (project) await removeWorktree(project, t.id).catch(() => {})
    }
    const hadCost = runs.byTask(t.id).some((r) => r.costUsd)
    tasks.remove(t.id)
    removeAllAttachments(t.id) // F1 (A4): xoá task thì xoá cả file đính kèm
    broadcast({ type: 'task_deleted', id: t.id })
    // Run của task bị xoá theo (ON DELETE CASCADE) nên chi tiêu tháng có thể giảm.
    if (hadCost) refreshBudgets()
    return { ok: true }
  })

  app.post<{ Params: { id: string } }>('/api/tasks/:id/queue', async (req) => {
    const t = getTask(req.params.id)
    assertNotLocked(t.id)
    if (t.status !== 'backlog') throw new HttpError(409, 'Chỉ đưa vào hàng đợi task ở Backlog')
    // Người dùng chủ động đưa vào hàng đợi: chạy ngay khi có slot, bộ đếm tự thử lại do giới hạn sử dụng về 0.
    updateTask(t.id, { status: 'queued', notBefore: null, rateLimitRetries: 0 })
    pump()
    return { ok: true }
  })

  app.post<{ Params: { id: string } }>('/api/tasks/:id/unqueue', async (req) => {
    const t = getTask(req.params.id)
    if (t.status !== 'queued') throw new HttpError(409, 'Task không ở trong hàng đợi')
    updateTask(t.id, { status: 'backlog', notBefore: null, rateLimitRetries: 0 })
    return { ok: true }
  })

  // Kéo thả task sang cột Running: chạy ngay nếu còn slot, hết slot thì vào hàng đợi.
  app.post<{ Params: { id: string }; Body: { ignoreDeps?: boolean } }>('/api/tasks/:id/run', async (req) => {
    const t = getTask(req.params.id)
    assertNotLocked(t.id)
    if (t.status !== 'backlog' && t.status !== 'queued') throw new HttpError(409, 'Chỉ chạy ngay được task ở Backlog hoặc Queued')
    // P6 B3: project đặt "tạm dừng khi vượt budget" và đã vượt → không cho chạy tay.
    if (isProjectBlocked(t.projectId))
      throw new HttpError(
        409,
        'Project đã vượt budget tháng (ước tính) và đang đặt chế độ tạm dừng. Tăng budget, đổi sang chỉ cảnh báo, hoặc chờ sang tháng mới để chạy.',
      )
    // FR-08 (R8): còn chờ task chưa Done → hỏi lại; người dùng xác nhận thì gỡ phụ thuộc rồi chạy.
    const pending = pendingDeps(t)
    if (pending.length) {
      if (!req.body?.ignoreDeps)
        throw new HttpError(409, `Task #${t.id} đang chờ ${pending.map((id) => `#${id}`).join(', ')} chưa Done.`, 'DEPS_PENDING')
      taskDeps.set(t.id, [])
      broadcast({ type: 'task', task: tasks.get(t.id)! })
    }
    return { ok: true, started: runNow(t.id) }
  })

  app.post<{ Params: { id: string } }>('/api/tasks/:id/stop', async (req) => {
    const t = getTask(req.params.id)
    if (t.status !== 'running' && t.status !== 'needs_input') throw new HttpError(409, 'Task không đang chạy')
    await stopTask(t.id)
    return { ok: true }
  })

  app.post<{ Params: { id: string } }>('/api/tasks/:id/retry', async (req) => {
    const t = getTask(req.params.id)
    assertNotLocked(t.id)
    if (t.status !== 'failed') throw new HttpError(409, 'Chỉ chạy lại task ở Failed')
    // PLAN 2.7: reset worktree về mainBranch (hoặc xoá branch/worktreePath nếu đã bị Reject), xoá session cũ, rồi Queued.
    await retryTask(t.id, { pump })
    return { ok: true }
  })

  // Tiếp tục task bị tạm dừng / lỗi / hết giới hạn sử dụng: giữ worktree, chạy tiếp phiên Claude cũ.
  app.post<{ Params: { id: string } }>('/api/tasks/:id/resume', async (req) => {
    const t = getTask(req.params.id)
    assertNotLocked(t.id)
    const r = await resumeTask(t.id, { hasSlot, startRun, pump })
    return { ok: true, started: r.started }
  })

  // ------------------------------------------------------------ chạy test trên trang Review (PLAN 4.3, FR-34)

  app.get<{ Params: { id: string } }>('/api/tasks/:id/test', async (req) => testState(getTask(req.params.id).id))

  app.post<{ Params: { id: string } }>('/api/tasks/:id/test', async (req) => startTests(getTask(req.params.id).id))

  app.post<{ Params: { id: string } }>('/api/tasks/:id/test/stop', async (req) => {
    const t = getTask(req.params.id)
    if (!(await stopTests(t.id))) throw new HttpError(409, 'Không có lần chạy test nào đang diễn ra')
    return { ok: true }
  })

  // ------------------------------------------------------------ review (PLAN 2.4–2.8)

  app.post<{ Params: { id: string }; Body: { action?: string; feedback?: string; comments?: unknown; plan?: unknown } }>('/api/tasks/:id/review', async (req) => {
    const t = getTask(req.params.id)
    const action = req.body?.action
    // FR-103: "Duyệt và thực hiện" kế hoạch (có thể đã sửa) → task Queued ở giai đoạn Thực hiện.
    if (action === 'approve_plan') {
      const r = await approvePlan(t.id, req.body?.plan)
      pump()
      return r
    }
    if (action === 'approve' || action === 'merge') {
      // approve = chấp nhận output (không merge); merge = chấp nhận + merge nhánh task (mode worktree, tuỳ chọn)
      const r = action === 'merge' ? await mergeTask(t.id) : await approveTask(t.id)
      pump() // FR-08 (R3): task vừa Done có thể là task mà task khác đang chờ
      return r
    }
    if (action === 'request_changes') return requestChanges(t.id, req.body?.feedback, { hasSlot, startRun }, req.body?.comments)
    if (action === 'reject') return rejectTask(t.id, req.body?.feedback)
    throw new HttpError(400, 'Thao tác review không hợp lệ (chỉ chấp nhận approve, merge, request_changes, reject, approve_plan)')
  })

  // ------------------------------------------------------------ duyệt quyền (PLAN 3.3–3.5)

  initPermissions()
  watchRuleSuggestions()
  const DECISIONS: Decision[] = ['allow', 'deny', 'always', 'timeout']

  // FR-46: duyệt hàng loạt các yêu cầu giống hệt nhau. Đăng ký trước `/:id` cho dễ đọc (Fastify ưu tiên route tĩnh).
  app.post<{ Body: { ids?: unknown; decision?: unknown; reason?: unknown } }>('/api/permissions/batch', async (req) => {
    const b = req.body ?? {}
    return decidePermissionsBatch(b.ids, b.decision, b.reason)
  })

  app.post<{ Params: { id: string }; Body: { decision?: Decision; reason?: string } }>('/api/permissions/:id', async (req) => {
    const d = req.body?.decision
    if (!d || !DECISIONS.includes(d)) throw new HttpError(400, 'Quyết định không hợp lệ')
    return decidePermission(req.params.id, d, d === 'deny' ? req.body?.reason : undefined)
  })

  // FR-40: trả lời câu hỏi AskUserQuestion của Claude. answers: { "<nguyên văn câu hỏi>": "<câu trả lời>" }
  app.post<{ Params: { id: string }; Body: { answers?: unknown } }>('/api/permissions/:id/answer', async (req) =>
    answerQuestion(req.params.id, req.body?.answers),
  )

  interface PermissionBody {
    taskId?: string | number
    toolName?: string
    input?: Record<string, unknown>
    requestId?: string
  }

  // MCP server `taskboard.approve` gọi long-poll (server/src/mcp/permission.ts)
  app.post<{ Body: PermissionBody }>('/api/internal/permissions', async (req) => {
    if (req.headers['x-taskboard-token'] !== INTERNAL_TOKEN) throw new HttpError(401, 'Token nội bộ không hợp lệ')
    const b = req.body ?? {}
    const t = getTask(String(b.taskId ?? ''))
    if (typeof b.toolName !== 'string' || !b.toolName) throw new HttpError(400, 'Thiếu toolName')
    const input = b.input && typeof b.input === 'object' && !Array.isArray(b.input) ? b.input : {}
    return requestPermission({ taskId: t.id, toolName: b.toolName, input, requestId: b.requestId || undefined })
  })

  // MCP `taskboard.propose_tasks` gọi về (server/src/mcp/permission.ts, FR-126)
  app.post<{ Body: ProposeBody }>('/api/internal/propose-tasks', async (req) => {
    if (req.headers['x-taskboard-token'] !== INTERNAL_TOKEN) throw new HttpError(401, 'Token nội bộ không hợp lệ')
    return proposeTasks(req.body)
  })

  // ------------------------------------------------------------ templates (FR-06)

  function saveTemplate(body: TemplateInput) {
    let t: PromptTemplate
    try {
      t = validateTemplate(body, (id) => !!projects.get(id), () => `tpl-${randomUUID().slice(0, 8)}`)
    } catch (e) {
      if (e instanceof TemplateError) throw new HttpError(400, e.message)
      throw e
    }
    const saved = templates.upsert(t)
    broadcast({ type: 'template', template: saved })
    return saved
  }

  app.get('/api/templates', async () => templates.all())

  // Bộ rule allowlist có sẵn (P7-01); chỉ đọc, web tự gộp vào form project rồi lưu qua PUT /api/projects.
  app.get('/api/permission-presets', async () => PERMISSION_PRESETS)

  app.post<{ Body: TemplateInput }>('/api/templates', async (req) => saveTemplate({ ...req.body, id: undefined }))

  app.put<{ Params: { id: string }; Body: TemplateInput }>('/api/templates/:id', async (req) => {
    if (!templates.get(req.params.id)) throw new HttpError(404, 'Không tìm thấy template')
    return saveTemplate({ ...req.body, id: req.params.id })
  })

  app.delete<{ Params: { id: string } }>('/api/templates/:id', async (req) => {
    if (!templates.get(req.params.id)) throw new HttpError(404, 'Không tìm thấy template')
    templates.remove(req.params.id)
    broadcast({ type: 'template_deleted', id: req.params.id })
    return { ok: true }
  })

  // ------------------------------------------------------------ lên lịch theo cron (PLAN 4.6)

  function getSchedule(id: string) {
    const s = schedules.get(id)
    if (!s) throw new HttpError(404, 'Không tìm thấy lịch')
    return s
  }

  function saveSchedule(body: ScheduleInput, prev?: Schedule) {
    let s: Schedule
    try {
      s = validateSchedule(body ?? {}, {
        prev,
        projectExists: (id) => !!projects.get(id),
        newId: () => `sch-${randomUUID().slice(0, 8)}`,
        now: Date.now(),
      })
    } catch (e) {
      if (e instanceof ScheduleError) throw new HttpError(400, e.message)
      throw e
    }
    const saved = schedules.upsert(s)
    broadcast({ type: 'schedule', schedule: saved })
    return saved
  }

  app.get('/api/schedules', async () => schedules.all())

  // Xem trước các lần chạy kế tiếp của một biểu thức cron (form tạo/sửa lịch)
  app.get<{ Querystring: { cron?: string; count?: string } }>('/api/schedules/preview', async (req) => {
    const cron = (req.query?.cron ?? '').trim()
    const count = Math.min(10, Math.max(1, Number(req.query?.count) || 3))
    try {
      checkCron(cron, Date.now())
      return { next: nextRuns(cron, Date.now(), count) }
    } catch (e) {
      if (e instanceof ScheduleError) throw new HttpError(400, e.message)
      throw e
    }
  })

  app.post<{ Body: ScheduleInput }>('/api/schedules', async (req) => saveSchedule(req.body))

  app.put<{ Params: { id: string }; Body: ScheduleInput }>('/api/schedules/:id', async (req) =>
    saveSchedule(req.body, getSchedule(req.params.id)),
  )

  app.delete<{ Params: { id: string } }>('/api/schedules/:id', async (req) => {
    getSchedule(req.params.id)
    schedules.remove(req.params.id) // lịch sử bị xoá theo; task đã tạo vẫn giữ nguyên
    broadcast({ type: 'schedule_deleted', id: req.params.id })
    return { ok: true }
  })

  app.get<{ Params: { id: string } }>('/api/schedules/:id/runs', async (req) => scheduleRuns.bySchedule(getSchedule(req.params.id).id))

  // ------------------------------------------------------------ hooks của Claude Code (PLAN 3.6)

  interface NotificationBody {
    taskId?: string | number
    message?: string
    title?: string
    notificationType?: string
  }

  // Chế độ API key: script apiKeyHelper của run hỏi key (apiKeyBroker.ts). Chỉ localhost (isInternalPath),
  // chỉ với token của run đang chạy; key trả dạng text, không cache.
  app.get<{ Querystring: { task?: string } }>('/api/internal/api-key', async (req, reply) => {
    const taskId = Number(req.query.task)
    const key = settings.get().auth.mode === 'apiKey' ? claudeApiKey.effective() : undefined
    if (!Number.isInteger(taskId) || !isRunning(taskId) || !checkKeyToken(taskId, req.headers['x-taskboard-key-token']) || !key)
      throw new HttpError(401, 'Không cấp API key cho yêu cầu này')
    return reply.header('cache-control', 'no-store').type('text/plain; charset=utf-8').send(key)
  })

  app.post<{ Body: NotificationBody }>('/api/hooks/notification', async (req) => {
    if (req.headers['x-taskboard-token'] !== INTERNAL_TOKEN) throw new HttpError(401, 'Token nội bộ không hợp lệ')
    const b = req.body ?? {}
    const t = getTask(String(b.taskId ?? ''))
    const message = typeof b.message === 'string' ? b.message.trim().slice(0, 2000) : ''
    if (!message) throw new HttpError(400, 'Thiếu nội dung thông báo')
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : undefined)
    const runId = notifyFromClaude(t.id, { message, title: str(b.title), notificationType: str(b.notificationType) })
    if (!runId) throw new HttpError(409, `Task #${t.id} không có lần chạy nào đang diễn ra`)
    return { ok: true, runId }
  })

  // ------------------------------------------------------------ settings

  type SettingsBody = Partial<Omit<Settings, 'telegram' | 'auth'>> & { telegram?: TelegramSettingsInput; auth?: ClaudeAuthInput }

  /** FR-99: failover hệ thống. Không gửi trường nào: giữ nguyên. Chuỗi: agent hợp lệ, không trùng, ít nhất 2 khi bật. */
  function settingsFailover(raw: Partial<FailoverSettings> | undefined, cur: FailoverSettings): FailoverSettings {
    if (raw === undefined) return cur
    const enabled = raw.enabled !== undefined ? !!raw.enabled : cur.enabled
    let chain = cur.chain
    if (raw.chain !== undefined) {
      const c = parseChain(raw.chain)
      if (!c) throw new HttpError(400, 'Chuỗi dự phòng không hợp lệ')
      chain = c
    }
    if (enabled && chain.length < 2) throw new HttpError(400, 'Chuỗi dự phòng cần ít nhất 2 agent')
    return { enabled, chain }
  }

  /** FR-91: agent mặc định hệ thống. Không gửi: giữ nguyên; phải là agent Task Board đã hỗ trợ. */
  function settingsAgent(raw: unknown, cur: AgentId): AgentId {
    if (raw === undefined) return cur
    const a = parseAgent(raw)
    if (!a) throw new HttpError(400, 'Agent không hợp lệ')
    // Mức quyền chỉ để kiểm tra adapter có tồn tại: mọi agent được hỗ trợ đều chạy được acceptEdits.
    const err = agentProblem(a, 'acceptEdits')
    if (err) throw new HttpError(400, err)
    return a
  }

  app.put<{ Body: SettingsBody }>('/api/settings', async (req) => {
    const cur = settings.get()
    const b = req.body ?? {}
    let tg: ReturnType<typeof mergeTelegram>
    try {
      tg = mergeTelegram(cur.telegram, b.telegram)
    } catch (e) {
      if (e instanceof TelegramError) throw new HttpError(400, e.message)
      throw e
    }
    let auth: ReturnType<typeof mergeAuth>
    try {
      auth = mergeAuth(cur.auth.mode, b.auth)
    } catch (e) {
      if (e instanceof ClaudeAuthError) throw new HttpError(400, e.message)
      throw e
    }
    const next: Settings = {
      maxParallel: b.maxParallel !== undefined ? Math.min(5, Math.max(1, Number(b.maxParallel) || 1)) : cur.maxParallel,
      browserNotifications: b.browserNotifications ?? cur.browserNotifications,
      notifyOn: { ...cur.notifyOn, ...b.notifyOn },
      permissionTimeoutMin: b.permissionTimeoutMin !== undefined ? Math.max(1, Number(b.permissionTimeoutMin) || 1) : cur.permissionTimeoutMin,
      defaultModel: b.defaultModel !== undefined ? normalizeModel(b.defaultModel) : cur.defaultModel,
      defaultAgent: settingsAgent(b.defaultAgent, cur.defaultAgent),
      failover: settingsFailover(b.failover, cur.failover),
      autoEscalate: b.autoEscalate !== undefined ? !!b.autoEscalate : cur.autoEscalate,
      telegram: { ...tg.telegram, hasToken: cur.telegram.hasToken },
      auth: { ...cur.auth, mode: auth.mode },
    }
    if (tg.token !== undefined) telegramToken.set(tg.token)
    if (auth.apiKey !== undefined) claudeApiKey.set(auth.apiKey)
    const saved = settings.set(next) // hasToken lấy lại từ DB, token không bao giờ nằm trong kết quả
    broadcast({ type: 'settings', settings: saved })
    pump()
    return saved
  })

  // P5-04: gợi ý model theo quy tắc (Lớp 1). Không gọi Claude, chỉ tính toán nên trả về ngay.
  app.post<{ Body: { title?: unknown; prompt?: unknown; tags?: unknown; permissionMode?: unknown; projectId?: unknown; model?: unknown } }>(
    '/api/model-suggest',
    async (req) => {
      const b = req.body ?? {}
      const str = (v: unknown, name: string) => {
        if (v === undefined || v === null) return ''
        if (typeof v !== 'string') throw new HttpError(400, `${name} phải là chuỗi`)
        return v.slice(0, 100_000) // giới hạn để luôn tính nhanh
      }
      const title = str(b.title, 'Tiêu đề')
      const prompt = str(b.prompt, 'Prompt')
      if (b.tags !== undefined && b.tags !== null && (!Array.isArray(b.tags) || b.tags.some((t) => typeof t !== 'string')))
        throw new HttpError(400, 'Tag phải là danh sách chuỗi')
      const tags = ((b.tags as string[] | null | undefined) ?? []).slice(0, 100)
      let project: Project | undefined
      if (b.projectId !== undefined && b.projectId !== null && b.projectId !== '') {
        project = projects.get(String(b.projectId))
        if (!project) throw new HttpError(404, `Không tìm thấy project ${String(b.projectId)}`)
      }
      const mode = (b.permissionMode ?? project?.permissionMode ?? 'acceptEdits') as PermissionMode
      if (!MODES.includes(mode)) throw new HttpError(400, `Mức quyền không hợp lệ: ${String(mode)}`)
      // P5-07: có project thì Lớp 2 hiệu chỉnh theo lịch sử của project đó.
      // Task chọn riêng "Tự động" thì vẫn gợi ý dù project/hệ thống đặt model khác.
      const base = b.model === 'auto' ? { defaultModel: 'auto' } : (project ?? {})
      return modelSuggestFor({ title, prompt, tags, permissionMode: mode }, base, settings.get(), (s) =>
        project ? adjustByHistory(s, { projectId: project.id, tags }) : s,
      )
    },
  )

  // Gửi thử Telegram: dùng giá trị đang nhập (nếu có) hoặc cấu hình đã lưu.
  app.post<{ Body: { botToken?: string; chatId?: string; appUrl?: string } }>('/api/settings/telegram/test', async (req) => {
    const b = req.body ?? {}
    const cur = settings.get().telegram
    try {
      const token = typeof b.botToken === 'string' && b.botToken.trim() ? validateToken(b.botToken) : telegramToken.get()
      const chatId = b.chatId !== undefined ? validateChatId(b.chatId) : cur.chatId
      const appUrl = b.appUrl !== undefined ? validateAppUrl(b.appUrl) : cur.appUrl
      if (!token) throw new TelegramError('Chưa nhập bot token')
      if (!chatId) throw new TelegramError('Chưa nhập chat ID')
      const link = appUrl ? `\nMở giao diện: ${appUrl}` : ''
      await sendTelegram({ token, chatId }, `🔔 Tin nhắn thử từ Claude Task Board.\nThông báo Telegram đã hoạt động.${link}`)
    } catch (e) {
      if (e instanceof TelegramError) throw new HttpError(400, e.message)
      throw e
    }
    return { ok: true }
  })

  // SPEC-PLAN-HANDOFF Phần B: mở task trong Claude Code
  handoffRoutes(app)

  // ------------------------------------------------------------ websocket

  app.get('/ws', { websocket: true }, (socket) => {
    wsClients++
    socket.on('close', () => wsClients--)
    const send = (m: ServerMessage) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(m))
    }
    bus.on('message', send)
    socket.on('close', () => bus.off('message', send))
  })
}
