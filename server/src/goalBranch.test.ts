// SPEC-ENGINE FR-131: nhánh Mục tiêu `goal/<id>` trên repo git thật (thư mục tạm).
//   Task worker rẽ từ goal/<id> → Approve merge vào goal/<id> (repo chính không bị đụng) → task sau thấy code của task trước.
//   Conflict lần đầu: tự chạy lại trên bản mới nhất; lần hai: Mục tiêu cần người. Nghiệm thu: merge vào nhánh chính hoặc giữ nhánh.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Goal, Project, Task } from './types.ts'

const root = mkdtempSync(join(tmpdir(), 'taskboard goal branch '))
process.env.TASKBOARD_DATA = join(root, 'data')
process.env.TASKBOARD_DB = ':memory:'
const repo = join(root, 'my repo')

const g = await import('./git.ts')
const db = await import('./db.ts')
const r = await import('./review.ts')
const goalsMod = await import('./goals.ts')
const { ensureWorktree, captureChanges } = await import('./capture.ts')

const project: Project = {
  id: 'gb',
  name: 'GB',
  repoPath: repo,
  mainBranch: 'main',
  permissionMode: 'acceptEdits',
  allowedTools: [],
  maxParallel: 5,
  budgetAction: 'warn',
  deliveryMode: 'worktree',
}

async function ok(cwd: string, args: string[]) {
  const res = await g.git(cwd, args)
  assert.equal(res.code, 0, `git ${args.join(' ')}: ${res.stderr}`)
  return res.stdout.trim()
}
const show = (ref: string, file: string) => g.git(repo, ['show', `${ref}:${file}`]).then((x) => (x.code === 0 ? x.stdout : undefined))

let goal: Goal

/** Task worker của Mục tiêu, chạy "giả": worktree thật (rẽ từ nhánh gốc của task), ghi file, commit, sang Review. */
async function work(code: string, files: Record<string, string>, existing?: Task): Promise<Task> {
  const t =
    existing ??
    db.tasks.patch(
      db.tasks.create({ projectId: project.id, title: `Task ${code}`, prompt: 'prompt đủ dài', status: 'running', priority: 'normal', permissionMode: 'acceptEdits', tags: [] }).id,
      { goalId: goal.id, goalRole: 'worker', goalRound: 1, planCode: code },
    )!
  const cur = db.tasks.get(t.id)!
  const ws = await ensureWorktree(cur, project)
  if (ws.created) db.tasks.patch(t.id, { branch: ws.branch, worktreePath: ws.path })
  for (const [f, content] of Object.entries(files)) writeFileSync(join(ws.path, f), content)
  const c = await captureChanges({ ...cur, worktreePath: ws.path }, project, 1)
  assert.equal(c.hasChanges, true)
  return db.tasks.patch(t.id, { status: 'review' })!
}

before(async () => {
  mkdirSync(repo, { recursive: true })
  await ok(repo, ['-c', 'init.defaultBranch=main', 'init'])
  await ok(repo, ['config', 'core.autocrlf', 'false'])
  writeFileSync(join(repo, 'README.md'), 'hello\n')
  assert.equal(await g.commitAll(repo, 'initial'), true)
  db.projects.upsert(project)
  goalsMod.watchGoals()
  goal = db.goals.create({ projectId: project.id, title: 'Nhánh', idea: 'Ý tưởng thử nhánh', criteria: ['x'], autonomy: 'L1', status: 'running', maxTasks: 20 })
})

after(() => {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {}
})

