// SQLite (node:sqlite có sẵn trong Node 24), schema theo SPEC Mục 5.2.
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type {
  Attachment,
  AgentId,
  Goal,
  GoalPlan,
  GoalPlanDoc,
  GoalProposal,
  GoalStatus,
  LogEvent,
  LogEventInput,
  PlanMode,
  PlanPhase,
  Project,
  PromptTemplate,
  ReviewAction,
  ReviewComment,
  Run,
  Schedule,
  ScheduleRun,
  Settings,
  Task,
  TaskStatus,
  TestOutput,
  TestRun,
  TestStatus,
} from './types.ts'
import { DEFAULT_TEMPLATES } from './templates.ts'
import { migrateCumulative } from './runCost.ts'
import { DEFAULT_TELEGRAM } from './telegram.ts'
import { decryptSecret, encryptSecret, loadOrCreateKey } from './secretBox.ts'
import { defaultAuthMode, effectiveApiKey, publicAuth } from './claudeAuth.ts'
import { DEFAULT_AGENT, DEFAULT_FAILOVER, parseAgent, parseChain } from '../../web/src/lib/agent.ts'

export const DATA_DIR = process.env.TASKBOARD_DATA ?? join(import.meta.dirname, '..', '..', 'data')
mkdirSync(DATA_DIR, { recursive: true })

export const db = new DatabaseSync(process.env.TASKBOARD_DB ?? join(DATA_DIR, 'taskboard.db'))
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')

db.exec(`
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo_path TEXT NOT NULL,
  main_branch TEXT NOT NULL DEFAULT 'main',
  permission_mode TEXT NOT NULL DEFAULT 'acceptEdits',
  allowed_tools TEXT NOT NULL DEFAULT '[]',
  max_parallel INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'normal',
  permission_mode TEXT NOT NULL DEFAULT 'acceptEdits',
  tags TEXT NOT NULL DEFAULT '[]',
  branch TEXT,
  worktree_path TEXT,
  session_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  fail_reason TEXT,
  review_warning TEXT
);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  feedback TEXT,
  session_id TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  exit_code INTEGER,
  num_turns INTEGER,
  cost_usd REAL,
  summary TEXT
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_run ON events(run_id);
CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  feedback TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reviews_task ON reviews(task_id);
CREATE TABLE IF NOT EXISTS permission_requests (
  id TEXT PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  tool TEXT NOT NULL,
  input_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  timeout_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_permission_requests_status ON permission_requests(status);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`)

// Bảng templates: tạo lần đầu thì nạp sẵn template mặc định (xoá rồi sẽ không tự thêm lại).
const hasTemplatesTable = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'templates'").get()
db.exec(`
CREATE TABLE IF NOT EXISTS templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
`)

// PLAN 2.5: feedback "Yêu cầu sửa" chờ chạy khi hết slot. Lưu trên task (cột riêng) cho đơn giản:
// pump() thấy cột này thì chạy resume với feedback rồi xoá cột; không cần tạo run "treo" chưa chạy.
const taskCols = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]
if (!taskCols.some((c) => c.name === 'pending_feedback')) db.exec('ALTER TABLE tasks ADD COLUMN pending_feedback TEXT')
// Rate limit (PLAN > Rủi ro chung): task tự đưa lại hàng đợi chỉ chạy từ not_before; đếm số lần đã tự thử lại.
if (!taskCols.some((c) => c.name === 'not_before')) db.exec('ALTER TABLE tasks ADD COLUMN not_before INTEGER')
if (!taskCols.some((c) => c.name === 'rate_limit_retries'))
  db.exec('ALTER TABLE tasks ADD COLUMN rate_limit_retries INTEGER NOT NULL DEFAULT 0')
// Resume: task Queued chờ chạy tiếp phiên cũ (Tiếp tục khi hết slot, hoặc tự đưa lại hàng đợi do giới hạn sử dụng).
// Mode direct: snapshot thư mục project trước run đầu tiên (git tree hash trong kho snapshot riêng).
if (!taskCols.some((c) => c.name === 'base_ref')) db.exec('ALTER TABLE tasks ADD COLUMN base_ref TEXT')
if (!taskCols.some((c) => c.name === 'head_ref')) db.exec('ALTER TABLE tasks ADD COLUMN head_ref TEXT')
if (!taskCols.some((c) => c.name === 'resume_next')) db.exec('ALTER TABLE tasks ADD COLUMN resume_next INTEGER NOT NULL DEFAULT 0')

// G3: nhận xét theo file/dòng gửi kèm "Request changes" (JSON ReviewComment[]).
const reviewCols = db.prepare('PRAGMA table_info(reviews)').all() as { name: string }[]
if (!reviewCols.some((c) => c.name === 'comments')) db.exec('ALTER TABLE reviews ADD COLUMN comments TEXT')

// FR-34: lệnh test của project (DB cũ chưa có cột) và lần chạy test gần nhất của mỗi task.
const projectCols = db.prepare('PRAGMA table_info(projects)').all() as { name: string }[]
// Cách giao output. Project cũ giữ worktree (task đang dở có worktree); project mới mặc định direct.
if (!projectCols.some((c) => c.name === 'delivery_mode'))
  db.exec("ALTER TABLE projects ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'worktree'")
if (!projectCols.some((c) => c.name === 'test_command')) db.exec('ALTER TABLE projects ADD COLUMN test_command TEXT')
db.exec(`
CREATE TABLE IF NOT EXISTS test_runs (
  task_id INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  command TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  exit_code INTEGER,
  error TEXT,
  output TEXT NOT NULL DEFAULT '',
  output_end INTEGER NOT NULL DEFAULT 0
);
`)

// P5-01: model thực tế và chi phí theo model của từng run (D8). model_source/model_reason dùng từ P5-03/P5-04.
const runCols = db.prepare('PRAGMA table_info(runs)').all() as { name: string }[]
for (const [col, type] of [
  ['model', 'TEXT'],
  ['model_usage', 'TEXT'],
  ['model_source', 'TEXT'],
  ['model_reason', 'TEXT'],
  ['context_tokens', 'INTEGER'],
  // P5-03: giá trị đã truyền vào `--model` (alias/ID); run resume/continue dùng lại (D3).
  ['requested_model', 'TEXT'],
  // P5-06: 'claude' | 'stopped' | 'rate_limit' | 'infra' — Retry chỉ tự nâng model khi run trước lỗi do Claude (D6).
  ['fail_kind', 'TEXT'],
  // SPEC-MULTI-AGENT FR-95: agent đã chạy run này. NULL = run cũ (Claude).
  ['agent', 'TEXT'],
  // SPEC-PLAN-HANDOFF FR-105: giai đoạn của lượt chạy ('plan' | 'execute'), NULL = task làm luôn.
  ['phase', 'TEXT'],
] as const)
  if (!runCols.some((c) => c.name === col)) db.exec(`ALTER TABLE runs ADD COLUMN ${col} ${type}`)
