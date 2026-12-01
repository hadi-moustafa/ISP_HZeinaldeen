import { useEffect, useMemo, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { useStaff } from '../context/StaffContext'
import { listTechnicianOpenTasks, listTechnicianFinishedTasks, countTasks } from '../lib/api/tasks'
import { listProducts } from '../lib/api/products'
import { compareTasks } from '../lib/tasks'
import type { TaskWithRelations } from '../types/tasks'
import type { Product } from '../types/reference'
import { AppHeader } from '../components/AppHeader'
import { TaskBody, TaskHeading, TaskMapPin, TaskMeta, TaskOrders } from '../components/tasks/TaskDetails'
import { TaskWorkSection } from '../components/tasks/TaskWork'
import { cardClass } from '../lib/uiClasses'

function TaskCard({
  task,
  products,
  onChanged,
}: {
  task: TaskWithRelations
  products: Product[]
  onChanged: () => void
}) {
  return (
    <div className="space-y-2 rounded-xl border border-neutral-200 bg-white p-3">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <TaskHeading task={task} />
        </div>
        <TaskMapPin task={task} />
      </div>
      {/* The report is edited below, so it isn't shown twice. */}
      <TaskBody task={{ ...task, report: null }} />
      <TaskWorkSection task={task} products={products} onChanged={onChanged} />
      <TaskMeta task={task} />
    </div>
  )
}

// The only page a technician account can open: their tasks (assigned to
// them, or to nobody), highest priority first.
export function MyTasksPage() {
  const { staff } = useStaff()
  const [open, setOpen] = useState<TaskWithRelations[]>([])
  const [finished, setFinished] = useState<TaskWithRelations[]>([])
  const [doneCount, setDoneCount] = useState(0)
  const [products, setProducts] = useState<Product[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [finishedOpen, setFinishedOpen] = useState(false)

  async function refresh() {
    if (!staff) return
    try {
      const [o, f, done] = await Promise.all([
        listTechnicianOpenTasks(staff.id),
        listTechnicianFinishedTasks(staff.id),
        countTasks(['done'], staff.id),
      ])
      setOpen(o)
      setFinished(f)
      setDoneCount(done)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load tasks')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    refresh()
    listProducts()
      .then((rows) => setProducts(rows.filter((p) => p.is_active)))
      .catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [staff?.id])

  const sorted = useMemo(() => [...open].sort(compareTasks), [open])

  return (
    <div className="min-h-screen bg-neutral-50">
      <AppHeader title="Tasks">
        <main className="p-3">
          <div className="mb-3 grid grid-cols-2 gap-2">
            <div className="rounded-xl border border-neutral-200 bg-white px-3 py-2">
              <p className="text-2xl font-bold tabular-nums text-neutral-900">{open.length}</p>
              <p className="text-xs text-neutral-500">Yet to be done</p>
            </div>
            <div className="rounded-xl border border-neutral-200 bg-white px-3 py-2">
              <p className="text-2xl font-bold tabular-nums text-emerald-600">{doneCount}</p>
              <p className="text-xs text-neutral-500">Done</p>
            </div>
          </div>

          {error && <p className="mb-3 text-sm text-red-600">{error}</p>}
          {loading && <p className="text-sm text-neutral-500">Loading…</p>}
          {!loading && sorted.length === 0 && (
            <p className={`${cardClass} text-sm text-neutral-500`}>No tasks right now.</p>
          )}

          <div className="space-y-2">
            {sorted.map((task) => (
              // key includes updated_at so the card's local report text resets
              // to the saved value after each refresh.
              <TaskCard key={`${task.id}:${task.updated_at}`} task={task} products={products} onChanged={refresh} />
            ))}
          </div>

          {finished.length > 0 && (
            <div className="mt-4">
              <button
                onClick={() => setFinishedOpen((v) => !v)}
                aria-expanded={finishedOpen}
                className="flex w-full items-center justify-between rounded-xl bg-emerald-50 px-3 py-2.5 text-sm font-semibold text-emerald-800"
              >
                Finished by me ({finished.length}
                {finished.length === 50 ? ', latest' : ''})
                <ChevronDown size={16} className={`transition-transform duration-200 ${finishedOpen ? 'rotate-180' : ''}`} />
              </button>
              {finishedOpen && (
                <div className="mt-1.5 space-y-1.5">
                  {finished.map((task) => (
                    <div key={task.id} className="space-y-1.5 rounded-xl border border-neutral-200 bg-white p-3">
                      <div className="flex items-start gap-2">
                        <div className="min-w-0 flex-1">
                          <TaskHeading task={task} />
                        </div>
                        <TaskMapPin task={task} />
                      </div>
                      <TaskBody task={task} />
                      <TaskOrders orders={task.task_product_orders} />
                      <TaskMeta task={task} />
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </main>
      </AppHeader>
    </div>
  )
}
