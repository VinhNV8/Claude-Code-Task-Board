// Store thật: dữ liệu từ backend (REST) và cập nhật realtime qua WebSocket.
// Giữ nguyên API với store giả lập (mock.ts) để giao diện không phải thay đổi.
import { useSyncExternalStore } from 'react'
import type {
  AgentId,
  AgentInfo,
  Answers,
  DemoFlags,
  FileDiff,
  Goal,
  GoalPlan,
  GoalPlanDoc,
  GoalProposal,
  GoalBranchInfo,
  MergeCheck,
  LogEvent,
  PermissionMode,
  PlanMode,
  PermissionPreset,
  PermissionRequest,
  PermissionSyncPlan,
  Priority,
  Project,
  ProjectBudget,
  PromptTemplate,
  ReviewAction,
  ReviewComment,
  RuleSuggestion,
  Run,
  Schedule,
  ScheduleRun,
  Settings,
  Stats,
  StatsRange,
  Task,
  TaskStatus,
  TestOutput,
  TelegramSettingsInput,
  ClaudeAuthInput,
  TestRun,
  Toast,
} from '../types'
import { EMPTY_TEST_OUTPUT, appendTestOutput } from '../lib/testOutput'
import type { ClaudeLimit } from '../lib/claudeLimit'
import { checkStillAuthenticated, onUnauthorized } from '../lib/auth'
import { showBrowserNotification, transitionNotice, type Notice } from '../lib/notify'
import { tr } from '../lib/i18n'
import type { ImportRequest, ImportResult } from '../lib/taskImport'

export interface State {
  projects: Project[]
  templates: PromptTemplate[]
  /** Lịch tạo task theo cron (PLAN 4.6) */
  schedules: Schedule[]
  tasks: Task[]
  runs: Run[]
  events: LogEvent[]
  diffs: Record<number, FileDiff[]>
  permissions: PermissionRequest[]
  reviews: ReviewAction[]
  /** Lần chạy test gần nhất của từng task (FR-34) */
  testRuns: TestRun[]
  /** Output test theo task, chỉ có với task đã mở panel test */
  testOutputs: Record<number, TestOutput>
  /** Chi tiêu tháng hiện tại theo project (PLAN P6, ước tính) */
  budgets: Record<string, ProjectBudget>
  /** Gói Claude hết lượt (5 giờ / tuần): banner trên mọi trang. null = còn lượt */
  claudeLimit: ClaudeLimit | null
  /** Trạng thái các agent chạy task (SPEC-MULTI-AGENT FR-92) */
  agents: AgentInfo[]
  /** Mục tiêu và bản kế hoạch của Planner (SPEC-ENGINE P11) */
  goals: Goal[]
  goalPlans: GoalPlan[]
  /** Đề xuất task từ agent (FR-126) */
  goalProposals: GoalProposal[]
  /** FR-162: Dừng engine. `stoppedAt` có giá trị = engine đang dừng */
  engine: { stoppedAt?: number }
  toasts: Toast[]
  settings: Settings
  demo: DemoFlags
  nextTaskId: number
  /** Trạng thái kết nối tới backend */
  connection: 'connecting' | 'online' | 'offline'
  loaded: boolean
  /** "Chạy ngay" task còn chờ task khác chưa Done (FR-08, R8): hộp xác nhận gỡ phụ thuộc. */
  depsConfirm?: { taskId: number; message: string } | null
}

export const IS_MOCK = false

let state: State = {
  projects: [],
  templates: [],
  schedules: [],
  tasks: [],
  runs: [],
  events: [],
  diffs: {},
  permissions: [],
  reviews: [],
  testRuns: [],
  testOutputs: {},
  budgets: {},
  claudeLimit: null,
  agents: [],
  goals: [],
  goalPlans: [],
  goalProposals: [],
  engine: {},
  toasts: [],
  settings: {
    maxParallel: 2,
    browserNotifications: false,
    notifyOn: { review: true, needsInput: true, failed: true },
    permissionTimeoutMin: 30,
    defaultModel: 'auto',
    defaultAgent: 'claude',
    failover: { enabled: false, chain: ['claude', 'codex'] },
    autoEscalate: true,
    telegram: { enabled: false, chatId: '', appUrl: '', hasToken: false },
    auth: { mode: 'subscription', hasApiKey: false, envApiKey: false },
  },
  demo: { speed: 1, mergeConflict: false, dirtyMainRepo: false, nextRunFails: false, nextRunAsksPermission: false },
  nextTaskId: 0,
  connection: 'connecting',
  loaded: false,
}

const listeners = new Set<() => void>()
function set(fn: (s: State) => Partial<State>) {
  state = { ...state, ...fn(state) }
  listeners.forEach((l) => l())
}
export const getState = () => state
export function useStore(): State {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => state,
  )
}

const uid = () => Math.random().toString(36).slice(2, 10)

// ------------------------------------------------------------ toast & thông báo

export function toast(t: Omit<Toast, 'id'>) {
  const id = uid()
  set((s) => ({ toasts: [...s.toasts, { ...t, id }] }))
  setTimeout(() => dismissToast(id), 6000)
}

export function dismissToast(id: string) {
  set((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) }))
}

/** Toast trong trang, kèm thông báo của trình duyệt nếu đã bật (PLAN 3.9). `force`: hiện cả khi đang xem tab. */
export function notify(t: Notice, opts: { force?: boolean } = {}) {
  toast(t)
  if (state.settings.browserNotifications) showBrowserNotification(t, opts)
}

/** FR-08 (R4): task được chờ vừa Failed → báo các task trong hàng đợi đang chờ nó sẽ đứng chờ. */
function warnBlockedDependents(prev: TaskStatus | undefined, task: Task) {
  if (task.status !== 'failed' || prev === 'failed') return
  const waiting = state.tasks.filter((t) => t.status === 'queued' && t.dependsOn?.includes(task.id))
  if (!waiting.length) return
  toast({
    kind: 'error',
    title: tr('#{id} lỗi: {n} task đang chờ nó', { id: task.id, n: waiting.length }),
    body: tr('{ids} sẽ đứng chờ tới khi #{id} Done (Chạy lại), hoặc gỡ phụ thuộc trong task đó.', { ids: waiting.map((t) => `#${t.id}`).join(', '), id: task.id }),
    taskId: task.id,
  })
}

function notifyTransition(prev: TaskStatus | undefined, task: Task) {
  const n = transitionNotice(prev, task, state.settings.notifyOn)
  if (n) notify(n)
  else if (task.status === 'done' && prev === 'running') toast({ kind: 'success', title: tr('Hoàn thành: #{id}', { id: task.id }), body: task.title, taskId: task.id })
}

