// Review output (PLAN 2.4) và lịch sử review (PLAN 2.8).
// - Approve = chấp nhận output: task Done, KHÔNG merge. Output giữ nguyên chỗ (thư mục project ở mode direct,
//   nhánh claude/task-<id> ở local với mode worktree); người dùng tự merge/PR theo quy trình riêng.
// - Merge (tuỳ chọn, chỉ mode worktree): chấp nhận + merge nhánh task vào nhánh chính.
// Mỗi project chỉ một thao tác review chạy tại một thời điểm.
import { broadcast } from './bus.ts'
import { goals, projects, reviews, runs, tasks } from './db.ts'
import { branchChangedFiles, git, mainRepoStatus, mergeBranch, mergeIntoGoal, removeWorktree, resetWorktree, taskBranch } from './git.ts'
import { isTesting, stopTests } from './testRunner.ts'
import { MIN_FEEDBACK, REJECT_REASON } from '../../web/src/lib/review.ts'
import { formatReviewFeedback, parseComments } from '../../web/src/lib/reviewComments.ts'
import type { Goal, MergeCheck, Project, ReviewAction, ReviewComment, Task } from './types.ts'
import { isHandedOff, LOCKED_MESSAGE } from './handoff.ts'
import { awaitingPlanApproval, EXECUTE_FEEDBACK, MAX_PLAN_LENGTH, replanPrompt } from '../../web/src/lib/planMode.ts'

/** Lỗi có mã HTTP (Fastify dùng `statusCode`). */
export class ReviewError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message)
  }
}

// ---------------------------------------------------------------- khoá theo project

const locks = new Map<string, Promise<unknown>>()

/** Chạy `fn` tuần tự với các lệnh khác cùng `key`: lệnh sau chờ lệnh trước xong (dù thành công hay lỗi). */
export function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const tail = next.catch(() => {})
  locks.set(key, tail)
  // Dọn khoá khi không còn ai xếp hàng sau
  void tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key)
  })
  return next
}

// ---------------------------------------------------------------- thông báo

/** Liệt kê tối đa `max` mục, phần còn lại ghi "và N file khác". */
export function listFiles(files: string[], max = 5) {
  const shown = files.slice(0, max).join(', ')
  return files.length > max ? `${shown} và ${files.length - max} file khác` : shown
}

/**
 * Repo chính có merge được nhánh task không (G3, đã kiểm chứng với git):
 * - phải đang ở mainBranch;
 * - không có file đã stage (`git add`): git từ chối merge khi index khác HEAD;
 * - file chưa commit (đã sửa hoặc chưa track) **trùng** với file task sửa thì chặn, vì merge sẽ ghi đè.
 * File chưa commit không liên quan được giữ nguyên, merge vẫn an toàn.
 * `caseInsensitive`: so tên file không phân biệt hoa thường (Windows / macOS).
 */
export function mergeReadiness(
  st: { branch: string; changes: string[]; staged: string[] },
  mainBranch: string,
  taskFiles: string[],
  caseInsensitive = process.platform === 'win32' || process.platform === 'darwin',
): { ready: boolean; overlap: string[]; warning?: string } {
  const norm = (f: string) => (caseInsensitive ? f.toLowerCase() : f)
  const touched = new Set(taskFiles.map(norm))
  const overlap = [...new Set(st.changes)].filter((f) => touched.has(norm(f)))
  const parts: string[] = []
  if (st.branch !== mainBranch) {
    parts.push(
      st.branch === 'HEAD'
        ? `Repo chính đang ở trạng thái detached HEAD, cần checkout nhánh "${mainBranch}"`
        : `Repo chính đang ở nhánh "${st.branch}", cần chuyển về nhánh "${mainBranch}"`,
    )
  }
  if (overlap.length)
    parts.push(`Repo chính có ${overlap.length} file chưa commit trùng với file task đã sửa: ${listFiles(overlap)}. Hãy commit hoặc bỏ thay đổi ở các file này`)
  if (st.staged.length)
    parts.push(`Repo chính có ${st.staged.length} file đã stage (git add) nhưng chưa commit: ${listFiles(st.staged)}. Hãy commit hoặc unstage (git restore --staged)`)
  return { ready: parts.length === 0, overlap, warning: parts.length ? `${parts.join('. ')} trước khi merge.` : undefined }
}

