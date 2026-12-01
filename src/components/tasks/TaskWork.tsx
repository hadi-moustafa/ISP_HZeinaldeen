import { useState } from 'react'
import { CheckCircle2, CircleSlash, CircleDashed, PackagePlus, Play } from 'lucide-react'
import { useStaff } from '../../context/StaffContext'
import { setTaskStatus, acceptTask, saveTaskReport, addTaskOrder, deleteTaskOrder } from '../../lib/api/tasks'
import { logActivity } from '../../lib/api/activityLog'
import { formatDateTime, orderLabel, STATUS_LABEL } from '../../lib/tasks'
import type { TaskProductOrder, TaskStatus, TaskWithRelations } from '../../types/tasks'
import type { Product } from '../../types/reference'
import { TaskOrders } from './TaskDetails'

// The work done on an unfinished task: product orders (request / withdraw),
// the report, and Accept -> Done / Half done / Can't be done. Shared by the
// technician's own list and the admin Tasks page, so an admin can do
// everything a technician can, with the same rules (accept first; "can't
// be done" needs a report; accepting an "any technician" task makes it
// yours). Every action is logged under whoever is signed in.
function useTaskWork(task: TaskWithRelations, products: Product[], onChanged: () => void) {
  const { staff } = useStaff()
  const [report, setReport] = useState(task.report ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [orderOpen, setOrderOpen] = useState(false)
  const [productId, setProductId] = useState('')
  const [quantity, setQuantity] = useState('1')
  const [orderNote, setOrderNote] = useState('')

  const cleanReport = report.trim() || null
  const reportDirty = cleanReport !== (task.report ?? null)

  async function run(fn: () => Promise<void>, failMsg: string) {
    setBusy(true)
    setError(null)
    try {
      await fn()
      onChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : failMsg)
    } finally {
      setBusy(false)
    }
  }

  function changeStatus(status: TaskStatus) {
    if (!staff) return
    if (status === 'cant_do' && !cleanReport) {
      setError("Write in the report why it can't be done.")
      return
    }
    if (!confirm(`Mark the task for ${task.subscriber_name} as "${STATUS_LABEL[status]}"?`)) return
    run(async () => {
      await setTaskStatus(task.id, status, cleanReport, staff.id)
      logActivity(
        staff.id,
        `${staff.username} marked the task for ${task.subscriber_name} as ${STATUS_LABEL[status]} on ${formatDateTime(
          new Date().toISOString(),
        )}${cleanReport ? ` -- report: ${cleanReport}` : ''}`,
        'task',
        task.id,
      )
    }, 'Failed to update the task')
  }

  // Accepting puts the task in progress (and claims it if it was for any
  // technician); the Done / Half done / Can't be done buttons come after.
  function accept() {
    if (!staff) return
    run(async () => {
      await acceptTask(task, staff.id)
      logActivity(
        staff.id,
        `${staff.username} accepted the task for ${task.subscriber_name} (in progress) on ${formatDateTime(
          new Date().toISOString(),
        )}`,
        'task',
        task.id,
      )
    }, 'Failed to accept the task')
  }

  function saveReport() {
    if (!staff) return
    run(async () => {
      await saveTaskReport(task.id, cleanReport)
      logActivity(
        staff.id,
        `${staff.username} wrote a report on the task for ${task.subscriber_name}: ${cleanReport ?? '(cleared)'}`,
        'task',
        task.id,
      )
    }, 'Failed to save the report')
  }

  function addOrder() {
    if (!staff) return
    const qty = Number(quantity)
    if (!productId) return setError('Pick a product.')
    if (!(qty > 0)) return setError('Enter a quantity.')
    const product = products.find((p) => p.id === productId)
    run(async () => {
      await addTaskOrder({ taskId: task.id, productId, quantity: qty, note: orderNote.trim() || null, staffId: staff.id })
      logActivity(
        staff.id,
        `${staff.username} ordered ${product?.name ?? 'a product'} × ${qty} for ${task.subscriber_name} (task)`,
        'task',
        task.id,
      )
      setProductId('')
      setQuantity('1')
      setOrderNote('')
      setOrderOpen(false)
    }, 'Failed to add the order')
  }

  function removeOrder(order: TaskProductOrder) {
    if (!staff || !confirm(`Remove the order ${orderLabel(order)}?`)) return
    run(async () => {
      await deleteTaskOrder(order.id)
      logActivity(
        staff.id,
        `${staff.username} removed the order ${orderLabel(order)} for ${task.subscriber_name} (task)`,
        'task',
        task.id,
      )
    }, 'Failed to remove the order')
  }

  return {
    removeOrder,
    panel: (
      <>
        {orderOpen ? (
          <div className="space-y-1.5 rounded-lg bg-neutral-50 p-2">
            <div className="flex gap-1.5">
              <select
                value={productId}
                onChange={(e) => setProductId(e.target.value)}
                className="min-w-0 flex-1 rounded-md border border-neutral-300 bg-white px-2 py-2 text-sm"
              >
                <option value="">Product…</option>
                {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <input
                type="number"
                inputMode="decimal"
                min="0"
                step="any"
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
                className="w-20 rounded-md border border-neutral-300 px-2 py-2 text-sm"
                aria-label="Quantity"
              />
            </div>
            <input
              value={orderNote}
              onChange={(e) => setOrderNote(e.target.value)}
              placeholder="Note (optional)"
              className="w-full rounded-md border border-neutral-300 px-2 py-2 text-sm"
            />
            <div className="flex justify-end gap-2">
              <button onClick={() => setOrderOpen(false)} className="text-xs text-neutral-500">
                Cancel
              </button>
              <button
                onClick={addOrder}
                disabled={busy}
                className="rounded-full bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
              >
                Add order
              </button>
            </div>
          </div>
        ) : (
          <button onClick={() => setOrderOpen(true)} className="flex items-center gap-1 text-xs font-semibold text-blue-600">
            <PackagePlus size={14} /> Order a product
          </button>
        )}

        <div>
          <textarea
            value={report}
            onChange={(e) => setReport(e.target.value)}
            rows={2}
            placeholder="Report (what was done, anything important)"
            className="w-full rounded-md border border-blue-200 bg-blue-50/40 px-3 py-2 text-sm"
          />
          {reportDirty && (
            <button onClick={saveReport} disabled={busy} className="text-xs font-semibold text-blue-600 disabled:opacity-50">
              Save report
            </button>
          )}
        </div>

        {task.status === 'open' ? (
          <button
            onClick={accept}
            disabled={busy}
            className="flex w-full items-center justify-center gap-1.5 rounded-full bg-blue-600 px-3 py-2.5 text-sm font-semibold text-white disabled:opacity-50"
          >
            <Play size={14} /> Accept task
          </button>
        ) : (
          <div className="grid grid-cols-3 gap-1.5">
            <button
              onClick={() => changeStatus('done')}
              disabled={busy}
              className="flex items-center justify-center gap-1 rounded-full bg-emerald-500 px-2 py-2 text-xs font-semibold text-white disabled:opacity-50"
            >
              <CheckCircle2 size={14} /> Done
            </button>
            <button
              onClick={() => changeStatus('half_done')}
              disabled={busy || task.status === 'half_done'}
              className="flex items-center justify-center gap-1 rounded-full bg-amber-400 px-2 py-2 text-xs font-semibold text-white disabled:opacity-50"
            >
              <CircleDashed size={14} /> Half done
            </button>
            <button
              onClick={() => changeStatus('cant_do')}
              disabled={busy}
              className="flex items-center justify-center gap-1 rounded-full bg-red-500 px-2 py-2 text-xs font-semibold text-white disabled:opacity-50"
            >
              <CircleSlash size={14} /> Can't be done
            </button>
          </div>
        )}
        {error && <p className="text-xs text-red-600">{error}</p>}
      </>
    ),
  }
}

// Product orders followed by the work panel. The admin also passes the
// confirm / reject handlers for pending orders.
export function TaskWorkSection({
  task,
  products,
  onChanged,
  onConfirmOrder,
  onRejectOrder,
}: {
  task: TaskWithRelations
  products: Product[]
  onChanged: () => void
  onConfirmOrder?: (order: TaskProductOrder, totalAmount: number | null, amountPaid: number) => Promise<void>
  onRejectOrder?: (order: TaskProductOrder) => Promise<void>
}) {
  const work = useTaskWork(task, products, onChanged)
  return (
    <>
      <TaskOrders
        orders={task.task_product_orders}
        forSubscriber={task.subscriber_id != null}
        onDelete={work.removeOrder}
        onConfirm={onConfirmOrder}
        onReject={onRejectOrder}
      />
      {work.panel}
    </>
  )
}