// ------------------------------------------------------------ REST

class ApiError extends Error {
  constructor(
    message: string,
    /** Mã lỗi máy đọc của backend (ví dụ 'DEPS_PENDING') */
    public code?: string,
  ) {
    super(message)
  }
}

async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  } catch {
    throw new ApiError(tr('Không kết nối được tới backend'))
  }
  const data = await res.json().catch(() => ({}))
  // phiên đăng nhập hết hạn (PLAN 4.7)
  if (res.status === 401) onUnauthorized()
  if (!res.ok) {
    const d = data as { error?: string; code?: string }
    throw new ApiError(d.error ?? tr('Lỗi {status}', { status: res.status }), d.code)
  }
  return data as T
}

/** Gọi API, lỗi thì hiện toast. Trả về undefined nếu lỗi. */
async function act<T>(fn: () => Promise<T>, errorTitle = tr('Thao tác thất bại')): Promise<T | undefined> {
  try {
    return await fn()
  } catch (e) {
    toast({ kind: 'error', title: errorTitle, body: (e as Error).message })
    return undefined
  }
}

async function loadState() {
  const s = await api<
    Pick<State, 'projects' | 'templates' | 'schedules' | 'tasks' | 'runs' | 'settings' | 'permissions' | 'reviews' | 'diffs' | 'testRuns' | 'budgets' | 'claudeLimit' | 'agents' | 'goals' | 'goalPlans' | 'goalProposals' | 'engine'>
  >('GET', '/state')
  loadedRuns.clear()
  loadedTests.clear()
  set(() => ({ ...s, schedules: s.schedules ?? [], testRuns: s.testRuns ?? [], budgets: s.budgets ?? {}, claudeLimit: s.claudeLimit ?? null, agents: s.agents ?? [], goals: s.goals ?? [], goalPlans: s.goalPlans ?? [], goalProposals: s.goalProposals ?? [], engine: s.engine ?? {}, testOutputs: {}, events: [], loaded: true }))
}

// ------------------------------------------------------------ output chạy test (FR-34, tải khi mở panel)

const loadedTests = new Set<number>()

export function ensureTestOutput(taskId: number, force = false) {
  if (!force && loadedTests.has(taskId)) return
  loadedTests.add(taskId)
  api<{ testRun: TestRun | null; output: TestOutput }>('GET', `/tasks/${taskId}/test`)
    .then(({ testRun, output }) => {
      const cur = state.testRuns.find((r) => r.taskId === taskId)
      // Trong lúc tải đã có lần chạy mới bắt đầu: output vừa tải là của lần cũ, bỏ qua.
      if (cur && testRun && cur.startedAt !== testRun.startedAt) return
      set((s) => ({ testOutputs: { ...s.testOutputs, [taskId]: output } }))
    })
    .catch(() => loadedTests.delete(taskId))
}

export async function runTests(taskId: number) {
  const run = await act(() => api<TestRun>('POST', `/tasks/${taskId}/test`), tr('Không chạy được test'))
  if (run) onMessage({ type: 'test_run', testRun: run })
}

export const stopTests = (taskId: number) => act(() => api('POST', `/tasks/${taskId}/test/stop`), tr('Không dừng được test'))

// ------------------------------------------------------------ log theo lần chạy (tải khi cần)

const loadedRuns = new Set<string>()

export function ensureEvents(runId: string) {
  if (!runId || loadedRuns.has(runId)) return
  loadedRuns.add(runId)
  api<LogEvent[]>('GET', `/runs/${runId}/events`)
    .then((list) => {
      set((s) => {
        const ids = new Set(list.map((e) => e.id))
        const others = s.events.filter((e) => e.runId !== runId || !ids.has(e.id))
        return { events: [...others, ...list].sort((a, b) => Number(a.id) - Number(b.id)) }
      })
    })
    .catch(() => loadedRuns.delete(runId))
}

// ------------------------------------------------------------ diff của task (PLAN 2.9, tải khi mở task)

const diffRequests = new Map<number, Promise<string | null>>()

/**
 * Lấy diff qua `GET /api/tasks/:id/diff` nếu state chưa có (hoặc `force`).
 * Trả về thông báo lỗi để hiện trong tab, hoặc null khi thành công. Gọi trùng thì dùng chung một request.
 */
export function ensureDiff(taskId: number, force = false): Promise<string | null> {
  if (!force && state.diffs[taskId] !== undefined) return Promise.resolve(null)
  const inflight = diffRequests.get(taskId)
  if (inflight) return inflight
  const req = api<FileDiff[]>('GET', `/tasks/${taskId}/diff`)
    .then((files) => {
      // Task đã bị xoá trong lúc tải thì bỏ qua
      if (state.tasks.some((t) => t.id === taskId)) set((s) => ({ diffs: { ...s.diffs, [taskId]: files } }))
      return null
    })
    .catch((e: Error) => e.message)
    .finally(() => diffRequests.delete(taskId))
  diffRequests.set(taskId, req)
  return req
}

function dropDiff(taskId: number) {
  if (state.diffs[taskId] === undefined) return
  set((s) => {
    const diffs = { ...s.diffs }
    delete diffs[taskId]
    return { diffs }
  })
}

// ------------------------------------------------------------ WebSocket

type ServerMessage =
  | { type: 'task'; task: Task }
  | { type: 'task_deleted'; id: number }
  | { type: 'run'; run: Run }
  | { type: 'event'; event: LogEvent }
  | { type: 'project'; project: Project }
  | { type: 'project_deleted'; id: string }
  | { type: 'settings'; settings: Settings }
  | { type: 'permission'; permission: PermissionRequest }
  | { type: 'notification'; taskId: number; runId: string; message: string; title?: string; notificationType?: string }
  | { type: 'template'; template: PromptTemplate }
  | { type: 'template_deleted'; id: string }
  | { type: 'test_run'; testRun: TestRun }
  | { type: 'test_output'; taskId: number; offset: number; chunk: string }
  | { type: 'schedule'; schedule: Schedule }
  | { type: 'schedule_deleted'; id: string }
  | { type: 'schedule_run'; run: ScheduleRun }
  | { type: 'diff'; taskId: number; files: FileDiff[] }
  | { type: 'review'; review: ReviewAction }
  | { type: 'budgets'; budgets: Record<string, ProjectBudget> }
  | { type: 'budget_alert'; projectId: string; level: 'warn' | 'over'; month: string; message: string }
  | { type: 'rule_suggestions'; projectId: string; suggestions: RuleSuggestion[] }
  | { type: 'claude_limit'; limit: ClaudeLimit | null }
  | { type: 'goal'; goal: Goal }
  | { type: 'goal_plan'; plan: GoalPlan }
  | { type: 'goal_proposal'; proposal: GoalProposal }
  | { type: 'engine'; stoppedAt?: number }