// PLAN P5 vấn đề 5: số cộng dồn của phiên CLI báo; cost_usd/model_usage là của riêng run (runCost.ts).
// Thêm cột lần đầu thì chuyển dữ liệu cũ (đang lưu số cộng dồn) sang số của riêng từng run.
if (!runCols.some((c) => c.name === 'session_cost_usd')) {
  db.exec('ALTER TABLE runs ADD COLUMN session_cost_usd REAL')
  db.exec('ALTER TABLE runs ADD COLUMN session_model_usage TEXT')
  const rows = db.prepare('SELECT id, session_id, started_at, cost_usd, model_usage FROM runs WHERE session_id IS NOT NULL').all() as Row[]
  const fixes = migrateCumulative(
    rows.map((r) => ({
      id: r.id as string,
      sessionId: r.session_id as string,
      startedAt: r.started_at as number,
      costUsd: (r.cost_usd as number | null) ?? undefined,
      modelUsage: parseModelUsage(r.model_usage),
    })),
  )
  const upd = db.prepare('UPDATE runs SET cost_usd = ?, model_usage = ?, session_cost_usd = ?, session_model_usage = ? WHERE id = ?')
  for (const f of fixes)
    upd.run(f.cost ?? null, f.usage ? JSON.stringify(f.usage) : null, f.sessionCost ?? null, f.sessionUsage ? JSON.stringify(f.sessionUsage) : null, f.id)
}
// P5-03: cấu hình model 3 tầng (D2). NULL/'' = kế thừa tầng dưới.
if (!taskCols.some((c) => c.name === 'model')) db.exec('ALTER TABLE tasks ADD COLUMN model TEXT')
if (!projectCols.some((c) => c.name === 'default_model')) db.exec('ALTER TABLE projects ADD COLUMN default_model TEXT')
// SPEC-MULTI-AGENT FR-91: agent 3 tầng. NULL = kế thừa tầng dưới.
if (!taskCols.some((c) => c.name === 'agent')) db.exec('ALTER TABLE tasks ADD COLUMN agent TEXT')
if (!projectCols.some((c) => c.name === 'default_agent')) db.exec('ALTER TABLE projects ADD COLUMN default_agent TEXT')
// FR-99: failover theo project ('inherit' | 'custom' | 'off', NULL = inherit) + chuỗi riêng (JSON), và agent dự phòng đang dùng của task.
if (!projectCols.some((c) => c.name === 'failover_mode')) db.exec('ALTER TABLE projects ADD COLUMN failover_mode TEXT')
if (!projectCols.some((c) => c.name === 'failover_chain')) db.exec('ALTER TABLE projects ADD COLUMN failover_chain TEXT')
if (!taskCols.some((c) => c.name === 'active_agent')) db.exec('ALTER TABLE tasks ADD COLUMN active_agent TEXT')
// Template gợi ý agent (NULL = theo project/hệ thống).
const templateCols = db.prepare('PRAGMA table_info(templates)').all() as { name: string }[]
if (!templateCols.some((c) => c.name === 'agent')) db.exec('ALTER TABLE templates ADD COLUMN agent TEXT')
// P9-08: cách làm gợi ý của template ('first' | 'only'; NULL = theo project).
if (!templateCols.some((c) => c.name === 'plan_mode')) db.exec('ALTER TABLE templates ADD COLUMN plan_mode TEXT')
// P5-05: model gợi ý của template (NULL = theo project/hệ thống).
if (!templateCols.some((c) => c.name === 'model')) db.exec('ALTER TABLE templates ADD COLUMN model TEXT')
// P6 (B1): budget tháng theo project (NULL = không giới hạn) và hành động khi vượt.
if (!projectCols.some((c) => c.name === 'monthly_budget_usd')) db.exec('ALTER TABLE projects ADD COLUMN monthly_budget_usd REAL')
if (!projectCols.some((c) => c.name === 'budget_action'))
  db.exec("ALTER TABLE projects ADD COLUMN budget_action TEXT NOT NULL DEFAULT 'warn'")
// Giới hạn chi phí mỗi lần chạy (`--max-budget-usd`).
if (!taskCols.some((c) => c.name === 'max_cost_usd')) db.exec('ALTER TABLE tasks ADD COLUMN max_cost_usd REAL')
// FR-49: phạm vi ghi của task (JSON mảng mẫu đường dẫn), NULL = không giới hạn
if (!taskCols.some((c) => c.name === 'write_scope')) db.exec('ALTER TABLE tasks ADD COLUMN write_scope TEXT')
// FR-64: file không phải của task trong diff mode Ghi thẳng (JSON mảng đường dẫn), NULL = không có
if (!taskCols.some((c) => c.name === 'foreign_files')) db.exec('ALTER TABLE tasks ADD COLUMN foreign_files TEXT')
// F1: tệp đính kèm của task (JSON mảng {name, size, type, addedAt}); file nằm ở data/attachments/<taskId>/
if (!taskCols.some((c) => c.name === 'attachments')) db.exec('ALTER TABLE tasks ADD COLUMN attachments TEXT')
// SPEC-PLAN-HANDOFF FR-100: duyệt kế hoạch trước khi làm. plan_mode 'none' | 'first' | 'only'; plan_phase 'plan' | 'execute'.
if (!taskCols.some((c) => c.name === 'plan_mode')) db.exec("ALTER TABLE tasks ADD COLUMN plan_mode TEXT NOT NULL DEFAULT 'none'")
if (!taskCols.some((c) => c.name === 'plan_phase')) db.exec('ALTER TABLE tasks ADD COLUMN plan_phase TEXT')
if (!taskCols.some((c) => c.name === 'approved_plan')) db.exec('ALTER TABLE tasks ADD COLUMN approved_plan TEXT')
if (!projectCols.some((c) => c.name === 'default_plan_mode'))
  db.exec("ALTER TABLE projects ADD COLUMN default_plan_mode TEXT NOT NULL DEFAULT 'none'")
// SPEC-PLAN-HANDOFF A5: mức quyền `plan` cũ chuyển thành planMode 'only' (chạy một lần, sau đó không còn dữ liệu 'plan').
//   Project 'plan' → mặc định "Chỉ kế hoạch", mức quyền về Manual (chặt nhất).
//   Task 'plan' → planMode 'only', mức quyền theo project. Task đã chạy (không ở Backlog/Queued) đang ở giai đoạn Kế hoạch.
// Không task nào bị nới quyền: lượt Kế hoạch luôn chạy mode plan bất kể mức quyền (AC-49).
export function migrateLegacyPlan() {
  db.exec(`
UPDATE projects SET default_plan_mode = 'only', permission_mode = 'manual' WHERE permission_mode = 'plan';
UPDATE tasks SET plan_mode = 'only',
  plan_phase = CASE WHEN status IN ('backlog', 'queued') THEN NULL ELSE 'plan' END,
  permission_mode = COALESCE((SELECT p.permission_mode FROM projects p WHERE p.id = tasks.project_id), 'manual')
WHERE permission_mode = 'plan';
`)
}
migrateLegacyPlan()
// P7-05 (FR-46): lý do người dùng nhập khi Từ chối, gửi kèm message deny cho Claude.
const permCols = db.prepare('PRAGMA table_info(permission_requests)').all() as { name: string }[]
if (!permCols.some((c) => c.name === 'deny_reason')) db.exec('ALTER TABLE permission_requests ADD COLUMN deny_reason TEXT')
// FR-40: đáp án (JSON) cho câu hỏi AskUserQuestion, trả về Claude qua updatedInput.answers.
if (!permCols.some((c) => c.name === 'answers_json')) db.exec('ALTER TABLE permission_requests ADD COLUMN answers_json TEXT')
// C-02 (FR-08): phụ thuộc giữa task. Xoá task nào thì liên kết của nó tự mất.
db.exec(`
CREATE TABLE IF NOT EXISTS task_deps (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, depends_on_id)
);
CREATE INDEX IF NOT EXISTS idx_task_deps_on ON task_deps(depends_on_id);
`)

// PLAN 4.6: lịch tạo task theo cron và lịch sử task đã tạo (task bị xoá thì giữ lịch sử, task_id = NULL).
db.exec(`
CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  cron TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'normal',
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at INTEGER,
  last_run_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS schedule_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  scheduled_for INTEGER NOT NULL,
  fired_at INTEGER NOT NULL,
  catch_up INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_schedule_runs_schedule ON schedule_runs(schedule_id);
`)

