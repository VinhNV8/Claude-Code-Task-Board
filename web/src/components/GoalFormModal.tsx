// Tạo Mục tiêu (SPEC-ENGINE FR-120): ý tưởng, tiêu chí hoàn thành, budget, số task tối đa, model của Planner.
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Sparkles } from 'lucide-react'
import { createGoal, useStore } from '../store/store'
import { Button, Field, Modal, inputCls } from './ui'
import { GOAL_MAX_TASKS } from '../lib/goal'
import { tr } from '../lib/i18n'

const PLANNER_MODELS: [string, string][] = [
  ['opus', tr('Opus (khuyến nghị: kế hoạch sai làm hỏng cả cây task)')],
  ['sonnet', 'Sonnet'],
  ['haiku', 'Haiku'],
]

export function GoalFormModal({ open, onClose, defaultProjectId }: { open: boolean; onClose: () => void; defaultProjectId?: string }) {
  const s = useStore()
  const navigate = useNavigate()
  const [projectId, setProjectId] = useState('')
  const [title, setTitle] = useState('')
  const [idea, setIdea] = useState('')
  const [criteria, setCriteria] = useState('')
  const [budget, setBudget] = useState('')
  const [maxTasks, setMaxTasks] = useState(String(GOAL_MAX_TASKS))
  const [model, setModel] = useState('opus')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    setProjectId(defaultProjectId ?? s.projects[0]?.id ?? '')
    setTitle('')
    setIdea('')
    setCriteria('')
    setBudget('')
    setMaxTasks(String(GOAL_MAX_TASKS))
    setModel('opus')
  }, [open])

  const critList = criteria
    .split('\n')
    .map((c) => c.replace(/^\s*[-*•\d.)]+\s*/, '').trim())
    .filter(Boolean)
  const canSave = !!projectId && title.trim().length > 0 && idea.trim().length >= 10 && !saving

  const save = async () => {
    setSaving(true)
    const g = await createGoal({
      projectId,
      title: title.trim(),
      idea: idea.trim(),
      criteria: critList,
      budgetUsd: budget.trim() ? Number(budget) : undefined,
      maxTasks: Number(maxTasks) || GOAL_MAX_TASKS,
      plannerModel: model,
    })
    setSaving(false)
    if (g) {
      onClose()
      navigate(`/goals/${g.id}`)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={tr('Mục tiêu mới')}
      wide="xl"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {tr('Huỷ')}
          </Button>
          <Button variant="primary" disabled={!canSave} onClick={() => void save()}>
            <Sparkles size={15} /> {saving ? tr('Đang tạo…') : tr('Tạo và lập kế hoạch')}
          </Button>
        </>
      }
    >
      <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_240px]">
        <div className="space-y-4">
          <Field label={tr('Tiêu đề')}>
            <input className={inputCls} value={title} onChange={(e) => setTitle(e.target.value)} placeholder={tr('Ví dụ: Xuất báo cáo chi phí ra Excel')} autoFocus maxLength={200} />
          </Field>
          <Field label={tr('Ý tưởng')} hint={tr('Mô tả điều bạn muốn có, càng cụ thể càng tốt. Planner sẽ đọc project rồi chia thành task.')}>
            <textarea className={`${inputCls} min-h-[160px] font-mono text-[13px]`} value={idea} onChange={(e) => setIdea(e.target.value)} />
          </Field>
          <Field label={tr('Tiêu chí hoàn thành')} hint={tr('Mỗi dòng một tiêu chí kiểm chứng được (C1, C2…). Để trống: Planner đề xuất, bạn duyệt cùng kế hoạch.')}>
            <textarea className={`${inputCls} min-h-[96px]`} value={criteria} onChange={(e) => setCriteria(e.target.value)} placeholder={`${tr('Có nút Xuất ở trang Thống kê')}\n${tr('Có test cho API xuất')}`} />
          </Field>
        </div>
        <div className="space-y-4">
          <Field label="Project">
            <select className={inputCls} value={projectId} onChange={(e) => setProjectId(e.target.value)}>
              {s.projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label={tr('Model của Planner')}>
            <select className={inputCls} value={model} onChange={(e) => setModel(e.target.value)}>
              {PLANNER_MODELS.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </Field>
          <Field label={tr('Số task tối đa')}>
            <input className={inputCls} type="number" min={1} max={50} value={maxTasks} onChange={(e) => setMaxTasks(e.target.value)} />
          </Field>
          <Field label={tr('Budget (USD)')} hint={tr('Tuỳ chọn. Hiện để theo dõi, chưa tự dừng (P12).')}>
            <input className={inputCls} type="number" min={0} step="0.5" value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="10" />
          </Field>
          <p className="rounded-md bg-slate-50 p-2.5 text-xs text-slate-500 dark:bg-slate-800/60 dark:text-slate-400">
            {tr('Mức tự chủ L1: bạn duyệt kế hoạch, task chạy tự động và vẫn vào Review như task thường.')}
          </p>
        </div>
      </div>
    </Modal>
  )
}
