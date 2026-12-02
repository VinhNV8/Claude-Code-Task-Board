import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Project } from './types.ts'

// Thư mục tạm có dấu cách để kiểm tra đường dẫn trên Windows.
const root = mkdtempSync(join(tmpdir(), 'taskboard git test '))
process.env.TASKBOARD_DATA = join(root, 'data') // phải đặt trước khi import db.ts
const repo = join(root, 'my repo')

const g = await import('./git.ts')

const project: Project = {
  id: 'proj',
  name: 'Proj',
  repoPath: repo,
  mainBranch: 'main',
  permissionMode: 'acceptEdits',
  allowedTools: [],
  maxParallel: 1,
  budgetAction: 'warn' as const,
  deliveryMode: 'worktree' as const,
}

async function ok(cwd: string, args: string[]) {
  const r = await g.git(cwd, args)
  assert.equal(r.code, 0, `git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}

before(async () => {
  mkdirSync(repo, { recursive: true })
  await ok(repo, ['-c', 'init.defaultBranch=main', 'init'])
  await ok(repo, ['config', 'core.autocrlf', 'false'])
  writeFileSync(join(repo, 'README.md'), 'hello\n')
  assert.equal(await g.commitAll(repo, 'initial'), true)
})

after(() => {
  // File SQLite còn mở trên Windows có thể khiến xoá thất bại: bỏ qua, thư mục temp sẽ được dọn sau.
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {}
})

test('git() không throw khi exit code khác 0', async () => {
  const r = await g.git(repo, ['rev-parse', '--verify', '--quiet', 'refs/heads/khong-ton-tai'])
  assert.notEqual(r.code, 0)
})

test('mainRepoStatus: nhánh và trạng thái sạch', async () => {
  assert.deepEqual(await g.mainRepoStatus(project), { branch: 'main', clean: true, changes: [], staged: [] })
  mkdirSync(join(repo, 'thư mục mới'), { recursive: true })
  writeFileSync(join(repo, 'thư mục mới', 'tên có dấu.txt'), 'x')
  // File chưa track trong thư mục mới được liệt kê từng file; tên có dấu/khoảng trắng không bị quote
  assert.deepEqual(await g.mainRepoStatus(project), { branch: 'main', clean: false, changes: ['thư mục mới/tên có dấu.txt'], staged: [] })
  rmSync(join(repo, 'thư mục mới'), { recursive: true })
})

test('parsePorcelainZ: đã sửa, đã stage, đổi tên (kèm tên cũ), chưa track', () => {
  const out = [' M a.ts', 'M  b.ts', 'R  new.ts', 'old.ts', '?? c.ts', 'MM d.ts', ''].join('\0')
  assert.deepEqual(g.parsePorcelainZ(out), {
    clean: false,
    changes: ['a.ts', 'b.ts', 'new.ts', 'old.ts', 'c.ts', 'd.ts'],
    staged: ['b.ts', 'new.ts', 'd.ts'],
  })
  assert.deepEqual(g.parsePorcelainZ(''), { clean: true, changes: [], staged: [] })
})

test('createWorktree tạo nhánh + worktree, gọi lại thì tái sử dụng', async () => {
  const wt = await g.createWorktree(project, 1)
  assert.equal(wt.branch, 'claude/task-1')
  assert.equal(wt.path, join(process.env.TASKBOARD_DATA!, 'worktrees', 'proj', '1'))
  assert.ok(existsSync(join(wt.path, 'README.md')))
  assert.equal(await ok(wt.path, ['rev-parse', '--abbrev-ref', 'HEAD']), 'claude/task-1')

  writeFileSync(join(wt.path, 'keep.txt'), 'giữ nguyên')
  const again = await g.createWorktree(project, 1)
  assert.deepEqual(again, wt)
  assert.ok(existsSync(join(wt.path, 'keep.txt')), 'chạy lại không được tạo mới worktree')
  rmSync(join(wt.path, 'keep.txt'))
})

test('commitAll: có thay đổi thì commit, không có thì false', async () => {
  const { path } = await g.createWorktree(project, 1)
  assert.equal(await g.commitAll(path, 'không có gì'), false)

  writeFileSync(join(path, 'feature.txt'), 'new feature\n')
  assert.equal(await g.commitAll(path, 'task #1: feature (run 1)'), true)
  assert.equal(await ok(path, ['log', '-1', '--format=%s|%an|%ae']), 'task #1: feature (run 1)|Claude Task Board|taskboard@localhost')
  assert.equal(await ok(path, ['status', '--porcelain']), '')
  // Commit nằm trên nhánh task, repo chính không đổi.
  assert.equal(await ok(repo, ['rev-list', '--count', 'main..claude/task-1']), '1')
  assert.ok(!existsSync(join(repo, 'feature.txt')))
})

test('resetWorktree đưa worktree về đúng main hiện tại', async () => {
  const { path } = await g.createWorktree(project, 1)
  writeFileSync(join(path, 'untracked.txt'), 'rác')
  writeFileSync(join(path, 'README.md'), 'sửa dở\n')

  // main tiến thêm một commit sau khi worktree được tạo.
  writeFileSync(join(repo, 'main2.txt'), 'main moved\n')
  assert.equal(await g.commitAll(repo, 'main moves'), true)

  await g.resetWorktree(project, 1)
  assert.equal(await ok(path, ['rev-parse', 'HEAD']), await ok(repo, ['rev-parse', 'main']))
  assert.equal(await ok(path, ['rev-parse', '--abbrev-ref', 'HEAD']), 'claude/task-1')
  assert.ok(!existsSync(join(path, 'untracked.txt')))
  assert.ok(!existsSync(join(path, 'feature.txt')))
  assert.ok(existsSync(join(path, 'main2.txt')))
  assert.equal(readFileSync(join(path, 'README.md'), 'utf8'), 'hello\n')
})

test('removeWorktree xoá worktree + nhánh, gọi lại không lỗi', async () => {
  const { path } = await g.createWorktree(project, 1)
  await g.removeWorktree(project, 1)
  assert.ok(!existsSync(path))
  assert.equal((await g.git(repo, ['rev-parse', '--verify', '--quiet', 'refs/heads/claude/task-1'])).code, 1)
  assert.doesNotMatch(await ok(repo, ['worktree', 'list']), /claude\/task-1|worktrees/) // thư mục temp có chữ "task" nên không so /task/

  await g.removeWorktree(project, 1) // đã xoá rồi: không throw
})

test('createWorktree tái sử dụng nhánh có sẵn khi thư mục worktree đã mất', async () => {
  const { path } = await g.createWorktree(project, 2)
  writeFileSync(join(path, 'two.txt'), '2\n')
  assert.equal(await g.commitAll(path, 'task #2'), true)
  rmSync(path, { recursive: true, force: true }) // mất thư mục, nhánh vẫn còn

  const wt = await g.createWorktree(project, 2)
  assert.ok(existsSync(join(wt.path, 'two.txt')), 'phải checkout lại nhánh cũ, giữ commit')
  await g.removeWorktree(project, 2)
})

test('resetWorktree tạo lại worktree nếu đã bị xoá', async () => {
  await g.removeWorktree(project, 3)
  const { path } = await g.resetWorktree(project, 3)
  assert.equal(await ok(path, ['rev-parse', 'HEAD']), await ok(repo, ['rev-parse', 'main']))
  await g.removeWorktree(project, 3)
})

test('taskDiff: không có nhánh → [], có nhánh → diff thêm/sửa/xoá/đổi tên/nhị phân', async () => {
  assert.deepEqual(await g.taskDiff(project, 404), [])

  // Chuẩn bị trên main: các file sẽ bị sửa, xoá, đổi tên
  writeFileSync(join(repo, 'edit me.txt'), 'a\nb\nc\n')
  writeFileSync(join(repo, 'gone.txt'), 'bye\n')
  writeFileSync(join(repo, 'old name.txt'), 'line 1\nline 2\nline 3\nline 4\nline 5\n')
  await g.commitAll(repo, 'diff base')

  const { path } = await g.createWorktree(project, 5)
  writeFileSync(join(path, 'edit me.txt'), 'a\nB\nc\n')
  rmSync(join(path, 'gone.txt'))
  rmSync(join(path, 'old name.txt'))
  writeFileSync(join(path, 'new name.txt'), 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\n')
  mkdirSync(join(path, 'thư mục'))
  writeFileSync(join(path, 'thư mục', 'mới.txt'), 'xin chào\n')
  writeFileSync(join(path, 'img.bin'), Buffer.from([0, 1, 2, 0, 255, 0]))
  assert.equal(await g.commitAll(path, 'task #5'), true)

  // Thêm commit trên main sau khi tách nhánh: diff kiểu ... không được tính commit này
  writeFileSync(join(repo, 'main only.txt'), 'x\n')
  await g.commitAll(repo, 'main moves on')

  const files = await g.taskDiff(project, 5)
  const by = Object.fromEntries(files.map((f) => [f.path, f]))
  assert.deepEqual(Object.keys(by).sort(), ['edit me.txt', 'gone.txt', 'img.bin', 'new name.txt', 'thư mục/mới.txt'])
  assert.equal(by['edit me.txt'].status, 'modified')
  assert.deepEqual([by['edit me.txt'].additions, by['edit me.txt'].deletions], [1, 1])
  assert.equal(by['gone.txt'].status, 'deleted')
  assert.equal(by['new name.txt'].status, 'modified')
  assert.equal(by['new name.txt'].oldPath, 'old name.txt')
  assert.deepEqual([by['new name.txt'].additions, by['new name.txt'].deletions], [1, 0])
  assert.equal(by['thư mục/mới.txt'].status, 'added')
  assert.equal(by['img.bin'].status, 'added')
  assert.deepEqual(by['img.bin'].hunks, [])
  await g.removeWorktree(project, 5)
})

test('commitAll: không commit log do hook ghi vào .claude/logs', async () => {
  const { path } = await g.createWorktree(project, 9)
  mkdirSync(join(path, '.claude', 'logs'), { recursive: true })
  writeFileSync(join(path, '.claude', 'logs', 'token-usage.md'), '# log\n')
  assert.equal(await g.commitAll(path, 'chỉ có log'), false)
  writeFileSync(join(path, 'real.txt'), 'x\n')
  assert.equal(await g.commitAll(path, 'task #9'), true)
  assert.equal(await ok(path, ['show', '--name-only', '--format=', 'HEAD']), 'real.txt')
})

test('commitAll: repo đã ignore .claude/logs/ trong .gitignore vẫn commit được (git không báo "paths are ignored")', async () => {
  const { path } = await g.createWorktree(project, 10)
  writeFileSync(join(path, '.gitignore'), '.claude/logs/\n')
  mkdirSync(join(path, '.claude', 'logs'), { recursive: true })
  writeFileSync(join(path, '.claude', 'logs', 'token-usage.md'), '# log\n')
  writeFileSync(join(path, 'app.txt'), 'x\n')
  assert.equal(await g.commitAll(path, 'task #10'), true)
  assert.deepEqual((await ok(path, ['show', '--name-only', '--format=', 'HEAD'])).split('\n').sort(), ['.gitignore', 'app.txt'])
})
