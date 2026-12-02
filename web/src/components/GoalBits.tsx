// Phần nhỏ dùng chung cho Mục tiêu (SPEC-ENGINE P11): nhãn trạng thái, chi phí, thanh tiến độ.
import { Target } from 'lucide-react'
import type { Goal, GoalProposal, GoalStatus, Task } from '../types'
import { goalProgress } from '../lib/goal'
import { tr } from '../lib/i18n'

export const GOAL_STATUS_META: Record<GoalStatus, { label: string; cls: string; dot: string }> = {
  planning: { label: tr('Đang lập kế hoạch'), cls: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300', dot: 'bg-slate-400' },
  awaiting_plan_approval: { label: tr('Kế hoạch chờ duyệt'), cls: 'bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-300', dot: 'bg-violet-500' },
  running: { label: tr('Đang chạy'), cls: 'bg-indigo-100 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300', dot: 'bg-indigo-500' },
  awaiting_acceptance: { label: tr('Chờ nghiệm thu'), cls: 'bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-300', dot: 'bg-violet-500' },
  paused: { label: tr('Tạm dừng'), cls: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300', dot: 'bg-amber-500' },
  needs_human: { label: tr('Cần bạn xử lý'), cls: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300', dot: 'bg-amber-500' },
  done: { label: tr('Đã nghiệm thu'), cls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300', dot: 'bg-emerald-500' },
  cancelled: { label: tr('Đã huỷ'), cls: 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400', dot: 'bg-slate-300' },
}

/** Số đề xuất task của agent đang chờ duyệt (FR-126). */
export const pendingProposals = (goalId: number, proposals: Pick<GoalProposal, 'goalId' | 'status'>[]) =>
  proposals.filter((p) => p.goalId === goalId && p.status === 'pending').length

/** Mục tiêu đang chờ người dùng làm gì đó (badge ở menu): duyệt kế hoạch hoặc đề xuất, xử lý lỗi, nghiệm thu. */
export const goalNeedsYou = (g: Pick<Goal, 'id' | 'status'>, proposals: Pick<GoalProposal, 'goalId' | 'status'>[] = []) =>
  g.status === 'awaiting_plan_approval' || g.status === 'needs_human' || g.status === 'awaiting_acceptance' || g.status === 'paused' || pendingProposals(g.id, proposals) > 0

export function GoalStatusBadge({ status }: { status: GoalStatus }) {
  const m = GOAL_STATUS_META[status]
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ${m.cls}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${m.dot}`} />
      {m.label}
    </span>
  )
}

export { goalCost } from '../lib/goal'

export const money = (v: number) => `$${v.toFixed(v > 0 && v < 1 ? 3 : 2)}`

/** Thanh tiến độ task worker: xong / chờ duyệt / đang chạy / lỗi. */
export function GoalProgressBar({ goalId, tasks, className = 'w-24' }: { goalId: number; tasks: Pick<Task, 'goalId' | 'goalRole' | 'status'>[]; className?: string }) {
  const p = goalProgress(goalId, tasks)
  const w = (n: number) => (p.total ? `${(n / p.total) * 100}%` : '0%')
  return (
    <div className={`flex h-1.5 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800 ${className}`} title={tr('{done}/{total} task xong', { done: p.done, total: p.total })}>
      <div className="h-full bg-emerald-500" style={{ width: w(p.done) }} />
      <div className="h-full bg-violet-500" style={{ width: w(p.review) }} />
      <div className="h-full bg-indigo-500" style={{ width: w(p.running) }} />
      <div className="h-full bg-rose-500" style={{ width: w(p.failed) }} />
    </div>
  )
}

/** Nhãn nhỏ trên thẻ task: Mục tiêu, mã kế hoạch, vai trò Planner. */
export function GoalChip({ task }: { task: Pick<Task, 'goalId' | 'goalRole' | 'planCode' | 'goalRound'> }) {
  if (!task.goalId) return null
  const label = task.goalRole === 'planner' ? tr('G{id} · Planner', { id: task.goalId }) : `G${task.goalId}${task.planCode ? ` · ${task.planCode}` : ''}${(task.goalRound ?? 1) > 1 ? ` · ${tr('vòng {n}', { n: task.goalRound! })}` : ''}`
  return (
    <span className="inline-flex max-w-full items-center gap-1 rounded bg-indigo-50 px-1.5 py-0.5 text-[11px] font-medium text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300" title={tr('Thuộc Mục tiêu G{id}', { id: task.goalId })}>
      <Target size={11} className="shrink-0" />
      <span className="truncate">{label}</span>
    </span>
  )
}