export function conflictWarning(conflicts: string[], mainBranch: string) {
  const files = conflicts.length ? ` ở ${conflicts.length} file: ${listFiles(conflicts)}` : ''
  return (
    `Merge vào "${mainBranch}" bị conflict${files}. Đã huỷ merge, repo chính giữ nguyên. ` +
    'Hãy yêu cầu Claude sửa lại trên nhánh task hoặc tự xử lý conflict rồi duyệt lại.'
  )
}

export const mergeMessage = (task: Pick<Task, 'id' | 'title'>) => `Merge task #${task.id}: ${task.title}`

// ---------------------------------------------------------------- nhánh Mục tiêu (SPEC-ENGINE FR-131)

/** goals.ts đăng ký: task vẫn conflict sau khi đã chạy lại → Mục tiêu cần người. */
export const reviewHooks = {
  goalNeedsHuman: (_goalId: number, _reason: string): void => {},
}

/** Mục tiêu có nhánh riêng mà task worker thuộc về (Approve sẽ merge vào nhánh đó). */
export function goalWithBranch(task: Pick<Task, 'goalId' | 'goalRole' | 'baseRef'>): (Goal & { branch: string }) | undefined {
  if (!task.goalId || task.goalRole !== 'worker' || task.baseRef) return undefined
  const g = goals.get(task.goalId)
  return g?.branch ? (g as Goal & { branch: string }) : undefined
}

/**
 * Approve task của Mục tiêu: merge nhánh task vào `goal/<id>` (worktree của Mục tiêu, repo chính không bị đụng).
 * Conflict lần đầu: tự chạy lại task một lần trên bản mới nhất của `goal/<id>`. Lần hai: giữ Review, Mục tiêu cần người.
 */
async function approveIntoGoal(task: Task, project: Project, goal: Goal & { branch: string }) {
  const branch = taskBranch(task.id)
  if (!(await branchHasChanges(project.repoPath, branch, goal.branch))) return finishApproved(task, project)
  const m = await mergeIntoGoal(project, goal.id, branch, mergeMessage(task))
  if (m.ok) return finishApproved(task, project)
  if (!m.conflicts.length) {
    const warning = `Merge nhánh "${branch}" vào "${goal.branch}" thất bại: ${m.error}`
    patchTask(task.id, { reviewWarning: warning })
    throw new ReviewError(500, warning)
  }
  const files = listFiles(m.conflicts)
  if (!task.goalMergeRetried) {
    let wt
    try {
      wt = await resetWorktree(project, task.id)
    } catch (e) {
      blocked(task.id, `Merge vào "${goal.branch}" bị conflict ở ${files}, và không đưa được worktree về "${goal.branch}": ${(e as Error).message}`)
    }
    if (isTesting(task.id)) await stopTests(task.id, 'Task được chạy lại vì conflict.')
    const review = recordReview({ taskId: task.id, action: 'request_changes', feedback: `Tự chạy lại: merge vào ${goal.branch} bị conflict ở ${files}` })
    const queued = patchTask(task.id, {
      status: 'queued',
      branch: wt.branch,
      worktreePath: wt.path,
      sessionId: null,
      goalMergeRetried: true,
      reviewWarning: `Merge vào "${goal.branch}" bị conflict ở ${files}. Đã tự chạy lại task một lần trên bản mới nhất của "${goal.branch}".`,
      pendingFeedback: null,
      resumeNext: null,
      notBefore: null,
      failReason: null,
      rateLimitRetries: 0,
    })!
    return { task: queued, review }
  }
  reviewHooks.goalNeedsHuman(goal.id, `Task #${task.id} vẫn conflict khi merge vào ${goal.branch} sau khi đã chạy lại`)
  blocked(
    task.id,
    `Merge vào "${goal.branch}" vẫn bị conflict ở ${files} sau khi đã chạy lại. Đã huỷ merge, nhánh Mục tiêu giữ nguyên. ` +
      'Hãy yêu cầu agent sửa trên nhánh task, hoặc tự xử lý conflict rồi duyệt lại.',
  )
}

// ---------------------------------------------------------------- approve

function patchTask(id: number, patch: Parameters<typeof tasks.patch>[1]) {
  const t = tasks.patch(id, patch)
  if (t) broadcast({ type: 'task', task: t })
  return t
}

