// Trang Mục tiêu (SPEC-ENGINE FR-125): danh sách Mục tiêu, tiến độ task, tiêu chí, chi phí.
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Plus, Target } from 'lucide-react'
import { useStore } from '../store/store'
import { Button, EmptyState, inputCls, useNow } from '../components/ui'
import { GoalFormModal } from '../components/GoalFormModal'
import { GoalProgressBar, GoalStatusBadge, goalCost, goalNeedsYou, money, pendingProposals } from '../components/GoalBits'
import { GOAL_ACTIVE, goalProgress } from '../lib/goal'
import { timeAgo } from '../lib/format'
import { tr } from '../lib/i18n'

const card = 'rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900'

export function Goals() {
  const s = useStore()
  const navigate = useNavigate()
  const now = useNow(60_000)
  const [projectId, setProjectId] = useState('')
  const [formOpen, setFormOpen] = useState(false)
  const list = useMemo(() => s.goals.filter((g) => !projectId || g.projectId === projectId), [s.goals, projectId])

  const active = list.filter((g) => GOAL_ACTIVE.includes(g.status))
  const waiting = list.filter((g) => goalNeedsYou(g, s.goalProposals))
  const goalTasks = s.tasks.filter((t) => t.goalId && list.some((g) => g.id === t.goalId) && t.goalRole === 'worker')
  const totalCost = list.reduce((sum, g) => sum + goalCost(g.id, s.tasks, s.runs), 0)

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="mr-auto text-lg font-semibold">{tr('Mục tiêu')}</h1>
        <select className={`${inputCls} w-auto py-1.5`} value={projectId} onChange={(e) => setProjectId(e.target.value)} aria-label={tr('Lọc theo project')}>
          <option value="">{tr('Tất cả project')}</option>
          {s.projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <Button variant="primary" onClick={() => setFormOpen(true)} disabled={!s.projects.length}>
          <Plus size={16} /> {tr('Mục tiêu mới')}
        </Button>
      </div>

      {list.length === 0 ? (
        <div className={card}>
          <EmptyState
            icon={<Target size={48} />}
            title={tr('Chưa có Mục tiêu nào')}
            body={tr('Đưa ra một ý tưởng: Planner đọc project, chia thành task có phụ thuộc và tiêu chí. Bạn duyệt kế hoạch, task tự chạy.')}
            action={
              <Button variant="primary" onClick={() => setFormOpen(true)} disabled={!s.projects.length}>
                <Plus size={16} /> {tr('Tạo Mục tiêu đầu tiên')}
              </Button>
            }
          />
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Tile label={tr('Đang hoạt động')} value={String(active.length)} sub={tr('{n} Mục tiêu tổng cộng', { n: list.length })} />
            <Tile label={tr('Đang chờ bạn')} value={String(waiting.length)} sub={tr('Duyệt kế hoạch, xử lý, nghiệm thu')} highlight={waiting.length > 0} />
            <Tile label={tr('Task thuộc Mục tiêu')} value={String(goalTasks.length)} sub={tr('{n} đã xong', { n: goalTasks.filter((t) => t.status === 'done').length })} />
            <Tile label={tr('Chi phí')} value={money(totalCost)} sub={tr('Ước tính theo giá niêm yết')} />
          </div>

          <section className={`${card} overflow-x-auto`}>
            <table className="w-full min-w-[760px] text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-left text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
                  <th className="pb-2 font-medium">{tr('Mục tiêu')}</th>
                  <th className="pb-2 font-medium">{tr('Trạng thái')}</th>
                  <th className="pb-2 font-medium">{tr('Task xong')}</th>
                  <th className="pb-2 font-medium">{tr('Tiêu chí')}</th>
                  <th className="pb-2 text-right font-medium">{tr('Chi phí / budget')}</th>
                  <th className="pb-2 text-right font-medium">{tr('Cập nhật')}</th>
                </tr>
              </thead>
              <tbody className="tabular-nums">
                {list.map((g) => {
                  const p = goalProgress(g.id, s.tasks)
                  const cost = goalCost(g.id, s.tasks, s.runs)
                  const over = g.budgetUsd !== undefined && cost >= g.budgetUsd
                  return (
                    <tr
                      key={g.id}
                      onClick={() => navigate(`/goals/${g.id}`)}
                      className="cursor-pointer border-b border-slate-100 last:border-0 hover:bg-slate-50 dark:border-slate-800 dark:hover:bg-slate-800/40"
                    >
                      <td className="py-2.5 pr-3">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[11px] text-slate-400">G{g.id}</span>
                          <span className="font-medium">{g.title}</span>
                        </div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">{s.projects.find((x) => x.id === g.projectId)?.name}</div>
                      </td>
                      <td className="py-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <GoalStatusBadge status={g.status} />
                          {pendingProposals(g.id, s.goalProposals) > 0 && (
                            <span className="rounded-full bg-violet-100 px-2 py-0.5 text-xs font-medium text-violet-800 dark:bg-violet-950 dark:text-violet-300">
                              {tr('{n} đề xuất', { n: pendingProposals(g.id, s.goalProposals) })}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-2.5">
                        <div className="flex items-center gap-2">
                          <GoalProgressBar goalId={g.id} tasks={s.tasks} />
                          <span className="text-xs">{p.total ? `${p.done}/${p.total}` : '—'}</span>
                        </div>
                      </td>
                      <td className="py-2.5 text-xs">{g.criteria.length || '—'}</td>
                      <td className="py-2.5 text-right">
                        <span className={over ? 'font-semibold text-rose-600 dark:text-rose-400' : 'font-medium'}>{money(cost)}</span>
                        {g.budgetUsd !== undefined && <span className="text-slate-400"> / {money(g.budgetUsd)}</span>}
                      </td>
                      <td className="py-2.5 text-right text-xs text-slate-500">{timeAgo(g.updatedAt, now)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </section>
        </>
      )}
      <GoalFormModal open={formOpen} onClose={() => setFormOpen(false)} defaultProjectId={projectId || undefined} />
    </div>
  )
}

function Tile({ label, value, sub, highlight }: { label: string; value: string; sub: string; highlight?: boolean }) {
  return (
    <div className={`${card} ${highlight ? 'border-violet-300 dark:border-violet-800' : ''}`}>
      <p className="text-xs font-medium text-slate-500 dark:text-slate-400">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
      <p className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">{sub}</p>
    </div>
  )
}