const upsert = <T extends { id: unknown }>(list: T[], item: T) =>
  list.some((x) => x.id === item.id) ? list.map((x) => (x.id === item.id ? item : x)) : [...list, item]

function onMessage(m: ServerMessage) {
  switch (m.type) {
    case 'task': {
      const prev = state.tasks.find((t) => t.id === m.task.id)?.status
      set((s) => ({ tasks: upsert(s.tasks, m.task) }))
      notifyTransition(prev, m.task)
      warnBlockedDependents(prev, m.task)
      break
    }
    case 'task_deleted':
      set((s) => {
        const diffs = { ...s.diffs }
        delete diffs[m.id]
        return {
          tasks: s.tasks.filter((t) => t.id !== m.id),
          testRuns: s.testRuns.filter((r) => r.taskId !== m.id),
          reviews: s.reviews.filter((r) => r.taskId !== m.id),
          diffs,
        }
      })
      break
    case 'diff':
      set((s) => ({ diffs: { ...s.diffs, [m.taskId]: m.files } }))
      break
    case 'claude_limit':
      set(() => ({ claudeLimit: m.limit }))
      break
    case 'goal': {
      const prev = state.goals.find((g) => g.id === m.goal.id)?.status
      set((s) => ({ goals: upsert(s.goals, m.goal).sort((a, b) => b.id - a.id) }))
      if (prev && prev !== m.goal.status) notifyGoal(m.goal)
      break
    }
    case 'goal_plan':
      set((s) => ({ goalPlans: upsert(s.goalPlans, m.plan) }))
      break
    case 'engine':
      set(() => ({ engine: m.stoppedAt ? { stoppedAt: m.stoppedAt } : {} }))
      break
    case 'goal_proposal': {
      const isNew = !state.goalProposals.some((p) => p.id === m.proposal.id)
      set((s) => ({ goalProposals: upsert(s.goalProposals, m.proposal) }))
      if (isNew && m.proposal.status === 'pending')
        notify({
          kind: 'info',
          title: tr('G{id}: agent đề xuất {n} task', { id: m.proposal.goalId, n: m.proposal.tasks.length }),
          body: m.proposal.reason,
        })
      break
    }
    case 'test_run': {
      const r = m.testRun
      const prev = state.testRuns.find((x) => x.taskId === r.taskId)
      const isNew = r.status === 'running' && prev?.startedAt !== r.startedAt
      // lần chạy mới: output bắt đầu từ rỗng, không cần tải
      if (isNew) loadedTests.add(r.taskId)
      set((s) => ({
        testRuns: prev ? s.testRuns.map((x) => (x.taskId === r.taskId ? r : x)) : [...s.testRuns, r],
        testOutputs: isNew ? { ...s.testOutputs, [r.taskId]: EMPTY_TEST_OUTPUT } : s.testOutputs,
      }))
      break
    }
    case 'test_output': {
      const cur = state.testOutputs[m.taskId]
      // chưa mở panel test của task này
      if (!cur) break
      const next = appendTestOutput(cur, m.offset, m.chunk)
      // hụt dữ liệu (mất kết nối giữa chừng): tải lại
      if (next === null) ensureTestOutput(m.taskId, true)
      else if (next !== cur) set((s) => ({ testOutputs: { ...s.testOutputs, [m.taskId]: next } }))
      break
    }
    case 'run':
      // Retry chạy lại từ nhánh chính: diff cũ không còn đúng (diff mới sẽ được broadcast khi lên Review)
      if (m.run.kind === 'retry' && !state.runs.some((r) => r.id === m.run.id)) dropDiff(m.run.taskId)
      set((s) => ({ runs: upsert(s.runs, m.run) }))
      break
    case 'event':
      if (!state.events.some((e) => e.id === m.event.id)) set((s) => ({ events: [...s.events, m.event] }))
      break
    case 'project':
      set((s) => ({ projects: upsert(s.projects, m.project) }))
      break
    case 'project_deleted':
      set((s) => ({
        projects: s.projects.filter((p) => p.id !== m.id),
        templates: s.templates.filter((t) => t.projectId !== m.id),
        schedules: s.schedules.filter((x) => x.projectId !== m.id),
      }))
      break
    case 'schedule':
      set((s) => ({ schedules: upsert(s.schedules, m.schedule) }))
      break
    case 'schedule_deleted':
      set((s) => ({ schedules: s.schedules.filter((x) => x.id !== m.id) }))
      break
    case 'schedule_run':
      scheduleRunListeners.forEach((l) => l(m.run))
      if (m.run.taskId)
        toast({
          kind: 'info',
          title: m.run.catchUp ? tr('Lịch đã tạo bù #{id}', { id: m.run.taskId }) : tr('Lịch đã tạo #{id}', { id: m.run.taskId }),
          body: m.run.title,
          taskId: m.run.taskId,
        })
      break
    case 'template':
      set((s) => ({ templates: upsert(s.templates, m.template) }))
      break
    case 'template_deleted':
      set((s) => ({ templates: s.templates.filter((t) => t.id !== m.id) }))
      break
    case 'settings':
      set(() => ({ settings: m.settings }))
      break
    case 'permission':
      set((s) => ({ permissions: upsert(s.permissions, m.permission) }))
      break
    case 'rule_suggestions':
      ruleSuggestionListeners.forEach((l) => l(m.projectId, m.suggestions))
      break
    case 'review':
      set((s) => ({ reviews: upsert(s.reviews, m.review) }))
      // Reject xoá nhánh task: không còn diff. Approve giữ diff để xem lại những gì đã merge.
      if (m.review.action === 'reject') dropDiff(m.review.taskId)
      break
    case 'notification':
      // Hook Notification của Claude (PLAN 3.6); nội dung cũng đã nằm trong log dưới dạng event system.
      if (state.settings.notifyOn.needsInput)
        notify({ kind: 'warning', title: `#${m.taskId}: ${m.title ?? tr('Claude gửi thông báo')}`, body: m.message, taskId: m.taskId })
      break
    case 'budgets':
      set(() => ({ budgets: m.budgets }))
      break
    case 'budget_alert':
      // P6 B2: mỗi mức chỉ báo một lần mỗi tháng (server đã lọc).
      notify({ kind: m.level === 'over' ? 'error' : 'warning', title: m.level === 'over' ? tr('Vượt budget tháng') : tr('Sắp hết budget tháng'), body: m.message })
      break
  }
}

