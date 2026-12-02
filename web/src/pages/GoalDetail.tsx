// Chi tiết Mục tiêu (SPEC-ENGINE FR-123, FR-125): kế hoạch (duyệt hoặc đã duyệt), tiến trình (Gantt), tiêu chí, ý tưởng.
import { useMemo, useState, type ReactNode } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { BadgeCheck, ChevronRight, FileText, FolderGit2, GanttChart, GitBranch, KanbanSquare, ListChecks, ListTree, Loader2, Pause, Play, Target, XCircle } from 'lucide-react'
import { acceptGoal, cancelGoal, pauseGoal, resumeGoal, toast, useStore } from '../store/store'
import { Button, ConfirmDialog, EmptyState, Field, Modal, StatusGlyph, inputCls } from '../components/ui'
import { GoalStatusBadge, goalCost, money, pendingProposals } from '../components/GoalBits'
import { GoalProposals } from '../components/GoalProposals'
import { GoalAcceptModal } from '../components/GoalAcceptModal'
import { GoalPlanEditor } from '../components/GoalPlanEditor'
import { TimelineView } from '../components/TimelineView'
import { Markdown } from '../components/Markdown'
import { GOAL_ACTIVE, criterionId, effectiveStatus, goalProgress } from '../lib/goal'
import type { Goal, GoalPlan, Task } from '../types'
import { tr } from '../lib/i18n'

type Tab = 'plan' | 'timeline' | 'criteria' | 'idea'
const card = 'rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900'