/** Đặt cảnh báo cho task rồi báo lỗi 409 với cùng nội dung. */
function blocked(taskId: number, warning: string): never {
  patchTask(taskId, { reviewWarning: warning })
  throw new ReviewError(409, warning)
}

function recordReview(r: Pick<ReviewAction, 'taskId' | 'action' | 'feedback' | 'comments'>) {
  const review = reviews.add(r)
  broadcast({ type: 'review', review })
  return review
}

/**
 * Approve = chấp nhận output: task Done, không động vào git của người dùng.
 * Mode worktree: dọn thư mục worktree nhưng GIỮ nhánh claude/task-<id> ở local để người dùng tự merge/PR.
 * Mode direct: file đã nằm sẵn trong thư mục project, chỉ cần đánh dấu Done.
 */
export async function approveTask(taskId: number): Promise<{ task: Task; review: ReviewAction }> {
  const first = tasks.get(taskId)
  if (!first) throw new ReviewError(404, `Không tìm thấy task #${taskId}`)
  return withLock(first.projectId, async () => {
    const { task, project } = reviewable(taskId)
    if (isTesting(task.id)) await stopTests(task.id, 'Task đã được duyệt.')
    if (task.baseRef) {
      const review = recordReview({ taskId: task.id, action: 'approve' })
      const done = patchTask(task.id, { status: 'done', reviewWarning: null })!
      return { task: done, review }
    }
    const goal = goalWithBranch(task)
    if (goal) return approveIntoGoal(task, project, goal)
    await removeWorktree(project, task.id, { keepBranch: true })
    // Nhánh chỉ còn ý nghĩa khi có commit chưa vào nhánh chính
    const keep = await branchHasChanges(project.repoPath, taskBranch(task.id), project.mainBranch).catch(() => true)
    if (!keep) await git(project.repoPath, ['branch', '-D', taskBranch(task.id)])
    const review = recordReview({ taskId: task.id, action: 'approve' })
    const done = patchTask(task.id, { status: 'done', reviewWarning: null, branch: keep ? (task.branch ?? null) : null, worktreePath: null })!
    return { task: done, review }
  })
}

/** Task đang Review cùng project của nó (đọc lại trong khoá). */
function reviewable(taskId: number): { task: Task; project: Project } {
  const task = tasks.get(taskId)
  if (!task) throw new ReviewError(404, `Không tìm thấy task #${taskId}`)
  if (task.status !== 'review') throw new ReviewError(409, `Task #${taskId} không ở trạng thái Review`)
  if (isHandedOff(taskId)) throw new ReviewError(409, LOCKED_MESSAGE)
  // FR-103: kế hoạch của task "Kế hoạch trước" được duyệt bằng "Duyệt và thực hiện", không phải Approve (sẽ thành Done).
  if (task.planMode === 'first' && awaitingPlanApproval(task))
    throw new ReviewError(409, 'Task đang chờ duyệt kế hoạch: dùng "Duyệt và thực hiện" để agent bắt đầu làm.')
  const project = projects.get(task.projectId)
  if (!project) throw new ReviewError(404, `Không tìm thấy project của task #${taskId}`)
  return { task, project }
}

// ---------------------------------------------------------------- duyệt kế hoạch (SPEC-PLAN-HANDOFF FR-103)

/** Kế hoạch người dùng gửi lên (đã sửa) hoặc kết quả của lượt Kế hoạch gần nhất. */
export function validatePlan(raw: unknown, fallback: string | undefined): { plan: string; edited: boolean } {
  const edited = typeof raw === 'string' && raw.trim() !== '' && raw.trim() !== (fallback ?? '').trim()
  const plan = (typeof raw === 'string' && raw.trim() ? raw : (fallback ?? '')).trim()
  if (!plan) throw new ReviewError(400, 'Kế hoạch đang trống: hãy Góp ý để agent lập lại kế hoạch')
  if (plan.length > MAX_PLAN_LENGTH) throw new ReviewError(400, `Kế hoạch tối đa ${MAX_PLAN_LENGTH.toLocaleString('vi-VN')} ký tự`)
  return { plan, edited }
}