let retry = 0
function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  const ws = new WebSocket(`${proto}://${location.host}/ws`)
  ws.onopen = async () => {
    retry = 0
    try {
      // đồng bộ lại sau khi (tái) kết nối
      await loadState()
      set(() => ({ connection: 'online' }))
    } catch {
      ws.close()
    }
  }
  ws.onmessage = (e) => {
    try {
      onMessage(JSON.parse(e.data))
    } catch {
      /* bỏ qua tin nhắn lỗi */
    }
  }
  ws.onclose = () => {
    set(() => ({ connection: 'offline' }))
    // WS bị từ chối do chưa đăng nhập thì quay về màn hình đăng nhập
    void checkStillAuthenticated()
    const delay = Math.min(10_000, 500 * 2 ** retry++)
    setTimeout(connect, delay)
  }
}
connect()

// ------------------------------------------------------------ action công khai

export interface NewTask {
  title: string
  prompt: string
  projectId: string
  priority: Priority
  permissionMode: PermissionMode
  tags: string[]
  /** '' = kế thừa project → Settings (P5) */
  model?: string
  /** '' = kế thừa project → Settings (SPEC-MULTI-AGENT FR-91) */
  agent?: AgentId | ''
  /** Các task phải Done trước (FR-08) */
  dependsOn?: number[]
  /** Phạm vi ghi (FR-49); [] = không giới hạn */
  writeScope?: string[]
  /** FR-100: làm luôn / kế hoạch trước / chỉ kế hoạch. Không gửi: theo mặc định của project. */
  planMode?: PlanMode
  run: boolean
}

export async function createTask(input: NewTask): Promise<number> {
  const t = await act(() => api<Task>('POST', '/tasks', input), tr('Không tạo được task'))
  if (!t) throw new ApiError('create failed')
  set((s) => ({ tasks: upsert(s.tasks, t) }))
  toast({ kind: 'success', title: input.run ? tr('Đã đưa #{id} vào hàng đợi', { id: t.id }) : tr('Đã lưu #{id} vào Backlog', { id: t.id }), body: t.title })
  return t.id
}

/** F2: nhân bản task. `run`: đưa bản sao vào hàng đợi luôn. Trả về bản sao (lỗi: undefined, đã toast). */
export async function duplicateTask(id: number, run = false): Promise<Task | undefined> {
  const r = await act(() => api<{ task: Task; droppedDeps: number }>('POST', `/tasks/${id}/duplicate`, { run }), tr('Không nhân bản được task'))
  if (!r) return undefined
  set((s) => ({ tasks: upsert(s.tasks, r.task) }))
  toast({
    kind: 'success',
    title: run ? tr('Đã nhân bản #{id} thành #{copy} và đưa vào hàng đợi', { id, copy: r.task.id }) : tr('Đã nhân bản #{id} thành #{copy}', { id, copy: r.task.id }),
    body: r.droppedDeps ? tr('Bản sao không chờ task nào. Chọn lại task cần chờ nếu cần.') : undefined,
  })
  return r.task
}

/** F1: đường dẫn mở / tải file đính kèm. */
export const attachmentUrl = (taskId: number, name: string) => `/api/tasks/${taskId}/attachments/${encodeURIComponent(name)}`