// SPEC-ENGINE P11: Mục tiêu và bản kế hoạch của Planner. Xoá Mục tiêu thì task vẫn còn (goal_id = NULL).
db.exec(`
CREATE TABLE IF NOT EXISTS goals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  idea TEXT NOT NULL,
  criteria TEXT NOT NULL DEFAULT '[]',
  autonomy TEXT NOT NULL DEFAULT 'L1',
  status TEXT NOT NULL,
  status_reason TEXT,
  budget_usd REAL,
  max_tasks INTEGER NOT NULL DEFAULT 20,
  planner_model TEXT,
  round INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS goal_plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  goal_id INTEGER NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  round INTEGER NOT NULL,
  planner_task_id INTEGER NOT NULL,
  run_id TEXT NOT NULL UNIQUE,
  raw TEXT NOT NULL,
  plan TEXT,
  errors TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'draft',
  approved TEXT,
  created_at INTEGER NOT NULL,
  approved_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_goal_plans_goal ON goal_plans(goal_id);
CREATE TABLE IF NOT EXISTS goal_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  goal_id INTEGER NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  task_id INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  tasks TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  reject_reason TEXT,
  auto_rejected INTEGER NOT NULL DEFAULT 0,
  created_task_ids TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_goal_proposals_goal ON goal_proposals(goal_id);
`)
{
  const cols = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]
  for (const [col, type] of [
    ['goal_id', 'INTEGER REFERENCES goals(id) ON DELETE SET NULL'],
    ['goal_role', 'TEXT'],
    ['goal_round', 'INTEGER'],
    ['plan_code', 'TEXT'],
    ['covers', 'TEXT'],
    ['parent_task_id', 'INTEGER'],
    ['goal_merge_retried', 'INTEGER NOT NULL DEFAULT 0'],
  ] as const)
    if (!cols.some((c) => c.name === col)) db.exec(`ALTER TABLE tasks ADD COLUMN ${col} ${type}`)
  // P12-05 (FR-160, FR-162): tạm dừng Mục tiêu
  const gcols = db.prepare('PRAGMA table_info(goals)').all() as { name: string }[]
  for (const [col, type] of [
    ['paused_by', 'TEXT'],
    ['paused_from', 'TEXT'],
    ['resumed_at', 'INTEGER'],
    ['branch', 'TEXT'],
  ] as const)
    if (!gcols.some((c) => c.name === col)) db.exec(`ALTER TABLE goals ADD COLUMN ${col} ${type}`)
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_goal ON tasks(goal_id)')
}

// ---------------------------------------------------------------- mapping

type Row = Record<string, unknown>

const toProject = (r: Row): Project => ({
  id: r.id as string,
  name: r.name as string,
  repoPath: r.repo_path as string,
  mainBranch: r.main_branch as string,
  permissionMode: r.permission_mode as Project['permissionMode'],
  allowedTools: JSON.parse(r.allowed_tools as string),
  maxParallel: r.max_parallel as number,
  testCommand: (r.test_command as string | null) || undefined,
  defaultModel: (r.default_model as string | null) || undefined,
  defaultAgent: parseAgent(r.default_agent) || undefined,
  failoverMode: r.failover_mode === 'custom' || r.failover_mode === 'off' ? r.failover_mode : undefined,
  failoverChain: optChain(r.failover_chain),
  monthlyBudgetUsd: (r.monthly_budget_usd as number | null) ?? undefined,
  budgetAction: r.budget_action === 'pause' ? 'pause' : 'warn',
  deliveryMode: r.delivery_mode === 'direct' ? 'direct' : 'worktree',
  defaultPlanMode: planModeOf(r.default_plan_mode),
})

/** plan_mode lưu DB → PlanMode; 'none' / lạ → undefined (= làm luôn). */
const planModeOf = (v: unknown): PlanMode | undefined => (v === 'first' || v === 'only' ? v : undefined)
const planPhaseOf = (v: unknown): PlanPhase | undefined => (v === 'plan' || v === 'execute' ? v : undefined)

const opt = <T>(v: unknown) => (v === null ? undefined : (v as T))

/** Chuỗi dự phòng lưu dạng JSON; hỏng / rỗng → undefined. */
function optChain(v: unknown): AgentId[] | undefined {
  if (typeof v !== 'string' || !v) return undefined
  try {
    const chain = parseChain(JSON.parse(v))
    return chain?.length ? chain : undefined
  } catch {
    return undefined
  }
}

const toTask = (r: Row): Task => ({
  id: r.id as number,
  projectId: r.project_id as string,
  title: r.title as string,
  prompt: r.prompt as string,
  status: r.status as TaskStatus,
  priority: r.priority as Task['priority'],
  permissionMode: r.permission_mode as Task['permissionMode'],
  tags: JSON.parse(r.tags as string),
  branch: opt(r.branch),
  worktreePath: opt(r.worktree_path),
  baseRef: opt(r.base_ref),
  headRef: opt(r.head_ref),
  sessionId: opt(r.session_id),
  createdAt: r.created_at as number,
  updatedAt: r.updated_at as number,
  startedAt: opt(r.started_at),
  failReason: opt(r.fail_reason),
  reviewWarning: opt(r.review_warning),
  pendingFeedback: opt(r.pending_feedback),
  notBefore: opt(r.not_before),
  rateLimitRetries: (r.rate_limit_retries as number | null) || undefined,
  resumeNext: r.resume_next ? true : undefined,
  model: (r.model as string | null) || undefined,
  agent: parseAgent(r.agent) || undefined,
  activeAgent: parseAgent(r.active_agent) || undefined,
  maxCostUsd: (r.max_cost_usd as number | null) ?? undefined,
  writeScope: optList(r.write_scope ? (JSON.parse(r.write_scope as string) as string[]) : []),
  foreignFiles: optList(r.foreign_files ? (JSON.parse(r.foreign_files as string) as string[]) : []),
  attachments: optList(r.attachments ? (JSON.parse(r.attachments as string) as Attachment[]) : []),
  planMode: planModeOf(r.plan_mode),
  planPhase: planPhaseOf(r.plan_phase),
  approvedPlan: opt(r.approved_plan),
  dependsOn: optList(depsOf(r.id as number)),
  goalId: (r.goal_id as number | null) ?? undefined,
  goalRole: r.goal_role === 'planner' || r.goal_role === 'worker' ? r.goal_role : undefined,
  goalRound: (r.goal_round as number | null) ?? undefined,
  planCode: (r.plan_code as string | null) || undefined,
  covers: optList(r.covers ? (JSON.parse(r.covers as string) as string[]) : []),
  parentTaskId: (r.parent_task_id as number | null) ?? undefined,
  goalMergeRetried: r.goal_merge_retried ? true : undefined,
})

const optList = <T,>(l: T[]) => (l.length ? l : undefined)

/** Danh sách task mà task này chờ (FR-08), tăng dần theo id. */
function depsOf(taskId: number): number[] {
  return (db.prepare('SELECT depends_on_id FROM task_deps WHERE task_id = ? ORDER BY depends_on_id').all(taskId) as { depends_on_id: number }[]).map(
    (r) => r.depends_on_id,
  )
}