export function GoalDetail() {
  const { id } = useParams()
  const s = useStore()
  const navigate = useNavigate()
  const goal = s.goals.find((g) => g.id === Number(id))
  const [tabState, setTab] = useState<Tab | null>(null)
  const [confirmCancel, setConfirmCancel] = useState(false)
  const [acceptOpen, setAcceptOpen] = useState(false)
  /** Tiếp tục bị chặn bởi cầu chì: hỏi budget mới */
  const [fuseMsg, setFuseMsg] = useState<string | null>(null)
  const [newBudget, setNewBudget] = useState('')

  const tasks = useMemo(() => s.tasks.filter((t) => t.goalId === goal?.id), [s.tasks, goal?.id])
  const plans = useMemo(() => s.goalPlans.filter((p) => p.goalId === goal?.id), [s.goalPlans, goal?.id])

  if (!goal)
    return (
      <div className={card}>
        <EmptyState icon={<Target size={48} />} title={tr('Không tìm thấy Mục tiêu G{id}', { id: id ?? '' })} action={<Button onClick={() => navigate('/goals')}>{tr('Về danh sách Mục tiêu')}</Button>} />
      </div>
    )

  const draft = plans.filter((p) => p.status === 'draft').at(-1)
  const approved = plans.filter((p) => p.status === 'approved')
  const step = effectiveStatus(goal)
  const planning = step === 'planning' || step === 'awaiting_plan_approval' || (step === 'needs_human' && !approved.length)
  const proposalCount = pendingProposals(goal.id, s.goalProposals)
  const tab: Tab = tabState ?? (planning || proposalCount ? 'plan' : 'timeline')
  const p = goalProgress(goal.id, tasks)
  const cost = goalCost(goal.id, s.tasks, s.runs)
  const project = s.projects.find((x) => x.id === goal.projectId)
  const workers = tasks.filter((t) => t.goalRole === 'worker')
  const metCount = goal.criteria.filter((_, k) => {
    const by = workers.filter((t) => t.covers?.includes(criterionId(k)))
    return by.length > 0 && by.every((t) => t.status === 'done')
  }).length
  const openTask = (tid: number) => navigate(`/tasks/${tid}`)
  const resume = async (budgetUsd?: number) => {
    try {
      await resumeGoal(goal.id, budgetUsd)
      setFuseMsg(null)
    } catch (e) {
      if ((e as { code?: string }).code === 'FUSE') {
        setNewBudget(String(Math.ceil(Math.max(cost, goal.budgetUsd ?? 0) * 1.5) || 10))
        setFuseMsg((e as Error).message)
      } else toast({ kind: 'error', title: tr('Không tiếp tục được Mục tiêu'), body: (e as Error).message })
    }
  }

  const TABS: { id: Tab; label: string; icon: ReactNode }[] = [
    { id: 'plan', label: tr('Kế hoạch'), icon: <ListTree size={15} /> },
    { id: 'timeline', label: tr('Tiến trình'), icon: <GanttChart size={15} /> },
    { id: 'criteria', label: tr('Tiêu chí'), icon: <ListChecks size={15} /> },
    { id: 'idea', label: tr('Ý tưởng'), icon: <FileText size={15} /> },
  ]

  return (
    <div className="mx-auto max-w-6xl">
      <div className="mb-2 flex items-center gap-1 text-xs text-slate-500 dark:text-slate-400">
        <Link to="/goals" className="hover:text-indigo-600">
          {tr('Mục tiêu')}
        </Link>
        <ChevronRight size={12} />
        <span className="font-mono">G{goal.id}</span>
      </div>
      <div className="mb-4 flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <h1 className="text-lg font-semibold">{goal.title}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
            <GoalStatusBadge status={goal.status} />
            <span className="inline-flex items-center gap-1">
              <FolderGit2 size={13} /> {project?.name}
            </span>
            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-semibold text-slate-600 dark:bg-slate-800 dark:text-slate-300" title={tr('Bạn duyệt kế hoạch, task chạy tự động và vẫn vào Review')}>
              {tr('Tự chủ {level}', { level: goal.autonomy })}
            </span>
            {goal.round > 1 && <span>{tr('Vòng {n}', { n: goal.round })}</span>}
            {goal.branch && (
              <span className="inline-flex items-center gap-1 font-mono" title={tr('Task của Mục tiêu rẽ từ nhánh này, duyệt xong thì merge vào đây')}>
                <GitBranch size={13} /> {goal.branch}
              </span>
            )}
          </div>
          {goal.statusReason && <p className="mt-2 text-sm text-amber-700 dark:text-amber-400">{goal.statusReason}</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          {workers.length > 0 && (
            <Button onClick={() => navigate(`/?view=board&goal=${goal.id}`)}>
              <KanbanSquare size={15} /> {tr('Xem trên Bảng')}
            </Button>
          )}
          {goal.status === 'paused' ? (
            <Button variant="primary" disabled={!!s.engine.stoppedAt} title={s.engine.stoppedAt ? tr('Engine đang dừng: bật lại engine trước') : undefined} onClick={() => void resume()}>
              <Play size={15} /> {tr('Tiếp tục')}
            </Button>
          ) : (
            GOAL_ACTIVE.includes(goal.status) &&
            goal.status !== 'needs_human' && (
              <Button onClick={() => void pauseGoal(goal.id)} title={tr('Task trong hàng đợi chờ lại, task đang chạy được chạy hết')}>
                <Pause size={15} /> {tr('Tạm dừng')}
              </Button>
            )
          )}
          {GOAL_ACTIVE.includes(goal.status) && (
            <Button variant="ghost" className="text-rose-600" onClick={() => setConfirmCancel(true)}>
              <XCircle size={15} /> {tr('Huỷ Mục tiêu')}
            </Button>
          )}
          {goal.status === 'awaiting_acceptance' && (
            <Button
              variant="success"
              onClick={() => (goal.branch ? setAcceptOpen(true) : void acceptGoal(goal.id).catch((e: Error) => toast({ kind: 'error', title: tr('Không nghiệm thu được'), body: e.message })))}
            >
              <BadgeCheck size={15} /> {tr('Nghiệm thu')}
            </Button>
          )}
        </div>
      </div>

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile label={tr('Task xong')} value={p.total ? `${p.done}/${p.total}` : '—'} sub={p.total ? tr('{running} đang chạy · {review} chờ duyệt · {failed} lỗi', { running: p.running, review: p.review, failed: p.failed }) : tr('Chưa có task')} />
        <Tile label={tr('Tiêu chí đạt')} value={goal.criteria.length ? `${metCount}/${goal.criteria.length}` : '—'} sub={tr('Đạt khi mọi task phủ tiêu chí đã xong')} />
        <Tile label={tr('Chi phí')} value={money(cost)} sub={goal.budgetUsd !== undefined ? tr('budget {b} · còn {left}', { b: money(goal.budgetUsd), left: money(Math.max(0, goal.budgetUsd - cost)) }) : tr('Không đặt budget riêng')} warn={goal.budgetUsd !== undefined && cost >= goal.budgetUsd} />
        <Tile label={tr('Task tối đa')} value={String(goal.maxTasks)} sub={tr('Giới hạn số task của bản kế hoạch')} />
      </div>

      <div className="mb-3 flex gap-1 overflow-x-auto border-b border-slate-200 dark:border-slate-800">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`-mb-px inline-flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2 text-sm ${
              tab === t.id ? 'border-indigo-600 font-medium text-indigo-700 dark:text-indigo-300' : 'border-transparent text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'
            }`}
          >
            {t.icon} {t.label}
            {t.id === 'plan' && proposalCount > 0 && (
              <span className="rounded-full bg-violet-600 px-1.5 text-[10px] font-semibold leading-4 text-white" title={tr('{n} đề xuất chờ duyệt', { n: proposalCount })}>
                {proposalCount}
              </span>
            )}
          </button>
        ))}
      </div>

      {tab === 'plan' && <PlanTab goal={goal} step={step} draft={draft} approved={approved} tasks={tasks} onOpen={openTask} />}
      {tab === 'timeline' &&
        (tasks.length ? <TimelineView tasks={tasks} projects={s.projects} onOpen={openTask} /> : <p className="py-10 text-center text-sm text-slate-400">{tr('Chưa có task nào chạy')}</p>)}
      {tab === 'criteria' && <CriteriaTab goal={goal} workers={workers} onOpen={openTask} />}
      {tab === 'idea' && (
        <section className={card}>
          <Markdown text={goal.idea} />
          {goal.criteria.length > 0 && (
            <>
              <h2 className="mb-1 mt-4 text-sm font-semibold">{tr('Tiêu chí hoàn thành')}</h2>
              <ul className="space-y-1 text-sm">
                {goal.criteria.map((c, k) => (
                  <li key={k}>
                    <span className="font-semibold">{criterionId(k)}</span> {c}
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      )}

      <Modal
        open={fuseMsg !== null}
        onClose={() => setFuseMsg(null)}
        title={tr('Chưa tiếp tục được G{id}', { id: goal.id })}
        footer={
          <>
            <Button variant="ghost" onClick={() => setFuseMsg(null)}>
              {tr('Huỷ')}
            </Button>
            <Button variant="primary" disabled={!(Number(newBudget) > 0)} onClick={() => void resume(Number(newBudget))}>
              <Play size={15} /> {tr('Đặt budget và tiếp tục')}
            </Button>
          </>
        }
      >
        <p className="mb-3 text-sm text-amber-700 dark:text-amber-400">{fuseMsg}</p>
        <Field label={tr('Budget mới (USD)')} hint={tr('Đã dùng {cost}. Nếu cầu chì là lỗi liên tiếp, chỉ cần bấm Tiếp tục: chuỗi lỗi được tính lại từ bây giờ.', { cost: money(cost) })}>
          <input className={inputCls} type="number" min={0} step="0.5" value={newBudget} onChange={(e) => setNewBudget(e.target.value)} autoFocus />
        </Field>
      </Modal>

      <GoalAcceptModal goal={goal} open={acceptOpen} onClose={() => setAcceptOpen(false)} />

      <ConfirmDialog
        open={confirmCancel}
        onClose={() => setConfirmCancel(false)}
        title={tr('Huỷ Mục tiêu G{id}?', { id: goal.id })}
        message={tr('Task đang chạy bị dừng, task trong hàng đợi về Chờ chạy. Task và output đã có được giữ lại.')}
        confirmLabel={tr('Huỷ Mục tiêu')}
        danger
        onConfirm={() => void cancelGoal(goal.id)}
      />
    </div>
  )
}

function Tile({ label, value, sub, warn }: { label: string; value: string; sub: string; warn?: boolean }) {
  return (
    <div className={card}>
      <p className="text-xs font-medium text-slate-500 dark:text-slate-400">{label}</p>
      <p className={`mt-1 text-2xl font-semibold tabular-nums ${warn ? 'text-rose-600 dark:text-rose-400' : ''}`}>{value}</p>
      <p className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400" title={sub}>
        {sub}
      </p>
    </div>
  )
}

function PlanTab({ goal, step, draft, approved, tasks, onOpen }: { goal: Goal; step: Goal['status']; draft?: GoalPlan; approved: GoalPlan[]; tasks: Task[]; onOpen: (id: number) => void }) {
  const planner = tasks.filter((t) => t.goalRole === 'planner').at(-1)
  if (step === 'awaiting_plan_approval' && draft) return <GoalPlanEditor key={draft.id} goal={goal} draft={draft} />
  if (step === 'planning' || (step === 'needs_human' && !approved.length))
    return (
      <div className={`${card} flex flex-col items-center gap-2 py-10 text-center`}>
        {step === 'planning' ? <Loader2 size={28} className="animate-spin text-indigo-500" /> : <StatusGlyph status="failed" size={28} />}
        <p className="font-medium">{step === 'planning' ? tr('Planner đang đọc project và lập kế hoạch') : tr('Planner không lập được kế hoạch')}</p>
        <p className="max-w-md text-sm text-slate-500 dark:text-slate-400">
          {step === 'planning'
            ? tr('Kết quả sẽ hiện ở đây để bạn duyệt. Bạn có thể theo dõi log của Planner trong task.')
            : tr('Mở task Planner để xem lỗi, rồi Chạy lại.')}
        </p>
        {planner && (
          <Button size="sm" onClick={() => onOpen(planner.id)}>
            <StatusGlyph status={planner.status} size={12} /> {tr('Mở Planner #{id}', { id: planner.id })}
          </Button>
        )}
      </div>
    )
  if (!approved.length) return <p className="py-10 text-center text-sm text-slate-400">{tr('Chưa có kế hoạch đã duyệt')}</p>
  return (
    <div className="space-y-4">
      <GoalProposals goal={goal} tasks={tasks} onOpen={onOpen} />
      {approved.map((plan) => {
        const byCode = new Map(tasks.filter((t) => t.goalRole === 'worker' && t.goalRound === plan.round).map((t) => [t.planCode, t]))
        return (
          <section key={plan.id} className={`${card} overflow-x-auto`}>
            <h2 className="mb-3 text-sm font-semibold">{tr('Kế hoạch vòng {n} · đã duyệt', { n: plan.round })}</h2>
            <table className="w-full min-w-[640px] text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-left text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
                  <th className="pb-2 font-medium">{tr('Mã')}</th>
                  <th className="pb-2 font-medium">Task</th>
                  <th className="pb-2 font-medium">{tr('Chờ')}</th>
                  <th className="pb-2 font-medium">{tr('Phủ tiêu chí')}</th>
                </tr>
              </thead>
              <tbody>
                {(plan.approved ?? plan.plan)?.tasks.map((pt) => {
                  const t = byCode.get(pt.code)
                  return (
                    <tr key={pt.code} className="border-b border-slate-100 last:border-0 dark:border-slate-800">
                      <td className="py-2 font-mono text-xs font-semibold">{pt.code}</td>
                      <td className="py-2">
                        {t ? (
                          <button onClick={() => onOpen(t.id)} className="group flex items-center gap-2 text-left">
                            <StatusGlyph status={t.status} size={13} />
                            <span className="font-mono text-[11px] text-slate-400">#{t.id}</span>
                            <span className="group-hover:text-indigo-600 dark:group-hover:text-indigo-400">{t.title}</span>
                          </button>
                        ) : (
                          <span className="text-slate-400">{pt.title} {tr('(đã xoá)')}</span>
                        )}
                      </td>
                      <td className="py-2 font-mono text-xs text-slate-500">{pt.dependsOn?.length ? pt.dependsOn.join(', ') : '—'}</td>
                      <td className="py-2 text-xs">{pt.covers?.join(', ') || '—'}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </section>
        )
      })}
    </div>
  )
}

function CriteriaTab({ goal, workers, onOpen }: { goal: Goal; workers: Task[]; onOpen: (id: number) => void }) {
  if (!goal.criteria.length) return <p className="py-10 text-center text-sm text-slate-400">{tr('Mục tiêu chưa có tiêu chí. Tiêu chí Planner đề xuất sẽ có sau khi duyệt kế hoạch.')}</p>
  return (
    <section className={`${card} overflow-x-auto`}>
      <p className="mb-3 text-xs text-slate-500 dark:text-slate-400">{tr('Cột là task trong kế hoạch, ô có glyph là task phủ tiêu chí đó. Tiêu chí đạt khi mọi task phủ nó đã xong.')}</p>
      <table className="w-full text-sm" style={{ minWidth: 320 + workers.length * 44 }}>
        <thead>
          <tr className="border-b border-slate-200 text-left text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
            <th className="pb-2 font-medium">{tr('Tiêu chí hoàn thành')}</th>
            {workers.map((t) => (
              <th key={t.id} className="pb-2 text-center font-mono font-medium">
                <button onClick={() => onOpen(t.id)} className="hover:text-indigo-600" title={`#${t.id} ${t.title}`}>
                  {t.planCode ?? `#${t.id}`}
                </button>
              </th>
            ))}
            <th className="pb-2 font-medium">{tr('Trạng thái')}</th>
          </tr>
        </thead>
        <tbody>
          {goal.criteria.map((c, k) => {
            const id = criterionId(k)
            const by = workers.filter((t) => t.covers?.includes(id))
            const met = by.length > 0 && by.every((t) => t.status === 'done')
            return (
              <tr key={id} className="border-b border-slate-100 align-top last:border-0 dark:border-slate-800">
                <td className="py-2.5 pr-3">
                  <span className="font-semibold">{id}</span> {c}
                </td>
                {workers.map((t) => (
                  <td key={t.id} className="py-2.5 text-center">
                    {t.covers?.includes(id) && <StatusGlyph status={t.status} size={15} />}
                  </td>
                ))}
                <td className="py-2.5 text-xs">
                  {by.length === 0 ? (
                    <span className="font-medium text-amber-600 dark:text-amber-400">{tr('Chưa có task phủ')}</span>
                  ) : met ? (
                    <span className="font-medium text-emerald-600 dark:text-emerald-400">{tr('Đạt')}</span>
                  ) : (
                    <span className="text-slate-500 dark:text-slate-400">{tr('{done}/{total} task xong', { done: by.filter((t) => t.status === 'done').length, total: by.length })}</span>
                  )}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </section>
  )
}