/**
 * "Duyệt và thực hiện": lưu kế hoạch đã duyệt (có thể đã sửa), task sang Queued ở giai đoạn Thực hiện (D3: vẫn theo
 * slot, phụ thuộc, budget). Lượt kế tiếp resume đúng phiên của lượt Kế hoạch với mức quyền của task (AC-44).
 * Người gọi chạy pump() sau đó.
 */
export async function approvePlan(taskId: number, rawPlan?: unknown): Promise<{ task: Task; review: ReviewAction }> {
  const first = tasks.get(taskId)
  if (!first) throw new ReviewError(404, `Không tìm thấy task #${taskId}`)
  return withLock(first.projectId, async () => {
    const task = tasks.get(taskId)
    if (!task) throw new ReviewError(404, `Không tìm thấy task #${taskId}`)
    if (isHandedOff(taskId)) throw new ReviewError(409, LOCKED_MESSAGE)
    if (task.planMode !== 'first' || !awaitingPlanApproval(task))
      throw new ReviewError(409, `Task #${taskId} không ở bước duyệt kế hoạch`)
    const lastPlan = runs.byTask(taskId).filter((r) => r.phase === 'plan').at(-1)?.summary
    const { plan, edited } = validatePlan(rawPlan, lastPlan)
    if (isTesting(taskId)) await stopTests(taskId, 'Kế hoạch đã được duyệt.')
    const review = recordReview({ taskId, action: 'approve_plan', feedback: edited ? 'Đã sửa kế hoạch trước khi duyệt' : undefined })
    const queued = patchTask(taskId, {
      status: 'queued',
      planPhase: 'execute',
      approvedPlan: plan,
      pendingFeedback: EXECUTE_FEEDBACK,
      reviewWarning: null,
    })!
    return { task: queued, review }
  })
}

/**
 * Merge (tuỳ chọn, mode worktree): repo chính phải ở mainBranch, không có file đã stage và không có file chưa commit trùng với task
 * (xem mergeReadiness), sau đó `git merge --no-ff claude/task-<id>`.
 * Thành công → task Done, xoá worktree + nhánh. Conflict → `git merge --abort`, task giữ Review kèm cảnh báo.
 */
export async function mergeTask(taskId: number): Promise<{ task: Task; review: ReviewAction }> {
  const first = tasks.get(taskId)
  if (!first) throw new ReviewError(404, `Không tìm thấy task #${taskId}`)
  return withLock(first.projectId, () => mergeLocked(taskId))
}

async function mergeLocked(taskId: number) {
  // Đọc lại trong khoá: lệnh trước có thể vừa đổi trạng thái task
  const { task, project } = reviewable(taskId)
  if (task.baseRef) throw new ReviewError(409, 'Task giao output thẳng vào thư mục project, không có nhánh để merge')
  const goal = goalWithBranch(task)
  if (goal) return approveIntoGoal(task, project, goal)

  const branch = taskBranch(taskId)
  const repo = project.repoPath

  // Output không kèm thay đổi code (hoặc nhánh đã mất): duyệt là xong, không có gì để merge.
  if (!(await branchHasChanges(repo, branch, project.mainBranch))) return finishApproved(task, project)

  let check: MergeCheck
  try {
    check = await inspectMerge(project, branch)
  } catch (e) {
    blocked(taskId, `Không đọc được repo chính (${repo}): ${(e as Error).message}`)
  }
  if (check.warning) blocked(taskId, check.warning)

  const m = await mergeBranch(repo, branch, mergeMessage(task))
  if (!m.ok) {
    if (m.conflicts.length) blocked(taskId, conflictWarning(m.conflicts, project.mainBranch))
    const warning = `Merge nhánh "${branch}" thất bại: ${m.error}`
    patchTask(taskId, { reviewWarning: warning })
    throw new ReviewError(500, warning)
  }
  return finishApproved(task, project)
}

/** Trạng thái repo chính so với nhánh task (dùng cho Approve và cho kiểm tra trước trên giao diện). */
async function inspectMerge(project: Project, branch: string): Promise<MergeCheck> {
  const [st, taskFiles] = await Promise.all([mainRepoStatus(project), branchChangedFiles(project.repoPath, branch, project.mainBranch)])
  const r = mergeReadiness(st, project.mainBranch, taskFiles)
  return {
    hasChanges: true,
    ready: r.ready,
    mainBranch: project.mainBranch,
    currentBranch: st.branch,
    dirty: st.changes,
    overlap: r.overlap,
    staged: st.staged,
    warning: r.warning,
    checkedAt: Date.now(),
  }
}