export const taskDeps = {
  of: depsOf,
  /** Các task đang chờ task này. */
  dependents: (taskId: number) =>
    (db.prepare('SELECT task_id FROM task_deps WHERE depends_on_id = ? ORDER BY task_id').all(taskId) as { task_id: number }[]).map((r) => r.task_id),
  /** Thay toàn bộ danh sách chờ của task (đã kiểm tra hợp lệ ở tầng trên). */
  set: (taskId: number, deps: number[]) => inTransaction(() => writeDeps(taskId, deps)),
  /** Như `set` nhưng không mở transaction riêng: gọi bên trong `inTransaction` (import task, FR-01a). */
  write: (taskId: number, deps: number[]) => writeDeps(taskId, deps),
}

function writeDeps(taskId: number, deps: number[]) {
  db.prepare('DELETE FROM task_deps WHERE task_id = ?').run(taskId)
  const ins = db.prepare('INSERT OR IGNORE INTO task_deps (task_id, depends_on_id) VALUES (?, ?)')
  for (const d of deps) ins.run(taskId, d)
}

/** Chạy `fn` trong một transaction: lỗi thì ROLLBACK và ném lại. Không lồng nhau. */
export function inTransaction<T>(fn: () => T): T {
  db.exec('BEGIN')
  try {
    const out = fn()
    db.exec('COMMIT')
    return out
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

const toRun = (r: Row): Run => ({
  id: r.id as string,
  taskId: r.task_id as number,
  kind: r.kind as Run['kind'],
  feedback: opt(r.feedback),
  sessionId: opt(r.session_id),
  startedAt: r.started_at as number,
  endedAt: opt(r.ended_at),
  exitCode: opt(r.exit_code),
  numTurns: opt(r.num_turns),
  costUsd: opt(r.cost_usd),
  summary: opt(r.summary),
  agent: parseAgent(r.agent) || undefined,
  model: opt(r.model),
  modelUsage: parseModelUsage(r.model_usage),
  modelSource: opt(r.model_source),
  modelReason: opt(r.model_reason),
  requestedModel: opt(r.requested_model),
  contextTokens: opt(r.context_tokens),
  failKind: opt(r.fail_kind),
  phase: planPhaseOf(r.phase),
  sessionCostUsd: opt(r.session_cost_usd),
  sessionModelUsage: parseModelUsage(r.session_model_usage),
})

function parseModelUsage(v: unknown): Run['modelUsage'] {
  if (typeof v !== 'string' || !v) return undefined
  try {
    return JSON.parse(v)
  } catch {
    return undefined
  }
}

const usageJson = (u: Run['modelUsage']) => (u ? JSON.stringify(u) : null)

// ---------------------------------------------------------------- projects

export const projects = {
  all: () => (db.prepare('SELECT * FROM projects ORDER BY name').all() as Row[]).map(toProject),
  get: (id: string) => {
    const r = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Row | undefined
    return r && toProject(r)
  },
  upsert: (p: Project) => {
    db.prepare(
      `INSERT INTO projects (id, name, repo_path, main_branch, permission_mode, allowed_tools, max_parallel, test_command, default_model,
         monthly_budget_usd, budget_action, delivery_mode, default_agent, failover_mode, failover_chain, default_plan_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, repo_path=excluded.repo_path, main_branch=excluded.main_branch,
         permission_mode=excluded.permission_mode, allowed_tools=excluded.allowed_tools, max_parallel=excluded.max_parallel,
         test_command=excluded.test_command, default_model=excluded.default_model,
         monthly_budget_usd=excluded.monthly_budget_usd, budget_action=excluded.budget_action,
         delivery_mode=excluded.delivery_mode, default_agent=excluded.default_agent,
         failover_mode=excluded.failover_mode, failover_chain=excluded.failover_chain, default_plan_mode=excluded.default_plan_mode`,
    ).run(
      p.id,
      p.name,
      p.repoPath,
      p.mainBranch,
      p.permissionMode,
      JSON.stringify(p.allowedTools),
      p.maxParallel,
      p.testCommand || null,
      p.defaultModel || null,
      p.monthlyBudgetUsd ?? null,
      p.budgetAction === 'pause' ? 'pause' : 'warn',
      p.deliveryMode === 'direct' ? 'direct' : 'worktree',
      p.defaultAgent || null,
      p.failoverMode && p.failoverMode !== 'inherit' ? p.failoverMode : null,
      p.failoverChain?.length ? JSON.stringify(p.failoverChain) : null,
      p.defaultPlanMode === 'first' || p.defaultPlanMode === 'only' ? p.defaultPlanMode : 'none',
    )
    return projects.get(p.id)!
  },
  remove: (id: string) => db.prepare('DELETE FROM projects WHERE id = ?').run(id),
}

// ---------------------------------------------------------------- tasks

const TASK_COLS: Record<string, string> = {
  projectId: 'project_id',
  title: 'title',
  prompt: 'prompt',
  status: 'status',
  priority: 'priority',
  permissionMode: 'permission_mode',
  tags: 'tags',
  branch: 'branch',
  worktreePath: 'worktree_path',
  baseRef: 'base_ref',
  headRef: 'head_ref',
  sessionId: 'session_id',
  startedAt: 'started_at',
  failReason: 'fail_reason',
  reviewWarning: 'review_warning',
  pendingFeedback: 'pending_feedback',
  notBefore: 'not_before',
  rateLimitRetries: 'rate_limit_retries',
  resumeNext: 'resume_next',
  model: 'model',
  agent: 'agent',
  activeAgent: 'active_agent',
  maxCostUsd: 'max_cost_usd',
  writeScope: 'write_scope',
  foreignFiles: 'foreign_files',
  attachments: 'attachments',
  planMode: 'plan_mode',
  planPhase: 'plan_phase',
  approvedPlan: 'approved_plan',
  goalId: 'goal_id',
  goalRole: 'goal_role',
  goalRound: 'goal_round',
  planCode: 'plan_code',
  covers: 'covers',
  parentTaskId: 'parent_task_id',
  goalMergeRetried: 'goal_merge_retried',
}

/** Cột NOT NULL kiểu cờ: `null`/`false` lưu thành 0. */
const FLAG_COLS = new Set(['resumeNext', 'goalMergeRetried'])

export const tasks = {
  all: () => (db.prepare('SELECT * FROM tasks').all() as Row[]).map(toTask),
  get: (id: number) => {
    const r = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Row | undefined
    return r && toTask(r)
  },
  byStatus: (...st: TaskStatus[]) =>
    (db.prepare(`SELECT * FROM tasks WHERE status IN (${st.map(() => '?').join(',')})`).all(...st) as Row[]).map(toTask),
  create: (
    t: Pick<Task, 'projectId' | 'title' | 'prompt' | 'status' | 'priority' | 'permissionMode' | 'tags'> &
      Pick<Partial<Task>, 'model' | 'maxCostUsd' | 'agent' | 'writeScope' | 'planMode'>,
  ) => {
    const now = Date.now()
    const r = db
      .prepare(
        `INSERT INTO tasks (project_id, title, prompt, status, priority, permission_mode, tags, model, max_cost_usd, agent, write_scope, plan_mode,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        t.projectId,
        t.title,
        t.prompt,
        t.status,
        t.priority,
        t.permissionMode,
        JSON.stringify(t.tags),
        t.model || null,
        t.maxCostUsd ?? null,
        t.agent || null,
        t.writeScope?.length ? JSON.stringify(t.writeScope) : null,
        t.planMode ?? 'none',
        now,
        now,
      )
    return tasks.get(Number(r.lastInsertRowid))!
  },
  /** Cập nhật một phần. Giá trị `null` sẽ xoá cột. */
  patch: (id: number, patch: Partial<Record<keyof typeof TASK_COLS, unknown>>) => {
    const sets: string[] = []
    const vals: (string | number | null)[] = []
    for (const [k, v] of Object.entries(patch)) {
      const col = TASK_COLS[k]
      if (!col) continue
      sets.push(`${col} = ?`)
      if (FLAG_COLS.has(k)) vals.push(v ? 1 : 0)
      else if (k === 'writeScope' || k === 'foreignFiles' || k === 'attachments' || k === 'covers') vals.push(Array.isArray(v) && v.length ? JSON.stringify(v) : null)
      else if (k === 'planMode') vals.push(v === 'first' || v === 'only' ? v : 'none') // cột NOT NULL
      else vals.push(k === 'tags' ? JSON.stringify(v) : v === undefined ? null : (v as string | number | null))
    }
    sets.push('updated_at = ?')
    vals.push(Date.now())
    db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id)
    return tasks.get(id)
  },
  remove: (id: number) => db.prepare('DELETE FROM tasks WHERE id = ?').run(id),
  byGoal: (goalId: number) => (db.prepare('SELECT * FROM tasks WHERE goal_id = ? ORDER BY id').all(goalId) as Row[]).map(toTask),
}

// ---------------------------------------------------------------- Mục tiêu (SPEC-ENGINE P11)

const jsonList = (v: unknown): string[] => {
  if (typeof v !== 'string' || !v) return []
  try {
    const x = JSON.parse(v)
    return Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : []
  } catch {
    return []
  }
}
const jsonDoc = (v: unknown): GoalPlanDoc | undefined => {
  if (typeof v !== 'string' || !v) return undefined
  try {
    return JSON.parse(v) as GoalPlanDoc
  } catch {
    return undefined
  }
}

const toGoal = (r: Row): Goal => ({
  id: r.id as number,
  projectId: r.project_id as string,
  title: r.title as string,
  idea: r.idea as string,
  criteria: jsonList(r.criteria),
  autonomy: r.autonomy === 'L2' || r.autonomy === 'L3' ? r.autonomy : 'L1',
  status: r.status as GoalStatus,
  statusReason: opt(r.status_reason),
  budgetUsd: (r.budget_usd as number | null) ?? undefined,
  maxTasks: r.max_tasks as number,
  plannerModel: (r.planner_model as string | null) || undefined,
  round: r.round as number,
  pausedBy: r.paused_by === 'user' || r.paused_by === 'fuse' || r.paused_by === 'engine' ? r.paused_by : undefined,
  pausedFrom: (r.paused_from as GoalStatus | null) || undefined,
  resumedAt: opt(r.resumed_at),
  branch: (r.branch as string | null) || undefined,
  createdAt: r.created_at as number,
  updatedAt: r.updated_at as number,
})

const GOAL_COLS: Record<string, string> = {
  title: 'title',
  idea: 'idea',
  criteria: 'criteria',
  autonomy: 'autonomy',
  status: 'status',
  statusReason: 'status_reason',
  budgetUsd: 'budget_usd',
  maxTasks: 'max_tasks',
  plannerModel: 'planner_model',
  round: 'round',
  pausedBy: 'paused_by',
  pausedFrom: 'paused_from',
  resumedAt: 'resumed_at',
  branch: 'branch',
}

export const goals = {
  all: () => (db.prepare('SELECT * FROM goals ORDER BY id DESC').all() as Row[]).map(toGoal),
  get: (id: number) => {
    const r = db.prepare('SELECT * FROM goals WHERE id = ?').get(id) as Row | undefined
    return r && toGoal(r)
  },
  create: (g: Pick<Goal, 'projectId' | 'title' | 'idea' | 'criteria' | 'autonomy' | 'status' | 'maxTasks'> & Partial<Pick<Goal, 'budgetUsd' | 'plannerModel'>>) => {
    const now = Date.now()
    const r = db
      .prepare(
        `INSERT INTO goals (project_id, title, idea, criteria, autonomy, status, budget_usd, max_tasks, planner_model, round, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(g.projectId, g.title, g.idea, JSON.stringify(g.criteria), g.autonomy, g.status, g.budgetUsd ?? null, g.maxTasks, g.plannerModel || null, now, now)
    return goals.get(Number(r.lastInsertRowid))!
  },
  /** Cập nhật một phần. Giá trị `null` xoá cột (cột cho phép NULL). */
  patch: (id: number, patch: Partial<Record<keyof typeof GOAL_COLS, unknown>>) => {
    const sets: string[] = []
    const vals: (string | number | null)[] = []
    for (const [k, v] of Object.entries(patch)) {
      const col = GOAL_COLS[k]
      if (!col) continue
      sets.push(`${col} = ?`)
      vals.push(k === 'criteria' ? JSON.stringify(v ?? []) : v === undefined ? null : (v as string | number | null))
    }
    sets.push('updated_at = ?')
    vals.push(Date.now())
    db.prepare(`UPDATE goals SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id)
    return goals.get(id)
  },
  remove: (id: number) => db.prepare('DELETE FROM goals WHERE id = ?').run(id),
}

const toGoalPlan = (r: Row): GoalPlan => ({
  id: r.id as number,
  goalId: r.goal_id as number,
  round: r.round as number,
  plannerTaskId: r.planner_task_id as number,
  runId: r.run_id as string,
  raw: r.raw as string,
  plan: jsonDoc(r.plan),
  errors: jsonList(r.errors),
  status: r.status === 'approved' || r.status === 'superseded' ? r.status : 'draft',
  approved: jsonDoc(r.approved),
  createdAt: r.created_at as number,
  approvedAt: opt(r.approved_at),
})

export const goalPlans = {
  all: () => (db.prepare('SELECT * FROM goal_plans ORDER BY id').all() as Row[]).map(toGoalPlan),
  get: (id: number) => {
    const r = db.prepare('SELECT * FROM goal_plans WHERE id = ?').get(id) as Row | undefined
    return r && toGoalPlan(r)
  },
  byGoal: (goalId: number) => (db.prepare('SELECT * FROM goal_plans WHERE goal_id = ? ORDER BY id').all(goalId) as Row[]).map(toGoalPlan),
  byRun: (runId: string) => {
    const r = db.prepare('SELECT * FROM goal_plans WHERE run_id = ?').get(runId) as Row | undefined
    return r && toGoalPlan(r)
  },
  /** Bản mới của vòng thay cho các bản nháp cũ cùng vòng (đánh dấu superseded). */
  add: (p: Pick<GoalPlan, 'goalId' | 'round' | 'plannerTaskId' | 'runId' | 'raw' | 'plan' | 'errors'>) => {
    db.prepare("UPDATE goal_plans SET status = 'superseded' WHERE goal_id = ? AND round = ? AND status = 'draft'").run(p.goalId, p.round)
    const r = db
      .prepare('INSERT INTO goal_plans (goal_id, round, planner_task_id, run_id, raw, plan, errors, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(p.goalId, p.round, p.plannerTaskId, p.runId, p.raw, p.plan ? JSON.stringify(p.plan) : null, JSON.stringify(p.errors), Date.now())
    return goalPlans.get(Number(r.lastInsertRowid))!
  },
  approve: (id: number, approved: GoalPlanDoc) => {
    db.prepare("UPDATE goal_plans SET status = 'approved', approved = ?, approved_at = ? WHERE id = ?").run(JSON.stringify(approved), Date.now(), id)
    return goalPlans.get(id)!
  },
}

const toGoalProposal = (r: Row): GoalProposal => ({
  id: r.id as number,
  goalId: r.goal_id as number,
  taskId: r.task_id as number,
  reason: r.reason as string,
  tasks: jsonDoc(r.tasks)?.tasks ?? [],
  status: r.status === 'approved' || r.status === 'rejected' ? r.status : 'pending',
  rejectReason: opt(r.reject_reason),
  autoRejected: r.auto_rejected ? true : undefined,
  createdTaskIds: r.created_task_ids ? (JSON.parse(r.created_task_ids as string) as number[]) : undefined,
  createdAt: r.created_at as number,
  decidedAt: opt(r.decided_at),
})

/** FR-126: đề xuất task từ agent. */
export const goalProposals = {
  all: () => (db.prepare('SELECT * FROM goal_proposals ORDER BY id').all() as Row[]).map(toGoalProposal),
  get: (id: number) => {
    const r = db.prepare('SELECT * FROM goal_proposals WHERE id = ?').get(id) as Row | undefined
    return r && toGoalProposal(r)
  },
  byGoal: (goalId: number) => (db.prepare('SELECT * FROM goal_proposals WHERE goal_id = ? ORDER BY id').all(goalId) as Row[]).map(toGoalProposal),
  add: (p: Pick<GoalProposal, 'goalId' | 'taskId' | 'reason' | 'tasks'> & { rejectReason?: string }) => {
    const now = Date.now()
    const r = db
      .prepare(
        'INSERT INTO goal_proposals (goal_id, task_id, reason, tasks, status, reject_reason, auto_rejected, created_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        p.goalId,
        p.taskId,
        p.reason,
        JSON.stringify({ tasks: p.tasks }),
        p.rejectReason ? 'rejected' : 'pending',
        p.rejectReason ?? null,
        p.rejectReason ? 1 : 0,
        now,
        p.rejectReason ? now : null,
      )
    return goalProposals.get(Number(r.lastInsertRowid))!
  },
  decide: (id: number, d: { status: 'approved' | 'rejected'; rejectReason?: string; createdTaskIds?: number[] }) => {
    db.prepare('UPDATE goal_proposals SET status = ?, reject_reason = ?, created_task_ids = ?, decided_at = ? WHERE id = ?').run(
      d.status,
      d.rejectReason ?? null,
      d.createdTaskIds ? JSON.stringify(d.createdTaskIds) : null,
      Date.now(),
      id,
    )
    return goalProposals.get(id)!
  },
}

// ---------------------------------------------------------------- runs & events

export const runs = {
  all: () => (db.prepare('SELECT * FROM runs ORDER BY started_at').all() as Row[]).map(toRun),
  get: (id: string) => {
    const r = db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as Row | undefined
    return r && toRun(r)
  },
  byTask: (taskId: number) => (db.prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY started_at').all(taskId) as Row[]).map(toRun),
  open: () => (db.prepare('SELECT * FROM runs WHERE ended_at IS NULL').all() as Row[]).map(toRun),
  /** Các lần chạy bắt đầu từ mốc `from` (epoch ms), dùng cho thống kê. */
  since: (from: number) => (db.prepare('SELECT * FROM runs WHERE started_at >= ? ORDER BY started_at').all(from) as Row[]).map(toRun),
  create: (
    r: Pick<Run, 'id' | 'taskId' | 'kind' | 'feedback' | 'sessionId' | 'startedAt'> &
      Partial<Pick<Run, 'requestedModel' | 'modelSource' | 'modelReason' | 'agent' | 'phase'>>,
  ) => {
    db.prepare(
      `INSERT INTO runs (id, task_id, kind, feedback, session_id, started_at, requested_model, model_source, model_reason, agent, phase)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      r.id,
      r.taskId,
      r.kind,
      r.feedback ?? null,
      r.sessionId ?? null,
      r.startedAt,
      r.requestedModel ?? null,
      r.modelSource ?? null,
      r.modelReason ?? null,
      r.agent ?? null,
      r.phase ?? null,
    )
    return runs.get(r.id)!
  },
  finish: (
    id: string,
    f: Pick<Run, 'endedAt' | 'exitCode'> &
      Partial<Pick<Run, 'numTurns' | 'costUsd' | 'summary' | 'modelUsage' | 'contextTokens' | 'sessionCostUsd' | 'sessionModelUsage'>>,
  ) => {
    db.prepare(
      `UPDATE runs SET ended_at = ?, exit_code = ?, num_turns = COALESCE(?, num_turns), cost_usd = COALESCE(?, cost_usd),
       summary = COALESCE(?, summary), model_usage = COALESCE(?, model_usage), context_tokens = COALESCE(?, context_tokens),
       session_cost_usd = COALESCE(?, session_cost_usd), session_model_usage = COALESCE(?, session_model_usage)
       WHERE id = ?`,
    ).run(
      f.endedAt ?? null,
      f.exitCode ?? null,
      f.numTurns ?? null,
      f.costUsd ?? null,
      f.summary ?? null,
      usageJson(f.modelUsage),
      f.contextTokens ?? null,
      f.sessionCostUsd ?? null,
      usageJson(f.sessionModelUsage),
      id,
    )
    return runs.get(id)!
  },
  setResult: (id: string, r: Partial<Pick<Run, 'numTurns' | 'costUsd' | 'summary' | 'modelUsage' | 'contextTokens'>>) => {
    db.prepare(
      `UPDATE runs SET num_turns = ?, cost_usd = ?, summary = ?, model_usage = COALESCE(?, model_usage),
       context_tokens = COALESCE(?, context_tokens) WHERE id = ?`,
    ).run(r.numTurns ?? null, r.costUsd ?? null, r.summary ?? null, usageJson(r.modelUsage), r.contextTokens ?? null, id)
  },
  /** Ghi model thực tế ngay khi nhận event `init` để UI thấy trong lúc task đang chạy. */
  setModel: (id: string, model: string) => {
    db.prepare('UPDATE runs SET model = ? WHERE id = ?').run(model, id)
    return runs.get(id)
  },
  /** Agent tự sinh id phiên (Codex thread id): ghi lại khi agent báo, để Request changes / Tiếp tục resume đúng phiên. */
  setSessionId: (id: string, sessionId: string) => {
    db.prepare('UPDATE runs SET session_id = ? WHERE id = ?').run(sessionId, id)
    return runs.get(id)
  },
  /** P5-06: loại thất bại của run (Stop, giới hạn sử dụng, hạ tầng hay lỗi do Claude). */
  setFailKind: (id: string, failKind: NonNullable<Run['failKind']>) => {
    db.prepare('UPDATE runs SET fail_kind = ? WHERE id = ?').run(failKind, id)
    return runs.get(id)
  },
  /** Số lần "Yêu cầu sửa" của task (D6: từ lần thứ 2 thì tự nâng model). */
  requestChangesCount: (taskId: number) =>
    (db.prepare("SELECT COUNT(*) AS n FROM reviews WHERE task_id = ? AND action = 'request_changes'").get(taskId) as Row).n as number,
  /** Nguồn và lý do chọn model (P5-03/P5-04). */
  setModelChoice: (id: string, c: Pick<Run, 'modelSource' | 'modelReason'>) => {
    db.prepare('UPDATE runs SET model_source = ?, model_reason = ? WHERE id = ?').run(c.modelSource ?? null, c.modelReason ?? null, id)
    return runs.get(id)
  },
}

export const events = {
  add: (runId: string, e: LogEventInput, ts = Date.now()): LogEvent => {
    const r = db.prepare('INSERT INTO events (run_id, ts, payload) VALUES (?, ?, ?)').run(runId, ts, JSON.stringify(e))
    return { ...e, id: String(r.lastInsertRowid), runId, ts } as LogEvent
  },
  byRun: (runId: string): LogEvent[] =>
    (db.prepare('SELECT * FROM events WHERE run_id = ? ORDER BY id').all(runId) as Row[]).map(
      (r) => ({ ...JSON.parse(r.payload as string), id: String(r.id), runId, ts: r.ts as number }) as LogEvent,
    ),
}

// ---------------------------------------------------------------- reviews (PLAN 2.8)

const toReview = (r: Row): ReviewAction => ({
  id: r.id as string,
  taskId: r.task_id as number,
  action: r.action as ReviewAction['action'],
  feedback: opt(r.feedback),
  comments: r.comments ? (JSON.parse(r.comments as string) as ReviewComment[]) : undefined,
  createdAt: r.created_at as number,
})

export const reviews = {
  all: () => (db.prepare('SELECT * FROM reviews ORDER BY created_at, rowid').all() as Row[]).map(toReview),
  byTask: (taskId: number) =>
    (db.prepare('SELECT * FROM reviews WHERE task_id = ? ORDER BY created_at, rowid').all(taskId) as Row[]).map(toReview),
  add: (r: Pick<ReviewAction, 'taskId' | 'action' | 'feedback' | 'comments'> & { id?: string; createdAt?: number }): ReviewAction => {
    const review: ReviewAction = {
      id: r.id ?? randomUUID(),
      taskId: r.taskId,
      action: r.action,
      feedback: r.feedback || undefined,
      comments: r.comments?.length ? r.comments : undefined,
      createdAt: r.createdAt ?? Date.now(),
    }
    db.prepare('INSERT INTO reviews (id, task_id, action, feedback, comments, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      review.id,
      review.taskId,
      review.action,
      review.feedback ?? null,
      review.comments ? JSON.stringify(review.comments) : null,
      review.createdAt,
    )
    return review
  },
}

// ---------------------------------------------------------------- templates

const toTemplate = (r: Row): PromptTemplate => ({
  id: r.id as string,
  name: r.name as string,
  title: r.title as string,
  prompt: r.prompt as string,
  tags: JSON.parse(r.tags as string),
  projectId: opt(r.project_id),
  ...(parseAgent(r.agent) ? { agent: parseAgent(r.agent)! } : {}),
  ...(planModeOf(r.plan_mode) ? { planMode: planModeOf(r.plan_mode) } : {}),
  ...(r.model ? { model: r.model as string } : {}),
})

export const templates = {
  all: () => (db.prepare('SELECT * FROM templates ORDER BY created_at, name').all() as Row[]).map(toTemplate),
  get: (id: string) => {
    const r = db.prepare('SELECT * FROM templates WHERE id = ?').get(id) as Row | undefined
    return r && toTemplate(r)
  },
  byProject: (projectId: string) =>
    (db.prepare('SELECT * FROM templates WHERE project_id = ?').all(projectId) as Row[]).map(toTemplate),
  /** Thêm mới hoặc cập nhật (giữ nguyên thứ tự created_at khi cập nhật). */
  upsert: (t: PromptTemplate, createdAt = Date.now()) => {
    db.prepare(
      `INSERT INTO templates (id, name, title, prompt, tags, project_id, agent, plan_mode, model, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, title=excluded.title, prompt=excluded.prompt,
         tags=excluded.tags, project_id=excluded.project_id, agent=excluded.agent, plan_mode=excluded.plan_mode, model=excluded.model`,
    ).run(t.id, t.name, t.title, t.prompt, JSON.stringify(t.tags), t.projectId ?? null, t.agent ?? null, t.planMode ?? null, t.model ?? null, createdAt)
    return templates.get(t.id)!
  },
  remove: (id: string) => db.prepare('DELETE FROM templates WHERE id = ?').run(id),
}

// Nạp template mặc định chưa từng nạp (kể cả template mặc định thêm ở phiên bản sau).
// Ghi nhớ id đã nạp trong settings để template người dùng đã xoá không bị thêm lại.
{
  const LEGACY_SEEDED = ['tpl-bug', 'tpl-test', 'tpl-refactor', 'tpl-feature'] // trước khi có cơ chế ghi nhớ
  const row = db.prepare("SELECT value FROM settings WHERE key = 'templates_seeded'").get() as { value: string } | undefined
  const seeded = new Set<string>(row ? (JSON.parse(row.value) as string[]) : hasTemplatesTable ? LEGACY_SEEDED : [])
  // Mốc thời gian lùi về quá khứ (không phải now + i): template người dùng tạo ngay sau đó vẫn xếp sau các template mặc định
  const fresh = DEFAULT_TEMPLATES.filter((t) => !seeded.has(t.id))
  const start = Date.now() - fresh.length
  fresh.forEach((t, i) => {
    if (!templates.get(t.id)) templates.upsert(t, start + i)
    seeded.add(t.id)
  })
  db.prepare("INSERT INTO settings (key, value) VALUES ('templates_seeded', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify([...seeded]))
}

// ---------------------------------------------------------------- schedules (PLAN 4.6)

const toSchedule = (r: Row): Schedule => ({
  id: r.id as string,
  cron: r.cron as string,
  projectId: r.project_id as string,
  title: r.title as string,
  prompt: r.prompt as string,
  priority: r.priority as Schedule['priority'],
  enabled: !!r.enabled,
  nextRunAt: opt(r.next_run_at),
  lastRunAt: opt(r.last_run_at),
  createdAt: r.created_at as number,
})

const toScheduleRun = (r: Row): ScheduleRun => ({
  id: r.id as number,
  scheduleId: r.schedule_id as string,
  taskId: opt(r.task_id),
  title: r.title as string,
  scheduledFor: r.scheduled_for as number,
  firedAt: r.fired_at as number,
  catchUp: !!r.catch_up,
})

/** Số dòng lịch sử giữ lại cho mỗi lịch. */
export const SCHEDULE_HISTORY_LIMIT = 100

export const schedules = {
  all: () => (db.prepare('SELECT * FROM schedules ORDER BY created_at, id').all() as Row[]).map(toSchedule),
  get: (id: string) => {
    const r = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as Row | undefined
    return r && toSchedule(r)
  },
  byProject: (projectId: string) =>
    (db.prepare('SELECT * FROM schedules WHERE project_id = ?').all(projectId) as Row[]).map(toSchedule),
  /** Lịch đang bật đã tới giờ (next_run_at <= now). */
  due: (now: number) =>
    (db.prepare('SELECT * FROM schedules WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at').all(now) as Row[]).map(
      toSchedule,
    ),
  upsert: (s: Schedule) => {
    db.prepare(
      `INSERT INTO schedules (id, cron, project_id, title, prompt, priority, enabled, next_run_at, last_run_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET cron=excluded.cron, project_id=excluded.project_id, title=excluded.title,
         prompt=excluded.prompt, priority=excluded.priority, enabled=excluded.enabled, next_run_at=excluded.next_run_at,
         last_run_at=excluded.last_run_at`,
    ).run(s.id, s.cron, s.projectId, s.title, s.prompt, s.priority, s.enabled ? 1 : 0, s.nextRunAt ?? null, s.lastRunAt ?? null, s.createdAt)
    return schedules.get(s.id)!
  },
  setTimes: (id: string, t: { nextRunAt: number | null; lastRunAt?: number }) => {
    db.prepare('UPDATE schedules SET next_run_at = ?, last_run_at = COALESCE(?, last_run_at) WHERE id = ?').run(t.nextRunAt, t.lastRunAt ?? null, id)
    return schedules.get(id)
  },
  remove: (id: string) => db.prepare('DELETE FROM schedules WHERE id = ?').run(id),
}

export const scheduleRuns = {
  /** Lịch sử mới nhất trước. */
  bySchedule: (scheduleId: string, limit = SCHEDULE_HISTORY_LIMIT) =>
    (db.prepare('SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY id DESC LIMIT ?').all(scheduleId, limit) as Row[]).map(toScheduleRun),
  add: (r: Omit<ScheduleRun, 'id'>) => {
    const res = db
      .prepare('INSERT INTO schedule_runs (schedule_id, task_id, title, scheduled_for, fired_at, catch_up) VALUES (?, ?, ?, ?, ?, ?)')
      .run(r.scheduleId, r.taskId ?? null, r.title, r.scheduledFor, r.firedAt, r.catchUp ? 1 : 0)
    // Chỉ giữ SCHEDULE_HISTORY_LIMIT dòng gần nhất
    db.prepare(
      `DELETE FROM schedule_runs WHERE schedule_id = ? AND id NOT IN
         (SELECT id FROM schedule_runs WHERE schedule_id = ? ORDER BY id DESC LIMIT ?)`,
    ).run(r.scheduleId, r.scheduleId, SCHEDULE_HISTORY_LIMIT)
    return { ...r, id: Number(res.lastInsertRowid) }
  },
}

// ---------------------------------------------------------------- test runs (FR-34)

const toTestRun = (r: Row): TestRun => ({
  taskId: r.task_id as number,
  command: r.command as string,
  status: r.status as TestStatus,
  startedAt: r.started_at as number,
  endedAt: opt(r.ended_at),
  exitCode: opt(r.exit_code),
  error: opt(r.error),
})

/** Mỗi task chỉ giữ lần chạy test gần nhất (task_id là khoá chính). */
export const testRuns = {
  all: () => (db.prepare('SELECT * FROM test_runs').all() as Row[]).map(toTestRun),
  get: (taskId: number) => {
    const r = db.prepare('SELECT * FROM test_runs WHERE task_id = ?').get(taskId) as Row | undefined
    return r && toTestRun(r)
  },
  output: (taskId: number): TestOutput => {
    const r = db.prepare('SELECT output, output_end FROM test_runs WHERE task_id = ?').get(taskId) as Row | undefined
    return r ? { text: r.output as string, end: r.output_end as number } : { text: '', end: 0 }
  },
  /** Bắt đầu lần chạy mới: ghi đè lần trước. */
  start: (t: Pick<TestRun, 'taskId' | 'command' | 'startedAt'>) => {
    db.prepare(
      `INSERT INTO test_runs (task_id, command, status, started_at) VALUES (?, ?, 'running', ?)
       ON CONFLICT(task_id) DO UPDATE SET command=excluded.command, status='running', started_at=excluded.started_at,
         ended_at=NULL, exit_code=NULL, error=NULL, output='', output_end=0`,
    ).run(t.taskId, t.command, t.startedAt)
    return testRuns.get(t.taskId)!
  },
  finish: (taskId: number, f: Pick<TestRun, 'status' | 'endedAt' | 'exitCode' | 'error'>, out: TestOutput) => {
    db.prepare('UPDATE test_runs SET status = ?, ended_at = ?, exit_code = ?, error = ?, output = ?, output_end = ? WHERE task_id = ?').run(
      f.status,
      f.endedAt ?? null,
      f.exitCode ?? null,
      f.error ?? null,
      out.text,
      out.end,
      taskId,
    )
    return testRuns.get(taskId) // undefined nếu task đã bị xoá trong lúc chạy
  },
  /** Lúc khởi động: lần chạy còn dở (server tắt giữa chừng) chuyển sang error. */
  abortRunning: (reason: string) =>
    db.prepare("UPDATE test_runs SET status = 'error', ended_at = ?, error = ? WHERE status = 'running'").run(Date.now(), reason),
}

// ---------------------------------------------------------------- settings

export const DEFAULT_SETTINGS: Settings = {
  maxParallel: 2,
  browserNotifications: false,
  notifyOn: { review: true, needsInput: true, failed: true },
  permissionTimeoutMin: 30,
  // D2: 'auto' = bộ chọn model (P5-04); '' = không truyền --model. DB cũ chưa lưu key này cũng nhận 'auto'.
  defaultModel: 'auto',
  defaultAgent: 'claude',
  failover: DEFAULT_FAILOVER,
  autoEscalate: true,
  telegram: DEFAULT_TELEGRAM,
  auth: { mode: defaultAuthMode(), hasApiKey: false, envApiKey: false },
}

const getKey = (key: string) => (db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as Row | undefined)?.value as string | undefined
const setKey = (key: string, value: string) =>
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)

/** Khoá/giá trị tự do trong bảng settings (ví dụ `budgetAlert:<projectId>:<YYYY-MM>`, P6 B2). */
export const kv = {
  get: getKey,
  set: (key: string, value: string) => void setKey(key, value),
}

/** Bot token Telegram lưu ở khoá riêng, không nằm trong Settings trả ra API (FR-51). */
export const telegramToken = {
  get: (): string | undefined => getKey('telegram_token') || undefined,
  set: (token: string | null) =>
    token ? setKey('telegram_token', token) : db.prepare("DELETE FROM settings WHERE key = 'telegram_token'").run(),
}

/**
 * API key Claude (chế độ apiKey) lưu ở khoá riêng, mã hoá AES-256-GCM (secretBox.ts), không nằm trong Settings trả ra API.
 * Khoá mã hoá chỉ được tạo/đọc khi thật sự lưu hoặc dùng key.
 */
let secretKey: Buffer | undefined
const boxKey = () => (secretKey ??= loadOrCreateKey(DATA_DIR))

export const claudeApiKey = {
  /** Key đã lưu (đã giải mã). Không giải mã được (đổi khoá mã hoá) thì coi như chưa có. */
  get: (): string | undefined => {
    const box = getKey('claude_api_key')
    if (!box) return undefined
    try {
      return decryptSecret(box, boxKey())
    } catch (e) {
      console.error(`[auth] ${(e as Error).message}`)
      return undefined
    }
  },
  set: (key: string | null) =>
    key ? setKey('claude_api_key', encryptSecret(key, boxKey())) : db.prepare("DELETE FROM settings WHERE key = 'claude_api_key'").run(),
  /** Key dùng cho lần chạy: biến môi trường TASKBOARD_ANTHROPIC_API_KEY ưu tiên hơn key đã lưu. */
  effective: (): string | undefined => effectiveApiKey(claudeApiKey.get()),
}

export const settings = {
  get: (): Settings => {
    const raw = getKey('app')
    const s: Partial<Settings> = raw ? JSON.parse(raw) : {}
    return {
      ...DEFAULT_SETTINGS,
      ...s,
      defaultAgent: parseAgent(s.defaultAgent) || DEFAULT_AGENT,
      failover: { enabled: !!s.failover?.enabled, chain: parseChain(s.failover?.chain) ?? DEFAULT_FAILOVER.chain },
      telegram: { ...DEFAULT_TELEGRAM, ...s.telegram, hasToken: !!telegramToken.get() },
      auth: publicAuth(s.auth?.mode ?? DEFAULT_SETTINGS.auth.mode, claudeApiKey.get()),
    }
  },
  set: (s: Settings) => {
    const telegram: Partial<Settings['telegram']> = { ...s.telegram }
    delete telegram.hasToken // chỉ là cờ suy ra từ telegram_token
    // auth chỉ lưu chế độ; các cờ về key suy ra lúc đọc
    setKey('app', JSON.stringify({ ...s, telegram, auth: { mode: s.auth.mode } }))
    return settings.get()
  },
}