test('tạo nhánh goal/<id> từ nhánh chính, có worktree riêng; gọi lại vẫn an toàn', async () => {
  await goalsMod.prepareGoalBranch(goal)
  goal = db.goals.get(goal.id)!
  assert.equal(goal.branch, `goal/${goal.id}`)
  assert.equal(await ok(repo, ['rev-parse', goal.branch]), await ok(repo, ['rev-parse', 'main']))
  assert.ok(existsSync(g.goalWorktreeDir(project.id, goal.id)))
  await goalsMod.prepareGoalBranch(goal)
  // Repo chính vẫn ở main, không bị checkout sang nhánh khác
  assert.equal(await ok(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main')
})

test('Approve task Mục tiêu: merge vào goal/<id>, không vào main; task sau rẽ từ goal/<id> nên thấy code task trước', async () => {
  const a = await work('A', { 'a.txt': 'A\n' })
  const check = await r.checkMerge(a.id)
  assert.deepEqual([check.mainBranch, check.ready, check.hasChanges], [goal.branch, true, true])
  const res = await r.approveTask(a.id)
  assert.equal(res.task.status, 'done')
  assert.equal(await show(goal.branch!, 'a.txt'), 'A\n')
  assert.equal(await show('main', 'a.txt'), undefined, 'nhánh chính chưa đổi')
  assert.equal(await g.git(repo, ['rev-parse', '--verify', '--quiet', 'refs/heads/claude/task-' + a.id]).then((x) => x.code), 1, 'nhánh task đã dọn')

  const b = await work('B', { 'b.txt': 'B\n' })
  assert.equal(readFileSync(join(db.tasks.get(b.id)!.worktreePath!, 'a.txt'), 'utf8'), 'A\n', 'worktree của B rẽ từ goal/<id>')
  const diff = await g.taskDiff(project, b.id)
  assert.deepEqual(diff.map((f) => f.path), ['b.txt'], 'diff so với goal/<id>, không lẫn a.txt')
  await r.mergeTask(b.id) // "Approve & Merge" cũng merge vào nhánh Mục tiêu
  assert.equal(await show(goal.branch!, 'b.txt'), 'B\n')
})

test('conflict: lần đầu tự chạy lại trên goal/<id> mới nhất; lần hai Mục tiêu cần người', async () => {
  const c = await work('C', { 'shared.txt': 'từ C\n' })
  const d = await work('D', { 'shared.txt': 'từ D\n' })
  await r.approveTask(c.id)
  const res = await r.approveTask(d.id)
  const d1 = db.tasks.get(d.id)!
  assert.deepEqual([res.task.status, d1.goalMergeRetried, d1.sessionId], ['queued', true, undefined])
  assert.match(d1.reviewWarning!, /conflict ở shared\.txt.*chạy lại/)
  assert.equal(readFileSync(join(d1.worktreePath!, 'shared.txt'), 'utf8'), 'từ C\n', 'worktree về bản mới nhất của goal/<id>')

  // Lần chạy lại vẫn sửa trùng một file mà task E vừa đưa vào goal/<id> → conflict lần hai
  db.tasks.patch(d.id, { status: 'running' })
  const e = await work('E', { 'shared.txt': 'từ E\n' })
  await r.approveTask(e.id)
  await work('D', { 'shared.txt': 'từ D lần 2\n' }, d1)
  await assert.rejects(r.approveTask(d.id), (err: Error & { statusCode?: number }) => err.statusCode === 409 && /vẫn bị conflict/.test(err.message))
  assert.equal(db.tasks.get(d.id)!.status, 'review')
  const g2 = db.goals.get(goal.id)!
  assert.equal(g2.status, 'needs_human')
  assert.match(g2.statusReason!, new RegExp(`Task #${d.id} vẫn conflict`))
  assert.equal(await show(goal.branch!, 'shared.txt'), 'từ E\n', 'nhánh Mục tiêu giữ nguyên sau khi huỷ merge')

  // Người xử lý: bỏ task D (Reject) → Mục tiêu không còn bị chặn bởi D
  await r.rejectTask(d.id, 'Bỏ task này')
  await new Promise((res) => setImmediate(res))
  assert.equal(db.goals.get(goal.id)!.status, 'running', 'xử lý xong task bị conflict thì Mục tiêu chạy tiếp')
})

test('nghiệm thu: thông tin nhánh, merge goal/<id> vào main rồi xoá nhánh', async () => {
  for (const t of db.tasks.byGoal(goal.id)) if (t.status !== 'done') db.tasks.patch(t.id, { status: 'done' })
  db.goals.patch(goal.id, { status: 'awaiting_acceptance', statusReason: null })
  const info = (await goalsMod.goalBranchInfo(goal.id))!
  assert.equal(info.exists, true)
  assert.ok(info.ahead > 0)
  assert.deepEqual([...info.files].sort(), ['a.txt', 'b.txt', 'shared.txt'])
  assert.equal(info.ready, true)

  // Repo chính có file chưa commit trùng với file của Mục tiêu: chặn
  writeFileSync(join(repo, 'a.txt'), 'đang sửa dở\n')
  await assert.rejects(goalsMod.acceptGoal(goal.id), (err: Error & { code?: string }) => err.code === 'MERGE_NOT_READY')
  rmSync(join(repo, 'a.txt'))

  const done = await goalsMod.acceptGoal(goal.id)
  assert.equal(done.status, 'done')
  assert.equal(done.branch, undefined)
  assert.equal(readFileSync(join(repo, 'b.txt'), 'utf8'), 'B\n', 'nhánh chính có output của Mục tiêu')
  assert.equal(await g.git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/goal/${goal.id}`]).then((x) => x.code), 1, 'nhánh goal đã xoá')
  assert.ok(!existsSync(g.goalWorktreeDir(project.id, goal.id)))
})

test('nghiệm thu không merge: giữ nhánh goal/<id>, bỏ worktree', async () => {
  const g2 = db.goals.create({ projectId: project.id, title: 'Giữ nhánh', idea: 'Ý tưởng giữ nhánh', criteria: [], autonomy: 'L1', status: 'running', maxTasks: 20 })
  await goalsMod.prepareGoalBranch(g2)
  goal = db.goals.get(g2.id)!
  await r.approveTask((await work('K', { 'k.txt': 'K\n' })).id)
  db.goals.patch(goal.id, { status: 'awaiting_acceptance' })
  const done = await goalsMod.acceptGoal(goal.id, { merge: false })
  assert.deepEqual([done.status, done.branch], ['done', `goal/${goal.id}`])
  assert.equal(await show(`goal/${goal.id}`, 'k.txt'), 'K\n')
  assert.equal(await show('main', 'k.txt'), undefined)
  assert.ok(!existsSync(g.goalWorktreeDir(project.id, goal.id)))
})
