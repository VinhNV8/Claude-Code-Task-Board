// Duyệt kế hoạch của Planner (SPEC-ENGINE FR-123): sửa task, phụ thuộc, tiêu chí phủ; kiểm tra như khi tạo thật
// (import dry-run, I1–I7); xem thứ tự chạy theo đợt; Duyệt / Góp ý.
import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Check, Layers, MessageSquare, Plus, Trash2 } from 'lucide-react'
import { approveGoalPlan, checkGoalPlan, feedbackGoalPlan, useStore, type GoalPlanCheck } from '../store/store'
import { Button, inputCls } from './ui'
import { Markdown } from './Markdown'
import { criterionId } from '../lib/goal'
import type { Goal, GoalPlan, GoalPlanDoc, GoalPlanTask } from '../types'
import { tr } from '../lib/i18n'

const clone = (d: GoalPlanDoc): GoalPlanDoc => JSON.parse(JSON.stringify(d))
const split = (v: string) => v.split(',').map((x) => x.trim()).filter(Boolean)

/** Xếp task theo đợt: đợt 1 không chờ ai, đợt sau chờ task ở đợt trước. Vòng tròn: bỏ ra ngoài. */
export function planWaves(tasks: GoalPlanTask[]): { waves: string[][]; stuck: string[] } {
  const codes = new Set(tasks.map((t) => t.code.toUpperCase()))
  const deps = new Map(tasks.map((t) => [t.code.toUpperCase(), (t.dependsOn ?? []).map((d) => d.toUpperCase()).filter((d) => codes.has(d))]))
  const done = new Set<string>()
  const waves: string[][] = []
  while (done.size < codes.size) {
    const wave = [...codes].filter((c) => !done.has(c) && deps.get(c)!.every((d) => done.has(d)))
    if (!wave.length) break
    wave.forEach((c) => done.add(c))
    waves.push(wave)
  }
  return { waves, stuck: [...codes].filter((c) => !done.has(c)) }
}

