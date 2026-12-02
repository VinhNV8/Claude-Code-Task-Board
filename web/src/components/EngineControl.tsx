// Công tắc Dừng engine (SPEC-ENGINE FR-162): nút ở sidebar và dải báo khi engine đang dừng.
// Dừng engine: không tạo Planner mới, Mục tiêu đang chạy sang tạm dừng, task đang chạy được chạy hết.
// Task thường (ngoài Mục tiêu) không bị ảnh hưởng.
import { useState } from 'react'
import { OctagonX, Power } from 'lucide-react'
import { setEngine, useStore } from '../store/store'
import { Button, ConfirmDialog } from './ui'
import { timeAgo } from '../lib/format'
import { tr } from '../lib/i18n'

export function EngineToggle({ collapsed }: { collapsed: boolean }) {
  const s = useStore()
  const [confirm, setConfirm] = useState(false)
  const stopped = !!s.engine.stoppedAt
  const label = stopped ? tr('Engine đang dừng') : tr('Dừng engine')
  return (
    <>
      <button
        onClick={() => (stopped ? void setEngine(false) : setConfirm(true))}
        title={stopped ? tr('Bấm để bật lại engine') : tr('Dừng mọi Mục tiêu đang chạy (task thường vẫn chạy)')}
        className={`flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm ${
          stopped
            ? 'bg-rose-50 font-medium text-rose-700 hover:bg-rose-100 dark:bg-rose-950/50 dark:text-rose-300 dark:hover:bg-rose-950'
            : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
        }`}
      >
        {stopped ? <OctagonX size={18} /> : <Power size={18} />}
        <span className={`hidden whitespace-nowrap ${collapsed ? '' : 'md:inline'}`}>{label}</span>
      </button>
      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title={tr('Dừng engine?')}
        message={tr('Mục tiêu đang chạy sẽ tạm dừng và không có Planner mới. Task đang chạy được chạy hết, task thường ngoài Mục tiêu vẫn chạy bình thường. Có thể gửi /stop_engine qua Telegram.')}
        confirmLabel={tr('Dừng engine')}
        danger
        onConfirm={() => void setEngine(true)}
      />
    </>
  )
}

export function EngineBanner() {
  const s = useStore()
  if (!s.engine.stoppedAt) return null
  const paused = s.goals.filter((g) => g.status === 'paused' && g.pausedBy === 'engine').length
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-rose-200 bg-rose-50 px-4 py-2 text-sm text-rose-800 md:px-6 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-300">
      <OctagonX size={16} className="shrink-0" />
      <span className="min-w-0 flex-1">
        {tr('Engine đã dừng {ago}. {n} Mục tiêu đang tạm dừng; task thường vẫn chạy.', { ago: timeAgo(s.engine.stoppedAt), n: paused })}
      </span>
      <Button size="sm" onClick={() => void setEngine(false)}>
        <Power size={14} /> {tr('Bật lại engine')}
      </Button>
    </div>
  )
}
