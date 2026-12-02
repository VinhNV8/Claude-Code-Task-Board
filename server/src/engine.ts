// Công tắc Dừng engine (SPEC-ENGINE FR-162) và lý do giữ task của Mục tiêu trong hàng đợi (FR-160).
// Module nhỏ, chỉ phụ thuộc db: runner và budgetService dùng mà không tạo vòng import với goals.ts.
import { goals, kv } from './db.ts'
import { goalHoldReason } from '../../web/src/lib/goal.ts'
import type { Task } from './types.ts'

const KEY = 'engine_stopped_at'

/** Thời điểm bật Dừng engine, undefined nếu engine đang chạy. */
export function engineStoppedAt(): number | undefined {
  const v = Number(kv.get(KEY))
  return v > 0 ? v : undefined
}

export const isEngineStopped = () => engineStoppedAt() !== undefined

export function setEngineStopped(stopped: boolean) {
  kv.set(KEY, stopped ? String(Date.now()) : '0')
}

/** Task Queued của Mục tiêu bị giữ lại: engine dừng hoặc Mục tiêu tạm dừng. */
export function goalHold(t: Pick<Task, 'goalId' | 'status'>): string | undefined {
  if (!t.goalId || t.status !== 'queued') return undefined
  return goalHoldReason(t, goals.get(t.goalId), isEngineStopped())
}