/**
 * Kiểm tra trước khi Approve (không thay đổi gì): có cần merge không, repo chính có sẵn sàng không,
 * file chưa commit nào trùng với task. Task không có thay đổi code thì luôn sẵn sàng.
 */
export async function checkMerge(taskId: number): Promise<MergeCheck> {
  const task = tasks.get(taskId)
  if (!task) throw new ReviewError(404, `Không tìm thấy task #${taskId}`)
  const project = projects.get(task.projectId)
  if (!project) throw new ReviewError(404, `Không tìm thấy project của task #${taskId}`)
  const branch = taskBranch(taskId)
  // Task của Mục tiêu: merge vào worktree riêng của `goal/<id>`, repo chính không cần chuẩn bị gì
  const goal = goalWithBranch(task)
  if (goal) {
    const hasChanges = await branchHasChanges(project.repoPath, branch, goal.branch).catch(() => true)
    return { mainBranch: goal.branch, currentBranch: goal.branch, dirty: [], overlap: [], staged: [], checkedAt: Date.now(), hasChanges, ready: true }
  }
  const base = { mainBranch: project.mainBranch, currentBranch: '', dirty: [], overlap: [], staged: [], checkedAt: Date.now() }
  try {
    if (!(await branchHasChanges(project.repoPath, branch, project.mainBranch))) return { ...base, hasChanges: false, ready: true }
    return await inspectMerge(project, branch)
  } catch (e) {
    return { ...base, hasChanges: true, ready: false, warning: `Không đọc được repo chính (${project.repoPath}): ${(e as Error).message}` }
  }
}

/** Nhánh task còn tồn tại và có commit chưa vào mainBranch. */
export async function branchHasChanges(repo: string, branch: string, mainBranch: string): Promise<boolean> {
  if ((await git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).code !== 0) return false
  const r = await git(repo, ['rev-list', '--count', `${mainBranch}..${branch}`])
  if (r.code !== 0) throw new ReviewError(500, `Không đếm được commit của nhánh "${branch}": ${r.stderr.trim()}`)
  return Number(r.stdout.trim()) > 0
}

/** Đã merge (hoặc không có gì để merge): dừng test đang chạy, dọn worktree + nhánh, task Done. */
async function finishApproved(task: Task, project: Project) {
  if (isTesting(task.id)) await stopTests(task.id, 'Task đã được duyệt.')
  await removeWorktree(project, task.id)
  const review = recordReview({ taskId: task.id, action: 'merge' })
  const done = patchTask(task.id, { status: 'done', reviewWarning: null, branch: null, worktreePath: null })!
  return { task: done, review }
}

// ---------------------------------------------------------------- request changes (PLAN 2.5)

// Dùng chung với giao diện (nút "Gửi feedback" bị vô hiệu khi chưa đủ độ dài)
export { MIN_FEEDBACK }

/**
 * Feedback + nhận xét theo file/dòng của "Request changes". Có ít nhất một nhận xét thì feedback chung
 * được bỏ trống; nếu nhập thì vẫn phải đủ MIN_FEEDBACK ký tự.
 */
export function validateRequest(rawFeedback: unknown, rawComments: unknown): { feedback?: string; comments: ReviewComment[] } {
  const parsed = parseComments(rawComments)
  if (parsed.error !== undefined) throw new ReviewError(400, parsed.error)
  const { comments } = parsed
  const text = typeof rawFeedback === 'string' ? rawFeedback.trim() : ''
  if (comments.length && !text) return { comments }
  return { feedback: validateFeedback(text), comments }
}

/** Kiểm tra feedback "Yêu cầu sửa": bắt buộc, tối thiểu MIN_FEEDBACK ký tự (sau khi bỏ khoảng trắng hai đầu). */
export function validateFeedback(feedback: unknown): string {
  const f = typeof feedback === 'string' ? feedback.trim() : ''
  if (!f) throw new ReviewError(400, 'Vui lòng nhập nội dung yêu cầu sửa')
  if (f.length < MIN_FEEDBACK) throw new ReviewError(400, `Nội dung yêu cầu sửa phải có ít nhất ${MIN_FEEDBACK} ký tự`)
  return f
}