export function GoalPlanEditor({ goal, draft }: { goal: Goal; draft: GoalPlan }) {
  const s = useStore()
  const project = s.projects.find((p) => p.id === goal.projectId)
  const [doc, setDoc] = useState<GoalPlanDoc | undefined>(() => (draft.plan ? clone(draft.plan) : undefined))
  const [check, setCheck] = useState<GoalPlanCheck | null>(null)
  const [checkError, setCheckError] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  const [run, setRun] = useState(true)
  const [confirmAuto, setConfirmAuto] = useState(false)
  const [busy, setBusy] = useState(false)
  const [approveError, setApproveError] = useState<string | null>(null)
  const [feedbackOpen, setFeedbackOpen] = useState(!draft.plan)
  const [feedback, setFeedback] = useState('')

  // Bản mới từ Planner (sau Góp ý): nạp lại
  useEffect(() => setDoc(draft.plan ? clone(draft.plan) : undefined), [draft.id])

  // Kiểm tra lại mỗi khi sửa (chờ 400 ms sau lần gõ cuối)
  const seq = useRef(0)
  useEffect(() => {
    if (!doc) return
    const id = ++seq.current
    setChecking(true)
    const timer = setTimeout(() => {
      checkGoalPlan(goal.id, doc)
        .then((r) => id === seq.current && (setCheck(r), setCheckError(null)))
        .catch((e: Error) => id === seq.current && setCheckError(e.message))
        .finally(() => id === seq.current && setChecking(false))
    }, 400)
    return () => clearTimeout(timer)
  }, [doc, goal.id])

  const criteria = goal.criteria.length ? goal.criteria : (doc?.criteria ?? [])
  const waves = useMemo(() => (doc ? planWaves(doc.tasks) : { waves: [], stuck: [] }), [doc])
  const rowErrors = (i: number) => check?.rows[i]?.errors ?? []
  const planErrors = check?.errors ?? []
  const rowErrorCount = check?.rows.filter((r) => r.status === 'error').length ?? 0
  const needsAuto = project?.permissionMode === 'auto'
  const canApprove = !!doc && !!check && !checking && !planErrors.length && !rowErrorCount && !busy && (!needsAuto || confirmAuto)

  const editTask = (i: number, patch: Partial<GoalPlanTask>) => setDoc((d) => d && { ...d, tasks: d.tasks.map((t, j) => (j === i ? { ...t, ...patch } : t)) })
  const removeTask = (i: number) =>
    setDoc((d) => {
      if (!d) return d
      const code = d.tasks[i].code
      return { ...d, tasks: d.tasks.filter((_, j) => j !== i).map((t) => ({ ...t, dependsOn: t.dependsOn?.filter((x) => x !== code) })) }
    })
  const addTask = () =>
    setDoc((d) => {
      if (!d) return d
      let n = d.tasks.length + 1
      while (d.tasks.some((t) => t.code.toUpperCase() === `T${n}`)) n++
      return { ...d, tasks: [...d.tasks, { code: `T${n}`, title: '', prompt: '', dependsOn: [], covers: [] }] }
    })
  const toggle = (list: string[] | undefined, v: string) => ((list ?? []).includes(v) ? (list ?? []).filter((x) => x !== v) : [...(list ?? []), v])

  const approve = async () => {
    if (!doc) return
    setBusy(true)
    setApproveError(null)
    try {
      await approveGoalPlan(goal.id, { plan: doc, run, confirmAuto })
    } catch (e) {
      setApproveError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const sendFeedback = async () => {
    setBusy(true)
    const r = await feedbackGoalPlan(goal.id, feedback.trim())
    setBusy(false)
    if (r) setFeedback('')
  }

  return (
    <div className="space-y-4">
      {draft.errors.length > 0 && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          <p className="mb-1 flex items-center gap-1.5 font-semibold">
            <AlertTriangle size={15} /> {tr('Bản kế hoạch của Planner có lỗi')}
          </p>
          <ul className="list-disc pl-5">
            {draft.errors.slice(0, 8).map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
          <p className="mt-1 text-xs">{doc ? tr('Sửa trực tiếp bên dưới, hoặc Góp ý để Planner lập lại.') : tr('Không đọc được bản kế hoạch. Hãy Góp ý để Planner lập lại.')}</p>
        </div>
      )}

      {doc?.notes && (
        <div className="rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900">
          <p className="mb-1 text-xs font-semibold text-slate-500 dark:text-slate-400">{tr('Ghi chú của Planner')}</p>
          <Markdown text={doc.notes} />
        </div>
      )}

      {doc && (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_300px]">
          <div className="space-y-3">
            {doc.tasks.map((t, i) => {
              const errs = [...rowErrors(i), ...planErrors.filter((e) => e.startsWith(`Task ${t.code}:`))]
              const others = doc.tasks.filter((x) => x.code && x.code !== t.code).map((x) => x.code)
              return (
                <div key={i} className={`rounded-lg border bg-white p-3 dark:bg-slate-900 ${errs.length ? 'border-rose-300 dark:border-rose-900' : 'border-slate-200 dark:border-slate-800'}`}>
                  <div className="mb-2 flex flex-wrap items-center gap-2">
                    <input className={`${inputCls} w-20 py-1 font-mono text-xs`} value={t.code} onChange={(e) => editTask(i, { code: e.target.value.trim() })} aria-label={tr('Mã task')} />
                    <input className={`${inputCls} min-w-[12rem] flex-1 py-1`} value={t.title} onChange={(e) => editTask(i, { title: e.target.value })} placeholder={tr('Tiêu đề')} aria-label={tr('Tiêu đề')} />
                    <select className={`${inputCls} w-auto py-1 text-xs`} value={t.model ?? ''} onChange={(e) => editTask(i, { model: e.target.value || undefined })} aria-label="Model">
                      <option value="">{tr('Model theo project')}</option>
                      <option value="haiku">Haiku</option>
                      <option value="sonnet">Sonnet</option>
                      <option value="opus">Opus</option>
                    </select>
                    <button onClick={() => removeTask(i)} className="rounded p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/40" aria-label={tr('Xoá task')} title={tr('Xoá task')}>
                      <Trash2 size={15} />
                    </button>
                  </div>
                  <textarea className={`${inputCls} min-h-[72px] text-[13px]`} value={t.prompt} onChange={(e) => editTask(i, { prompt: e.target.value })} placeholder={tr('Yêu cầu cho agent')} aria-label={tr('Yêu cầu')} />
                  <div className="mt-2 grid gap-2 text-xs sm:grid-cols-2">
                    <div>
                      <span className="mb-1 block font-medium text-slate-500 dark:text-slate-400">{tr('Chờ task')}</span>
                      <div className="flex flex-wrap gap-1">
                        {others.length === 0 && <span className="text-slate-400">—</span>}
                        {others.map((c) => {
                          const on = (t.dependsOn ?? []).includes(c)
                          return (
                            <button key={c} onClick={() => editTask(i, { dependsOn: toggle(t.dependsOn, c) })} className={`rounded px-1.5 py-0.5 font-mono ${on ? 'bg-slate-700 text-white dark:bg-slate-200 dark:text-slate-900' : 'bg-slate-100 text-slate-500 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-400'}`}>
                              {c}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                    <div>
                      <span className="mb-1 block font-medium text-slate-500 dark:text-slate-400">{tr('Phủ tiêu chí')}</span>
                      <div className="flex flex-wrap gap-1">
                        {criteria.length === 0 && <span className="text-slate-400">—</span>}
                        {criteria.map((c, k) => {
                          const id = criterionId(k)
                          const on = (t.covers ?? []).includes(id)
                          return (
                            <button key={id} title={c} onClick={() => editTask(i, { covers: toggle(t.covers, id) })} className={`rounded px-1.5 py-0.5 font-semibold ${on ? 'bg-indigo-600 text-white' : 'bg-indigo-50 text-indigo-400 hover:bg-indigo-100 dark:bg-indigo-950/40 dark:text-indigo-400'}`}>
                              {id}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                    <label className="sm:col-span-2">
                      <span className="mb-1 block font-medium text-slate-500 dark:text-slate-400">{tr('Phạm vi ghi (cách nhau bằng dấu phẩy, để trống: không giới hạn)')}</span>
                      <input className={`${inputCls} py-1 font-mono text-xs`} value={(t.writeScope ?? []).join(', ')} onChange={(e) => editTask(i, { writeScope: split(e.target.value) })} />
                    </label>
                  </div>
                  {t.acceptance?.length ? (
                    <ul className="mt-2 list-disc pl-5 text-xs text-slate-500 dark:text-slate-400">
                      {t.acceptance.map((a) => (
                        <li key={a}>{a}</li>
                      ))}
                    </ul>
                  ) : null}
                  {errs.length > 0 && (
                    <ul className="mt-2 space-y-0.5 text-xs text-rose-600 dark:text-rose-400">
                      {errs.map((e) => (
                        <li key={e}>{e}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )
            })}
            <Button variant="ghost" size="sm" onClick={addTask}>
              <Plus size={14} /> {tr('Thêm task')}
            </Button>
          </div>

          <aside className="space-y-3 lg:sticky lg:top-16 lg:self-start">
            <section className="rounded-lg border border-slate-200 bg-white p-3 text-sm dark:border-slate-800 dark:bg-slate-900">
              <p className="mb-2 flex items-center gap-1.5 font-semibold">
                <Layers size={14} className="text-indigo-500" /> {tr('Thứ tự chạy dự kiến')}
              </p>
              {waves.waves.map((w, i) => (
                <div key={i} className="flex items-baseline gap-2 border-t border-slate-100 py-1.5 first:border-0 dark:border-slate-800">
                  <span className="w-14 shrink-0 text-xs text-slate-500 dark:text-slate-400">{tr('Đợt {n}', { n: i + 1 })}</span>
                  <span className="flex flex-wrap gap-1">
                    {w.map((c) => (
                      <span key={c} className="rounded bg-slate-100 px-1.5 font-mono text-xs dark:bg-slate-800">
                        {c}
                      </span>
                    ))}
                  </span>
                </div>
              ))}
              {waves.stuck.length > 0 && <p className="mt-1 text-xs text-rose-600">{tr('Chờ nhau vòng tròn: {codes}', { codes: waves.stuck.join(', ') })}</p>}
              <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">{tr('Task cùng đợt chạy song song (tối đa theo số slot). Đợt sau chờ task nó cần ở đợt trước xong.')}</p>
            </section>

            <section className="rounded-lg border border-slate-200 bg-white p-3 text-sm dark:border-slate-800 dark:bg-slate-900">
              <p className="mb-2 font-semibold">{tr('Tiêu chí hoàn thành')}</p>
              {criteria.length === 0 && <p className="text-xs text-slate-400">{tr('Chưa có tiêu chí')}</p>}
              {criteria.map((c, k) => {
                const id = criterionId(k)
                const by = doc.tasks.filter((t) => (t.covers ?? []).includes(id)).map((t) => t.code)
                return (
                  <div key={id} className="border-t border-slate-100 py-1.5 text-xs first:border-0 dark:border-slate-800">
                    <span className="font-semibold">{id}</span> {c}
                    <div className={by.length ? 'text-slate-500 dark:text-slate-400' : 'font-medium text-amber-600 dark:text-amber-400'}>
                      {by.length ? tr('Phủ bởi {codes}', { codes: by.join(', ') }) : tr('Chưa có task nào phủ')}
                    </div>
                  </div>
                )
              })}
              {!goal.criteria.length && criteria.length > 0 && <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">{tr('Planner đề xuất. Sẽ thành tiêu chí của Mục tiêu khi duyệt.')}</p>}
            </section>

            <section className="space-y-2 rounded-lg border border-slate-200 bg-white p-3 text-sm dark:border-slate-800 dark:bg-slate-900">
              <p className={`text-xs ${planErrors.length || rowErrorCount || checkError ? 'text-rose-600 dark:text-rose-400' : 'text-slate-500 dark:text-slate-400'}`}>
                {checking
                  ? tr('Đang kiểm tra…')
                  : checkError
                    ? checkError
                    : planErrors.length || rowErrorCount
                      ? tr('Còn {n} lỗi cần sửa trước khi duyệt', { n: planErrors.length + rowErrorCount })
                      : tr('Hợp lệ: sẽ tạo {n} task', { n: doc.tasks.length })}
              </p>
              {planErrors
                .filter((e) => !/^Task /.test(e))
                .map((e) => (
                  <p key={e} className="text-xs text-rose-600 dark:text-rose-400">
                    {e}
                  </p>
                ))}
              <label className="flex items-center gap-2 text-xs">
                <input type="checkbox" checked={run} onChange={(e) => setRun(e.target.checked)} /> {tr('Đưa vào hàng đợi ngay (bỏ chọn: tạo ở Chờ chạy)')}
              </label>
              {needsAuto && (
                <label className="flex items-start gap-2 text-xs text-rose-700 dark:text-rose-300">
                  <input type="checkbox" className="mt-0.5" checked={confirmAuto} onChange={(e) => setConfirmAuto(e.target.checked)} />
                  {tr('Project dùng mức quyền Auto: agent tự chạy lệnh không cần duyệt. Tôi đồng ý.')}
                </label>
              )}
              {approveError && <p className="text-xs text-rose-600 dark:text-rose-400">{approveError}</p>}
              <Button variant="primary" className="w-full" disabled={!canApprove} onClick={() => void approve()}>
                <Check size={15} /> {tr('Duyệt và tạo {n} task', { n: doc.tasks.length })}
              </Button>
              <Button variant="ghost" className="w-full" onClick={() => setFeedbackOpen((v) => !v)}>
                <MessageSquare size={15} /> {tr('Góp ý để Planner lập lại')}
              </Button>
            </section>
          </aside>
        </div>
      )}

      {feedbackOpen && (
        <section className="rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900">
          <p className="mb-2 text-sm font-semibold">{tr('Góp ý cho Planner')}</p>
          <textarea className={`${inputCls} min-h-[80px]`} value={feedback} onChange={(e) => setFeedback(e.target.value)} placeholder={tr('Ví dụ: gộp T2 vào T1, thêm task viết test cho API')} />
          <div className="mt-2 flex justify-end">
            <Button variant="primary" disabled={!feedback.trim() || busy} onClick={() => void sendFeedback()}>
              <MessageSquare size={15} /> {tr('Gửi góp ý')}
            </Button>
          </div>
        </section>
      )}

      <details className="rounded-lg border border-slate-200 bg-white p-3 text-sm dark:border-slate-800 dark:bg-slate-900">
        <summary className="cursor-pointer text-slate-600 dark:text-slate-300">{tr('Kết quả gốc của Planner')}</summary>
        <div className="mt-2 max-h-[480px] overflow-auto">
          <Markdown text={draft.raw || tr('(trống)')} />
        </div>
      </details>
    </div>
  )
}