/** F1: tải lần lượt các file lên task. File lỗi (sai loại, quá lớn…) hiện toast, file khác vẫn tải tiếp. */
export async function uploadAttachments(taskId: number, files: File[]) {
  let ok = 0
  for (const f of files) {
    try {
      const res = await fetch(`/api/tasks/${taskId}/attachments?name=${encodeURIComponent(f.name)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: f,
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string; task?: Task }
      if (res.status === 401) onUnauthorized()
      if (!res.ok) throw new ApiError(data.error ?? tr('Lỗi {status}', { status: res.status }))
      if (data.task) set((s) => ({ tasks: upsert(s.tasks, data.task!) }))
      ok++
    } catch (e) {
      toast({ kind: 'error', title: tr('Không tải lên được {name}', { name: f.name }), body: (e as Error).message })
    }
  }
  return ok
}

export async function deleteAttachment(taskId: number, name: string) {
  const t = await act(() => api<Task>('DELETE', `/tasks/${taskId}/attachments/${encodeURIComponent(name)}`), tr('Không xoá được file'))
  if (t) set((s) => ({ tasks: upsert(s.tasks, t) }))
}

/** FR-01a: kiểm tra (dryRun) hoặc tạo task hàng loạt. Lỗi ném ApiError (kèm `code`), modal tự hiển thị. */
// ------------------------------------------------------------ Mục tiêu (SPEC-ENGINE P11)

/** Mốc cần người dùng biết: kế hoạch chờ duyệt, cần người, chờ nghiệm thu. */
function notifyGoal(g: Goal) {
  const title =
    g.status === 'awaiting_plan_approval'
      ? tr('G{id}: kế hoạch chờ duyệt', { id: g.id })
      : g.status === 'needs_human'
        ? tr('G{id}: cần bạn xử lý', { id: g.id })
        : g.status === 'awaiting_acceptance'
          ? tr('G{id}: mọi task đã xong, chờ nghiệm thu', { id: g.id })
          : g.status === 'paused' && g.pausedBy === 'fuse'
            ? tr('G{id}: tạm dừng vì chạm cầu chì', { id: g.id })
            : undefined
  if (title) notify({ kind: g.status === 'needs_human' || g.status === 'paused' ? 'warning' : 'info', title, body: g.statusReason ?? g.title })
}

const upsertGoal = (g: Goal) => set((s) => ({ goals: upsert(s.goals, g).sort((a, b) => b.id - a.id) }))

export interface GoalInput {
  projectId: string
  title: string
  idea: string
  criteria: string[]
  budgetUsd?: number
  maxTasks?: number
  plannerModel?: string
}

export async function createGoal(input: GoalInput): Promise<Goal | undefined> {
  const r = await act(() => api<{ goal: Goal; planner: Task }>('POST', '/goals', input), tr('Không tạo được Mục tiêu'))
  if (!r) return undefined
  upsertGoal(r.goal)
  set((s) => ({ tasks: upsert(s.tasks, r.planner) }))
  return r.goal
}

export interface GoalPlanCheck {
  plan: GoalPlanDoc
  criteria: string[]
  errors: string[]
  rows: ImportResult['rows']
  uncovered: string[]
}

/** Kiểm tra bản kế hoạch (có thể đã sửa) như khi tạo thật. Lỗi mạng/server ném ra để form tự hiện. */
export const checkGoalPlan = (goalId: number, plan?: GoalPlanDoc) => api<GoalPlanCheck>('POST', `/goals/${goalId}/plan/check`, plan ? { plan } : {})

export async function approveGoalPlan(goalId: number, body: { plan?: GoalPlanDoc; run: boolean; confirmAuto?: boolean }) {
  const r = await api<{ goal: Goal; plan: GoalPlan; tasks: Task[] }>('POST', `/goals/${goalId}/plan/approve`, body)
  upsertGoal(r.goal)
  set((s) => ({ goalPlans: upsert(s.goalPlans, r.plan), tasks: r.tasks.reduce((list, t) => upsert(list, t), s.tasks) }))
  toast({ kind: 'success', title: tr('Đã duyệt kế hoạch G{id}', { id: goalId }), body: tr('Tạo {n} task', { n: r.tasks.length }) })
  return r
}

export async function feedbackGoalPlan(goalId: number, feedback: string) {
  const r = await act(() => api<{ goal: Goal; planner: Task }>('POST', `/goals/${goalId}/plan/feedback`, { feedback }), tr('Không gửi được góp ý'))
  if (r) {
    upsertGoal(r.goal)
    set((s) => ({ tasks: upsert(s.tasks, r.planner) }))
  }
  return r
}

export async function cancelGoal(goalId: number) {
  const g = await act(() => api<Goal>('POST', `/goals/${goalId}/cancel`), tr('Không huỷ được Mục tiêu'))
  if (g) upsertGoal(g)
  return g
}

/** Nghiệm thu. Mục tiêu có nhánh riêng: `merge` = merge vào nhánh chính (mặc định), false = giữ nhánh. Lỗi ném ra để hộp thoại hiện. */
export async function acceptGoal(goalId: number, merge = true) {
  const g = await api<Goal>('POST', `/goals/${goalId}/accept`, { merge })
  upsertGoal(g)
  toast({ kind: 'success', title: tr('Đã nghiệm thu G{id}', { id: goalId }) })
  return g
}

/** FR-131: nhánh `goal/<id>` so với nhánh chính (null: Mục tiêu không có nhánh riêng). */
export const fetchGoalBranch = (goalId: number) => api<{ branch: GoalBranchInfo | null }>('GET', `/goals/${goalId}/branch`).then((r) => r.branch)

/** FR-160: tạm dừng Mục tiêu (task trong hàng đợi chờ lại, task đang chạy được chạy hết). */
export async function pauseGoal(goalId: number) {
  const g = await act(() => api<Goal>('POST', `/goals/${goalId}/pause`), tr('Không tạm dừng được Mục tiêu'))
  if (g) upsertGoal(g)
  return g
}

/** Tiếp tục Mục tiêu, có thể kèm budget mới. Lỗi (`FUSE`: cầu chì còn chạm) ném ra để nơi gọi hiện. */
export async function resumeGoal(goalId: number, budgetUsd?: number) {
  const g = await api<Goal>('POST', `/goals/${goalId}/resume`, budgetUsd !== undefined ? { budgetUsd } : {})
  upsertGoal(g)
  return g
}

/** FR-162: Dừng / bật lại engine. */
export async function setEngine(stop: boolean) {
  const r = await act(() => api<{ stoppedAt?: number }>('POST', `/engine/${stop ? 'stop' : 'start'}`), tr('Không đổi được trạng thái engine'))
  if (r) {
    set(() => ({ engine: r }))
    toast({ kind: stop ? 'warning' : 'success', title: stop ? tr('Đã dừng engine') : tr('Đã bật lại engine') })
  }
  return r
}

/** FR-126: duyệt đề xuất task của agent. Lỗi (kể cả `CONFIRM_AUTO`) ném ra để nơi gọi xử lý. */
export async function approveGoalProposal(id: number, body: { run: boolean; confirmAuto?: boolean }) {
  const r = await api<{ proposal: GoalProposal; tasks: Task[]; goal: Goal }>('POST', `/goal-proposals/${id}/approve`, body)
  upsertGoal(r.goal)
  set((s) => ({ goalProposals: upsert(s.goalProposals, r.proposal), tasks: r.tasks.reduce((list, t) => upsert(list, t), s.tasks) }))
  toast({ kind: 'success', title: tr('Đã duyệt đề xuất P{id}', { id }), body: tr('Tạo {n} task', { n: r.tasks.length }) })
  return r
}

export async function rejectGoalProposal(id: number, reason?: string) {
  const r = await act(() => api<{ proposal: GoalProposal }>('POST', `/goal-proposals/${id}/reject`, { reason }), tr('Không từ chối được đề xuất'))
  if (r) set((s) => ({ goalProposals: upsert(s.goalProposals, r.proposal) }))
  return r
}

export async function importTasks(req: ImportRequest): Promise<ImportResult & { tasks: Task[] }> {
  const r = await api<ImportResult & { tasks: Task[] }>('POST', '/tasks/import', req)
  if (r.tasks.length) set((s) => ({ tasks: r.tasks.reduce((list, t) => upsert(list, t), s.tasks) }))
  return r
}

export function updateTask(
  id: number,
  patch: Partial<Pick<Task, 'title' | 'prompt' | 'priority' | 'projectId' | 'tags' | 'permissionMode' | 'model' | 'dependsOn' | 'writeScope' | 'planMode'>> & {
    agent?: AgentId | ''
  },
) {
  return act(() => api('PATCH', `/tasks/${id}`, patch), tr('Không lưu được task'))
}

export async function deleteTask(id: number) {
  if (await act(() => api('DELETE', `/tasks/${id}`), tr('Không xoá được task'))) toast({ kind: 'info', title: tr('Đã xoá task #{id}', { id }) })
}

export const queueTask = (id: number) => act(() => api('POST', `/tasks/${id}/queue`))
export const unqueueTask = (id: number) => act(() => api('POST', `/tasks/${id}/unqueue`))
export const stopTask = (id: number) => act(() => api('POST', `/tasks/${id}/stop`), tr('Không dừng được task'))

/** Chạy ngay (kéo task sang cột Running). Hết slot thì server đưa vào hàng đợi. */
export async function runTaskNow(id: number, ignoreDeps = false) {
  let r: { started: boolean } | undefined
  try {
    r = await api<{ started: boolean }>('POST', `/tasks/${id}/run`, ignoreDeps ? { ignoreDeps: true } : undefined)
  } catch (e) {
    // FR-08 (R8): còn chờ task chưa Done → hỏi xác nhận gỡ phụ thuộc rồi mới chạy.
    if (e instanceof ApiError && e.code === 'DEPS_PENDING') set(() => ({ depsConfirm: { taskId: id, message: e.message } }))
    else toast({ kind: 'error', title: tr('Không chạy được task'), body: (e as Error).message })
    return
  }
  if (r && !r.started) toast({ kind: 'info', title: tr('Đã đưa #{id} vào hàng đợi', { id }), body: tr('Đang hết slot chạy, task sẽ chạy khi tới lượt.') })
}

export const closeDepsConfirm = () => set(() => ({ depsConfirm: null }))

export interface DepSuggestion {
  id: number
  title: string
  status: TaskStatus
}

/** FR-08 nguồn ③: task được nhắc tới (#id / mã) trong tiêu đề + prompt, chưa Done, chưa nằm trong danh sách chờ. */

/** P5-05: gợi ý model khi gõ (POST /api/model-suggest). `suggestion` chỉ có khi model hiệu lực là Tự động. */
export interface ModelSuggestInput {
  title: string
  prompt: string
  tags: string[]
  permissionMode: PermissionMode
  projectId?: string
  /** Model đang chọn ở form ('' = kế thừa) */
  model?: string
}
export interface ModelSuggestResult {
  effective: { value?: string; level: 'task' | 'project' | 'settings' | 'none' }
  suggestion?: { model: 'haiku' | 'sonnet' | 'opus'; score: number; reasons: string[] }
}
export const fetchModelSuggest = (input: ModelSuggestInput) => api<ModelSuggestResult>('POST', '/model-suggest', input)

export const fetchDepSuggestions = (input: { projectId: string; title: string; prompt: string; taskId?: number; dependsOn: number[] }) =>
  api<DepSuggestion[]>('POST', '/tasks/dep-suggest', input)

export async function retryTask(id: number) {
  if (await act(() => api('POST', `/tasks/${id}/retry`))) toast({ kind: 'info', title: tr('Đã đưa #{id} vào hàng đợi chạy lại', { id }) })
}

/** Tiếp tục task bị tạm dừng / lỗi / hết giới hạn sử dụng: chạy tiếp phiên Claude cũ trên worktree đang dở. */
export async function resumeTask(id: number) {
  const r = await act(() => api<{ started: boolean }>('POST', `/tasks/${id}/resume`), tr('Không tiếp tục được task'))
  if (r)
    toast(
      r.started
        ? { kind: 'info', title: tr('Đang tiếp tục #{id}', { id }) }
        : { kind: 'info', title: tr('Đã đưa #{id} vào hàng đợi tiếp tục', { id }), body: tr('Đang hết slot chạy, task sẽ chạy tiếp khi tới lượt.') },
    )
}

// Review (PLAN 2.10). Lỗi (conflict, repo chính chưa sạch...) hiện toast; server đồng thời ghi
// `reviewWarning` lên task và broadcast nên banner cảnh báo trong tab Review cũng cập nhật.

type ReviewResult = { task: Task; review: ReviewAction; queued?: boolean }

function applyReview(r: ReviewResult) {
  onMessage({ type: 'review', review: r.review })
  onMessage({ type: 'task', task: r.task })
}

/** Chấp nhận output: task Done, không merge (output giữ nguyên trong thư mục project hoặc nhánh task ở local). */
export async function approveTask(id: number): Promise<boolean> {
  const r = await act(() => api<ReviewResult>('POST', `/tasks/${id}/review`, { action: 'approve' }), tr('Không duyệt được'))
  if (!r) return false
  applyReview(r)
  const body = r.task.branch ? `${r.task.title} · ${tr('output ở nhánh {branch}', { branch: r.task.branch })}` : r.task.title
  toast({ kind: 'success', title: tr('Đã chấp nhận output #{id}', { id }), body })
  return true
}

/** Tuỳ chọn (mode worktree): chấp nhận và merge nhánh task vào nhánh chính. */
export async function mergeTask(id: number): Promise<boolean> {
  const r = await act(() => api<ReviewResult>('POST', `/tasks/${id}/review`, { action: 'merge' }), tr('Không merge được'))
  if (!r) return false
  applyReview(r)
  const main = state.projects.find((p) => p.id === r.task.projectId)?.mainBranch
  toast({ kind: 'success', title: main ? tr('Đã merge #{id} vào {main}', { id, main }) : tr('Đã merge #{id}', { id }), body: r.task.title })
  return true
}

/**
 * FR-103 "Duyệt và thực hiện": gửi kế hoạch (có thể đã sửa; bỏ trống = giữ nguyên kết quả lượt Kế hoạch).
 * Task sang Queued ở giai đoạn Thực hiện.
 */
export async function approvePlan(id: number, plan?: string): Promise<boolean> {
  const r = await act(() => api<ReviewResult>('POST', `/tasks/${id}/review`, { action: 'approve_plan', plan }), tr('Không duyệt được kế hoạch'))
  if (!r) return false
  applyReview(r)
  toast({ kind: 'success', title: tr('Đã duyệt kế hoạch #{id}', { id }), body: tr('Agent sẽ bắt đầu làm theo kế hoạch khi tới lượt.') })
  return true
}

// ---------------------------------------------------------------- mở trong Claude Code (SPEC-PLAN-HANDOFF Phần B)

export interface HandoffStart {
  requestId: string
  command: { file: string; args: string[]; cwd: string; display: string }
  warning?: string
}

/**
 * FR-110..112: khoá task và yêu cầu mở phiên tương tác. `via: 'extension'`: extension VS Code tự mở terminal;
 * `'copy'`: trả lệnh để người dùng tự chạy. Task đang chạy / trong hàng đợi trả `'needs_stop'` (hỏi xác nhận rồi gọi lại với stop).
 */
export async function startHandoff(id: number, via: 'extension' | 'copy', stop = false): Promise<HandoffStart | 'needs_stop' | null> {
  try {
    return await api<HandoffStart>('POST', `/tasks/${id}/handoff`, { via, stop })
  } catch (e) {
    if (e instanceof ApiError && e.code === 'NEEDS_STOP') return 'needs_stop'
    toast({ kind: 'error', title: tr('Không mở được trong Claude Code'), body: (e as Error).message })
    return null
  }
}

/** FR-114b "Đưa về Review": mở khoá, ghi nhận thay đổi làm tay, task về Review. */
export async function endHandoff(id: number): Promise<boolean> {
  const t = await act(() => api<Task>('POST', `/tasks/${id}/handoff/end`, {}), tr('Không đưa task về Review được'))
  if (!t) return false
  onMessage({ type: 'task', task: t })
  return true
}

export async function requestChanges(id: number, feedback: string, comments: ReviewComment[] = []): Promise<boolean> {
  const r = await act(
    () => api<ReviewResult>('POST', `/tasks/${id}/review`, { action: 'request_changes', feedback, comments }),
    tr('Không gửi được feedback'),
  )
  if (!r) return false
  applyReview(r)
  if (r.queued) toast({ kind: 'info', title: tr('Đã gửi feedback cho #{id}', { id }), body: tr('Đang hết slot chạy, Claude sẽ sửa khi tới lượt.') })
  return true
}

/** Nội dung hiện tại của file trong worktree (Preview Markdown khi review). `null` nếu lỗi (đã báo toast). */
/** Kiểm tra trước khi Merge (tuỳ chọn). Lỗi mạng thì trả null (giao diện hiện "chưa kiểm tra được"). */
export async function fetchMergeCheck(id: number): Promise<MergeCheck | null> {
  try {
    return await api<MergeCheck>('GET', `/tasks/${id}/merge-check`)
  } catch {
    return null
  }
}

export async function fetchTaskFile(id: number, path: string): Promise<string | null> {
  const r = await act(() => api<{ content: string }>('GET', `/tasks/${id}/file?${new URLSearchParams({ path })}`), tr('Không đọc được {path}', { path }))
  return r ? r.content : null
}

/**
 * Link xem trước trang HTML của task (bản trên nhánh task hoặc nhánh chính). Trang chạy trên cổng xem trước
 * riêng (origin khác Task Board), cùng hostname đang dùng để mở giao diện (localhost hoặc IP Tailscale).
 */
export async function createPreviewLink(id: number, path: string, side: 'old' | 'new'): Promise<string> {
  const r = await api<{ token: string; port: number }>('POST', `/tasks/${id}/preview`, { side })
  const encoded = path.split('/').map(encodeURIComponent).join('/')
  return `${location.protocol}//${location.hostname}:${r.port}/p/${r.token}/${encoded}`
}

/** Lưu file Markdown đã sửa khi review: server ghi vào worktree, commit trên nhánh task và trả diff mới. */
export async function saveTaskFile(id: number, path: string, content: string): Promise<boolean> {
  const r = await act(() => api<{ committed: boolean; files: FileDiff[] }>('PUT', `/tasks/${id}/file`, { path, content }), tr('Không lưu được {path}', { path }))
  if (!r) return false
  set((s) => ({ diffs: { ...s.diffs, [id]: r.files } }))
  toast({ kind: 'success', title: r.committed ? tr('Đã lưu {path}', { path }) : tr('{path} không có thay đổi', { path }) })
  return true
}

export async function rejectTask(id: number): Promise<boolean> {
  const r = await act(() => api<ReviewResult>('POST', `/tasks/${id}/review`, { action: 'reject' }), tr('Không reject được'))
  if (!r) return false
  // task chuyển Failed ("Bị từ chối khi review") → đã có toast từ notifyTransition
  applyReview(r)
  return true
}

export async function decidePermission(reqId: string, decision: 'allow' | 'deny' | 'always' | 'timeout', reason?: string) {
  const body = decision === 'deny' && reason?.trim() ? { decision, reason: reason.trim() } : { decision }
  const saved = await act(() => api<PermissionRequest>('POST', `/permissions/${reqId}`, body), tr('Không gửi được quyết định'))
  // Cập nhật ngay, không chờ WS (các tab khác nhận qua broadcast 'permission')
  if (saved) onMessage({ type: 'permission', permission: saved })
  return saved
}

/** FR-40: trả lời câu hỏi AskUserQuestion của Claude (khoá là nguyên văn câu hỏi). */
export async function answerQuestion(reqId: string, answers: Answers) {
  const saved = await act(() => api<PermissionRequest>('POST', `/permissions/${reqId}/answer`, { answers }), tr('Không gửi được câu trả lời'))
  if (saved) onMessage({ type: 'permission', permission: saved })
  return saved
}

/** FR-46: duyệt một lần nhiều yêu cầu giống hệt nhau. Từng yêu cầu đã chốt được server broadcast qua WS. */
export async function decidePermissionsBatch(ids: string[], decision: 'allow' | 'deny', reason?: string) {
  const body = decision === 'deny' && reason?.trim() ? { ids, decision, reason: reason.trim() } : { ids, decision }
  const r = await act(() => api<{ decided: number; skipped: number }>('POST', '/permissions/batch', body), tr('Không gửi được quyết định'))
  if (r)
    toast({
      kind: 'success',
      title: decision === 'allow' ? tr('Đã cho phép {n} yêu cầu', { n: r.decided }) : tr('Đã từ chối {n} yêu cầu', { n: r.decided }),
      body: r.skipped ? tr('{n} yêu cầu đã được xử lý trước đó nên bỏ qua.', { n: r.skipped }) : undefined,
    })
  return r
}

/** Trả về thông báo lỗi (để hiện trong form) hoặc null nếu thành công. */
/** Thêm/sửa project. Trả về thông báo lỗi để hiện trong form, hoặc null nếu thành công (`onSaved` nhận project đã lưu). */
export async function saveProject(
  p: Project,
  onSaved?: (saved: Project) => void,
  /** FR-48: số task sẽ đổi theo mức quyền mới (lấy từ previewPermissionSync); có thì server áp dụng cho các task đó. */
  syncTasks?: number,
): Promise<string | null> {
  try {
    const saved = await api<Project>('POST', '/projects', syncTasks ? { ...p, syncTaskPermissions: true } : p)
    set((s) => ({ projects: upsert(s.projects, saved) }))
    onSaved?.(saved)
    toast({
      kind: 'success',
      title: tr('Đã lưu project {name}', { name: saved.name }),
      body: syncTasks ? tr('Đã đổi mức quyền cho {n} task chưa chạy.', { n: syncTasks }) : undefined,
    })
    return null
  } catch (e) {
    return (e as Error).message
  }
}

/** FR-48: các task chưa chạy sẽ đổi theo mức quyền mới của project. Lỗi trả về chuỗi để hiện trong form. */
export async function previewPermissionSync(p: Pick<Project, 'id' | 'permissionMode' | 'defaultAgent'>): Promise<PermissionSyncPlan | string> {
  try {
    return await api<PermissionSyncPlan>('POST', '/projects/permission-sync', {
      id: p.id,
      permissionMode: p.permissionMode,
      defaultAgent: p.defaultAgent ?? '',
    })
  } catch (e) {
    return (e as Error).message
  }
}

export function deleteProject(id: string) {
  return act(() => api('DELETE', `/projects/${id}`), tr('Không xoá được project'))
}

export type TemplateInput = Omit<PromptTemplate, 'id'> & { id?: string }

/** Thêm (không có id) hoặc sửa template. Trả về thông báo lỗi để hiện trong form, hoặc null nếu thành công. */
export async function saveTemplate(t: TemplateInput): Promise<string | null> {
  try {
    const saved = t.id ? await api<PromptTemplate>('PUT', `/templates/${t.id}`, t) : await api<PromptTemplate>('POST', '/templates', t)
    set((s) => ({ templates: upsert(s.templates, saved) }))
    toast({ kind: 'success', title: tr('Đã lưu template {name}', { name: saved.name }) })
    return null
  } catch (e) {
    return (e as Error).message
  }
}

export async function deleteTemplate(id: string) {
  if (await act(() => api('DELETE', `/templates/${id}`), tr('Không xoá được template'))) {
    set((s) => ({ templates: s.templates.filter((t) => t.id !== id) }))
  }
}

// ------------------------------------------------------------ lên lịch theo cron (PLAN 4.6)

export type ScheduleInput = Pick<Schedule, 'cron' | 'projectId' | 'title' | 'prompt' | 'priority' | 'enabled'> & { id?: string }

/** Thêm (không có id) hoặc sửa lịch. Trả về thông báo lỗi để hiện trong form, hoặc null nếu thành công. */
export async function saveSchedule(input: ScheduleInput): Promise<string | null> {
  try {
    const saved = input.id ? await api<Schedule>('PUT', `/schedules/${input.id}`, input) : await api<Schedule>('POST', '/schedules', input)
    set((s) => ({ schedules: upsert(s.schedules, saved) }))
    toast({ kind: 'success', title: tr('Đã lưu lịch'), body: saved.title })
    return null
  } catch (e) {
    return (e as Error).message
  }
}

export async function setScheduleEnabled(id: string, enabled: boolean) {
  const saved = await act(() => api<Schedule>('PUT', `/schedules/${id}`, { enabled }), tr('Không lưu được lịch'))
  if (saved) set((s) => ({ schedules: upsert(s.schedules, saved) }))
}

export async function deleteSchedule(id: string) {
  if (await act(() => api('DELETE', `/schedules/${id}`), tr('Không xoá được lịch'))) set((s) => ({ schedules: s.schedules.filter((x) => x.id !== id) }))
}

/** Lịch sử task đã tạo của một lịch (mới nhất trước). */
export const fetchScheduleRuns = (id: string) => api<ScheduleRun[]>('GET', `/schedules/${id}/runs`)

/** Xem trước các lần chạy kế tiếp; ném lỗi (tiếng Việt) nếu biểu thức sai. */
export async function previewCron(cron: string): Promise<number[]> {
  return (await api<{ next: number[] }>('GET', `/schedules/preview?${new URLSearchParams({ cron })}`)).next
}

const scheduleRunListeners = new Set<(r: ScheduleRun) => void>()
/** Nghe lịch sử mới (realtime) khi đang mở danh sách lịch sử. */
export function onScheduleRun(fn: (r: ScheduleRun) => void) {
  scheduleRunListeners.add(fn)
  return () => {
    scheduleRunListeners.delete(fn)
  }
}

// ------------------------------------------------------------ gợi ý rule allowlist (FR-44, PLAN P7-02)

export const fetchRuleSuggestions = (projectId: string) =>
  api<RuleSuggestion[]>('GET', `/projects/${encodeURIComponent(projectId)}/rule-suggestions`)

/** Bỏ qua một gợi ý; trả danh sách gợi ý mới (undefined nếu lỗi, đã có toast). */
export const dismissRuleSuggestion = (projectId: string, rule: string) =>
  act(() => api<RuleSuggestion[]>('POST', `/projects/${encodeURIComponent(projectId)}/rule-suggestions/dismiss`, { rule }), tr('Không bỏ qua được gợi ý'))

const ruleSuggestionListeners = new Set<(projectId: string, list: RuleSuggestion[]) => void>()
/** Nghe gợi ý mới (realtime) của các project. */
export function onRuleSuggestions(fn: (projectId: string, list: RuleSuggestion[]) => void) {
  ruleSuggestionListeners.add(fn)
  return () => {
    ruleSuggestionListeners.delete(fn)
  }
}

/** Bộ rule allowlist có sẵn (PLAN P7-01). */
export const fetchPermissionPresets = () => api<PermissionPreset[]>('GET', '/permission-presets')

/** Thống kê theo ngày/project (PLAN 4.4). Ngày được chia theo múi giờ của trình duyệt. */
export function fetchStats(days: StatsRange, projectId?: string): Promise<Stats> {
  const q = new URLSearchParams({ days: String(days), tz: String(new Date().getTimezoneOffset()) })
  if (projectId) q.set('projectId', projectId)
  return api<Stats>('GET', `/stats?${q}`)
}

/** SPEC-MULTI-AGENT FR-92: dò lại CLI của các agent (người dùng vừa cài / đăng nhập). */
export async function refreshAgents() {
  const agents = await act(() => api<AgentInfo[]>('GET', '/agents?refresh=1'), tr('Không kiểm tra được các agent'))
  if (agents) set(() => ({ agents }))
}

export function updateSettings(patch: Partial<Omit<Settings, 'telegram'>>) {
  // cập nhật ngay cho mượt
  set((s) => ({ settings: { ...s.settings, ...patch } }))
  // Giá trị đã chuẩn hoá (giới hạn min/max) quay về qua WS 'settings' cho mọi tab
  return act(() => api<Settings>('PUT', '/settings', patch), tr('Không lưu được cài đặt'))
}

/** Lưu cấu hình Telegram (FR-51). Trả về thông báo lỗi hoặc null khi thành công. */
export async function saveTelegram(input: TelegramSettingsInput): Promise<string | null> {
  try {
    const saved = await api<Settings>('PUT', '/settings', { telegram: input })
    set(() => ({ settings: saved }))
    return null
  } catch (e) {
    return (e as Error).message
  }
}

/** Gửi tin nhắn thử bằng giá trị đang nhập (token bỏ trống thì dùng token đã lưu). */
export async function testTelegram(input: TelegramSettingsInput): Promise<string | null> {
  try {
    await api('POST', '/settings/telegram/test', { botToken: input.botToken || undefined, chatId: input.chatId, appUrl: input.appUrl })
    return null
  } catch (e) {
    return (e as Error).message
  }
}

/** Lưu chế độ xác thực Claude / API key. Trả về thông báo lỗi hoặc null khi thành công. */
export async function saveClaudeAuth(input: ClaudeAuthInput): Promise<string | null> {
  try {
    const saved = await api<Settings>('PUT', '/settings', { auth: input })
    set(() => ({ settings: saved }))
    return null
  } catch (e) {
    return (e as Error).message
  }
}

// Bảng điều khiển demo chỉ có ở bản giả lập
export function setDemo(_patch: Partial<DemoFlags>) {}
export function resetDemo(_mode: 'seed' | 'empty' | 'many') {}
