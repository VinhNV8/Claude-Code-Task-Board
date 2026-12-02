// Nghiệm thu Mục tiêu có nhánh riêng (SPEC-ENGINE FR-131, FR-137 bản đầu):
// xem nhánh `goal/<id>` so với nhánh chính, rồi merge vào nhánh chính hoặc giữ nhánh để tự merge/PR.
import { useEffect, useState } from 'react'
import { BadgeCheck, GitBranch, GitMerge, Loader2 } from 'lucide-react'
import { acceptGoal, fetchGoalBranch } from '../store/store'
import { Button, Modal } from './ui'
import type { Goal, GoalBranchInfo } from '../types'
import { tr } from '../lib/i18n'

export function GoalAcceptModal({ goal, open, onClose }: { goal: Goal; open: boolean; onClose: () => void }) {
  const [info, setInfo] = useState<GoalBranchInfo | null | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = () => {
    setInfo(undefined)
    setError(null)
    fetchGoalBranch(goal.id)
      .then(setInfo)
      .catch((e: Error) => setError(e.message))
  }
  useEffect(() => {
    if (open) load()
  }, [open, goal.id])

  const accept = async (merge: boolean) => {
    setBusy(true)
    setError(null)
    try {
      await acceptGoal(goal.id, merge)
      onClose()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const nothing = info && info.ahead === 0
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={tr('Nghiệm thu G{id}', { id: goal.id })}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {tr('Huỷ')}
          </Button>
          <Button disabled={busy || info === undefined} onClick={() => void accept(false)} title={tr('Giữ nhánh để tự merge hoặc mở PR')}>
            <GitBranch size={15} /> {tr('Nghiệm thu, giữ nhánh')}
          </Button>
          <Button variant="success" disabled={busy || !info?.exists || (!info.ready && !nothing)} onClick={() => void accept(true)}>
            {nothing ? <BadgeCheck size={15} /> : <GitMerge size={15} />}{' '}
            {nothing ? tr('Nghiệm thu') : tr('Nghiệm thu và merge vào {main}', { main: info?.mainBranch ?? 'main' })}
          </Button>
        </>
      }
    >
      {info === undefined && !error && (
        <p className="flex items-center gap-2 text-sm text-slate-500">
          <Loader2 size={15} className="animate-spin" /> {tr('Đang đọc nhánh Mục tiêu…')}
        </p>
      )}
      {info && (
        <div className="space-y-3 text-sm">
          <p>
            {info.ahead > 0
              ? tr('Nhánh {branch} có {n} commit chưa vào {main}, thay đổi {files} file:', { branch: info.branch, n: info.ahead, main: info.mainBranch, files: info.files.length })
              : info.exists
                ? tr('Nhánh {branch} không có thay đổi nào so với {main}.', { branch: info.branch, main: info.mainBranch })
                : ''}
          </p>
          {info.files.length > 0 && (
            <ul className="max-h-48 overflow-auto rounded-md bg-slate-50 p-2 font-mono text-xs text-slate-700 dark:bg-slate-800/60 dark:text-slate-300">
              {info.files.map((f) => (
                <li key={f}>{f}</li>
              ))}
            </ul>
          )}
          {info.warning && <p className="text-amber-700 dark:text-amber-400">{info.warning}</p>}
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {tr('Merge: nhánh Mục tiêu vào nhánh chính của repo rồi xoá nhánh. Giữ nhánh: Mục tiêu xong, bạn tự merge hoặc mở PR sau.')}
          </p>
        </div>
      )}
      {error && <p className="mt-3 text-sm text-rose-600 dark:text-rose-400">{error}</p>}
    </Modal>
  )
}