/** Phụ thuộc vào runner, tách ra để test thay bằng bản giả (không spawn Claude thật). */
export interface RunnerDeps {
  hasSlot: (project: Project) => boolean
  startRun: (task: Task, kind: 'resume', feedback: string) => void
}

/**
 * Request changes: ghi review rồi chạy tiếp đúng phiên Claude cũ (`--resume <sessionId>`) trong cùng worktree.
 * Còn slot → startRun ngay (task Running). Hết slot → task Queued, feedback lưu ở `tasks.pending_feedback`
 * để pump() chạy resume khi có slot. Run kết thúc thành công → commit mới trên nhánh, task về Review, diff tính lại.
 */
export async function requestChanges(
  taskId: number,
  rawFeedback: unknown,
  deps: RunnerDeps,
  rawComments?: unknown,
): Promise<{ task: Task; review: ReviewAction; queued: boolean }> {
  const { feedback, comments } = validateRequest(rawFeedback, rawComments)
  // Nội dung Claude nhận: feedback chung + từng nhận xét kèm file:dòng và nội dung dòng
  let prompt = formatReviewFeedback(feedback, comments)
  const first = tasks.get(taskId)
  if (!first) throw new ReviewError(404, `Không tìm thấy task #${taskId}`)
  // Cùng khoá với approve: không thể vừa merge vừa yêu cầu sửa một task.
  return withLock(first.projectId, async () => {
    const task = tasks.get(taskId)
    if (!task) throw new ReviewError(404, `Không tìm thấy task #${taskId}`)
    if (task.status !== 'review') throw new ReviewError(409, `Task #${taskId} không ở trạng thái Review`)
    if (isHandedOff(taskId)) throw new ReviewError(409, LOCKED_MESSAGE)
    const project = projects.get(task.projectId)
    if (!project) throw new ReviewError(404, `Không tìm thấy project của task #${taskId}`)

    const review = recordReview({ taskId, action: 'request_changes', feedback, comments })
    // FR-103 "Góp ý": lập lại kế hoạch, vẫn ở mode plan (AC-46).
    if (awaitingPlanApproval(task)) prompt = replanPrompt({ feedback: prompt, resume: true, taskPrompt: task.prompt, mode: task.planMode })
    const queued = !deps.hasSlot(project)
    if (queued) {
      if (isTesting(taskId)) await stopTests(taskId, 'Đã dừng vì task được yêu cầu sửa.')
      patchTask(taskId, { status: 'queued', pendingFeedback: prompt, reviewWarning: null })
    } else {
      deps.startRun(task, 'resume', prompt) // tự dừng test, chuyển Running và xoá pendingFeedback
    }
    return { task: tasks.get(taskId)!, review, queued }
  })
}

// ---------------------------------------------------------------- reject (PLAN 2.6)

export { REJECT_REASON }

/**
 * Reject: ghi review, task Failed. KHÔNG xoá output: mode direct giữ file trong thư mục project,
 * mode worktree giữ worktree + nhánh để người dùng xem lại, Tiếp tục hoặc Chạy lại.
 */
export async function rejectTask(taskId: number, feedback?: unknown): Promise<{ task: Task; review: ReviewAction }> {
  const first = tasks.get(taskId)
  if (!first) throw new ReviewError(404, `Không tìm thấy task #${taskId}`)
  return withLock(first.projectId, async () => {
    const task = tasks.get(taskId)
    if (!task) throw new ReviewError(404, `Không tìm thấy task #${taskId}`)
    if (task.status !== 'review') throw new ReviewError(409, `Task #${taskId} không ở trạng thái Review`)
    if (isHandedOff(taskId)) throw new ReviewError(409, LOCKED_MESSAGE)
    const project = projects.get(task.projectId)
    if (!project) throw new ReviewError(404, `Không tìm thấy project của task #${taskId}`)

    if (isTesting(taskId)) await stopTests(taskId, 'Task đã bị từ chối.')

    const note = typeof feedback === 'string' ? feedback.trim() : ''
    const review = recordReview({ taskId, action: 'reject', feedback: note || undefined })
    const failed = patchTask(taskId, {
      status: 'failed',
      failReason: REJECT_REASON,
      reviewWarning: null,
      pendingFeedback: null,
    })!
    return { task: failed, review }
  })
}
