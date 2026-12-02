// Đề xuất task từ agent (SPEC-ENGINE FR-126): agent trong Mục tiêu gọi `propose_tasks`, người dùng duyệt hoặc từ chối.
import { useState } from 'react'
import { Check, ChevronDown, ChevronRight, Lightbulb, X } from 'lucide-react'
import { approveGoalProposal, rejectGoalProposal, toast, useStore } from '../store/store'
import { Button, StatusGlyph, inputCls } from './ui'
import { timeAgo } from '../lib/format'
import type { Goal, GoalProposal, Task } from '../types'
import { tr } from '../lib/i18n'

const card = 'rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900'

export function GoalProposals({ goal, tasks, onOpen }: { goal: Goal; tasks: Task[]; onOpen: (id: number) => void }) {
  const s = useStore()
  const [showHistory, setShowHistory] = useState(false)
  const list = s.goalProposals.filter((p) => p.goalId === goal.id).sort((a, b) => b.id - a.id)
  if (!list.length) return null
  const pending = list.filter((p) => p.status === 'pending')
  const decided = list.filter((p) => p.status !== 'pending')
  const autoMode = s.projects.find((p) => p.id === goal.projectId)?.permissionMode === 'auto'

  return (
    <section className={card}>
      <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold">
        <Lightbulb size={15} className="text-violet-500" /> {tr('Đề xuất từ agent')}
        {pending.length > 0 && (
          <span className="rounded-full bg-violet-100 px-2 py-0.5 text-xs font-medium text-violet-800 dark:bg-violet-950 dark:text-violet-300">
            {tr('{n} chờ duyệt', { n: pending.length })}
          </span>
        )}
      </h2>
      <p className="mb-3 text-xs text-slate-500 dark:text-slate-400">
        {tr('Agent đang làm task trong Mục tiêu có thể đề xuất việc cần làm thêm. Đề xuất đã qua kiểm tra như khi import; nội dung do agent viết, hãy đọc kỹ trước khi duyệt.')}
      </p>
      {pending.length === 0 && <p className="text-sm text-slate-400">{tr('Không có đề xuất chờ duyệt')}</p>}
      <div className="space-y-3">
        {pending.map((p) => (
          <ProposalCard key={p.id} p={p} tasks={tasks} onOpen={onOpen} autoMode={autoMode} />
        ))}
      </div>
      {decided.length > 0 && (
        <div className="mt-3 border-t border-slate-100 pt-2 dark:border-slate-800">
          <button className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200" onClick={() => setShowHistory((v) => !v)}>
            {showHistory ? <ChevronDown size={13} /> : <ChevronRight size={13} />} {tr('Đã xử lý ({n})', { n: decided.length })}
          </button>
          {showHistory && (
            <div className="mt-2 space-y-2">
              {decided.map((p) => (
                <ProposalCard key={p.id} p={p} tasks={tasks} onOpen={onOpen} autoMode={autoMode} />
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  )
}

function ProposalCard({ p, tasks, onOpen, autoMode }: { p: GoalProposal; tasks: Task[]; onOpen: (id: number) => void; autoMode: boolean }) {
  const [open, setOpen] = useState<string | null>(null)
  const [run, setRun] = useState(true)
  const [confirmAuto, setConfirmAuto] = useState(false)
  const [rejecting, setRejecting] = useState(false)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const source = tasks.find((t) => t.id === p.taskId)
  const created = (p.createdTaskIds ?? []).map((id) => tasks.find((t) => t.id === id)).filter((t): t is Task => !!t)

  const approve = async () => {
    setBusy(true)
    try {
      await approveGoalProposal(p.id, { run, confirmAuto })
    } catch (e) {
      toast({ kind: 'error', title: tr('Không duyệt được đề xuất'), body: (e as Error).message })
    } finally {
      setBusy(false)
    }
  }
  const reject = async () => {
    setBusy(true)
    await rejectGoalProposal(p.id, reason.trim() || undefined)
    setBusy(false)
  }

  return (
    <div className="rounded-md border border-slate-200 p-3 dark:border-slate-700">
      <div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
        <span className="font-mono font-semibold text-slate-700 dark:text-slate-200">P{p.id}</span>
        {source ? (
          <button onClick={() => onOpen(source.id)} className="inline-flex items-center gap-1 hover:text-indigo-600">
            <StatusGlyph status={source.status} size={12} /> {tr('từ {code} #{id}', { code: source.planCode ?? '', id: source.id })}
          </button>
        ) : (
          <span>{tr('từ task #{id}', { id: p.taskId })}</span>
        )}
        <span>· {timeAgo(p.createdAt)}</span>
        {p.status === 'approved' && <span className="font-medium text-emerald-600 dark:text-emerald-400">{tr('Đã duyệt')}</span>}
        {p.status === 'rejected' && (
          <span className="font-medium text-rose-600 dark:text-rose-400">{p.autoRejected ? tr('Bị từ chối tự động') : tr('Đã từ chối')}</span>
        )}
      </div>
      {p.reason && <p className="mb-2 whitespace-pre-wrap text-sm">{p.reason}</p>}
      <ul className="space-y-1">
        {p.tasks.map((t) => (
          <li key={t.code} className="text-sm">
            <button className="flex w-full items-start gap-2 text-left" onClick={() => setOpen(open === t.code ? null : t.code)}>
              {open === t.code ? <ChevronDown size={14} className="mt-0.5 shrink-0" /> : <ChevronRight size={14} className="mt-0.5 shrink-0" />}
              <span className="font-mono text-xs font-semibold">{t.code}</span>
              <span className="min-w-0 flex-1">{t.title}</span>
              {t.dependsOn?.length ? <span className="shrink-0 font-mono text-[11px] text-slate-400">{tr('chờ {deps}', { deps: t.dependsOn.join(', ') })}</span> : null}
              {t.covers?.length ? <span className="shrink-0 text-[11px] text-slate-500">{t.covers.join(', ')}</span> : null}
            </button>
            {open === t.code && (
              <pre className="ml-6 mt-1 max-h-60 overflow-auto whitespace-pre-wrap rounded bg-slate-50 p-2 font-mono text-xs text-slate-700 dark:bg-slate-800/60 dark:text-slate-300">
                {t.prompt}
                {t.acceptance?.length ? `\n\n${t.acceptance.map((a) => `- ${a}`).join('\n')}` : ''}
              </pre>
            )}
          </li>
        ))}
      </ul>
      {p.status === 'rejected' && p.rejectReason && (
        <p className="mt-2 whitespace-pre-wrap rounded bg-rose-50 p-2 text-xs text-rose-700 dark:bg-rose-950/40 dark:text-rose-300">{p.rejectReason}</p>
      )}
      {created.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-2">
          {created.map((t) => (
            <button key={t.id} onClick={() => onOpen(t.id)} className="inline-flex items-center gap-1 rounded bg-slate-100 px-2 py-0.5 text-xs hover:text-indigo-600 dark:bg-slate-800">
              <StatusGlyph status={t.status} size={12} /> #{t.id} {t.planCode}
            </button>
          ))}
        </div>
      )}
      {p.status === 'pending' && (
        <div className="mt-3 space-y-2 border-t border-slate-100 pt-3 dark:border-slate-800">
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={run} onChange={(e) => setRun(e.target.checked)} /> {tr('Đưa vào hàng đợi ngay (bỏ chọn: tạo ở Chờ chạy)')}
          </label>
          {autoMode && (
            <label className="flex items-start gap-2 text-xs text-amber-700 dark:text-amber-400">
              <input type="checkbox" className="mt-0.5" checked={confirmAuto} onChange={(e) => setConfirmAuto(e.target.checked)} />
              {tr('Project dùng mức quyền Auto: task mới tự chạy lệnh không rủi ro cao mà không hỏi. Tôi đã đọc prompt và đồng ý.')}
            </label>
          )}
          {rejecting ? (
            <div className="flex flex-wrap items-center gap-2">
              <input className={`${inputCls} min-w-[200px] flex-1`} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={tr('Lý do (tuỳ chọn)')} autoFocus />
              <Button size="sm" variant="danger" disabled={busy} onClick={() => void reject()}>
                {tr('Từ chối')}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setRejecting(false)}>
                {tr('Huỷ')}
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="primary" disabled={busy || (autoMode && !confirmAuto)} onClick={() => void approve()}>
                <Check size={14} /> {tr('Duyệt và tạo {n} task', { n: p.tasks.length })}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRejecting(true)}>
                <X size={14} /> {tr('Từ chối')}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
