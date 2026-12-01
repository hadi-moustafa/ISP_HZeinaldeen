import { postponeInvoice, createPeriodInvoice, computeInvoiceAmount, payServiceLine } from './api/invoices'
import { round2 } from './money'
import { listMonthlyLog } from './api/reports'
import type { SubscriberWithRelations } from '../types/subscribers'
import type { MonthlyLogRow } from '../types/reports'

// Shared by the dashboard's search results and the subscriber list (see
// components/subscriber/SubscriberRow.tsx).

export function currentPeriodMonth() {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`
}

// One status rule for every screen (subscriber list, dashboard search,
// Dabdabeh, invoices):
//   overdue   red     owes money whose due date has passed
//                     (subscribers.debt, kept by the DB -- see 0030)
//   partial   orange  some of this month's bill paid
//   postponed orange  this month's bill pushed to a later date
//   paid      green   this month's bill paid (or forgiven)
//   due       grey    billed this month, not paid yet, not late yet
//   none      grey    no bill this month
// A partial payment reads orange even when late -- "some money's come in"
// is kept distinct from "paid nothing" (client's earlier explicit ask).
export type BillingKey = 'overdue' | 'partial' | 'postponed' | 'paid' | 'due' | 'none'

export function billingKeyFor(log: MonthlyLogRow | undefined, debt: number): BillingKey {
  if (log?.status === 'partial') return 'partial'
  if (debt > 0) return 'overdue'
  if (!log) return 'none'
  if (log.status === 'paid' || log.status === 'waived') return 'paid'
  if (log.status === 'postponed') return 'postponed'
  return 'due'
}

const DOT_COLORS: Record<BillingKey, string> = {
  overdue: 'bg-red-500',
  partial: 'bg-orange-500',
  postponed: 'bg-orange-500',
  paid: 'bg-emerald-500',
  due: 'bg-neutral-300',
  none: 'bg-neutral-300',
}

export function statusDotColor(log: MonthlyLogRow | undefined, debt: number): string {
  return DOT_COLORS[billingKeyFor(log, debt)]
}

// Whole-row colour on the subscriber list and dashboard (client request):
// paid / forgiven rows are green, overdue (debt) rows red. The rest stay
// white and keep only their dot.
const ROW_COLORS: Record<BillingKey, string> = {
  overdue: 'border-red-300 bg-red-100',
  partial: 'border-neutral-200 bg-white',
  postponed: 'border-neutral-200 bg-white',
  paid: 'border-emerald-300 bg-emerald-100',
  due: 'border-neutral-200 bg-white',
  none: 'border-neutral-200 bg-white',
}

export function statusRowColor(log: MonthlyLogRow | undefined, debt: number): string {
  return ROW_COLORS[billingKeyFor(log, debt)]
}

// Expiry is shown (and sorted) as day-of-month only -- billing is anchored
// to a day, not a date. getUTCDate() on the DATE string, never getDate(),
// which shifts a day west of UTC.
export function expiryDay(expiryDate: string | null): number | null {
  return expiryDate ? new Date(expiryDate + 'T00:00:00Z').getUTCDate() : null
}

// Press-and-hold Pay on the subscriber list: pays what's left of this month's
// bill (which includes anything carried into it) in cash, credited to the
// subscriber's own collector, without the popup. Returns the amount recorded
// (0 if someone else already paid it since this page loaded -- pay_service_line
// caps at what's really owed), or why nothing was charged: not active, no
// service, or nothing left to pay this month.
export async function quickPay(
  sub: SubscriberWithRelations,
  log: MonthlyLogRow | undefined,
  staffId: string | null,
): Promise<{ applied: number } | { blocked: string }> {
  if (sub.connection_status !== 'active') return { blocked: `${sub.name} is ${sub.connection_status}, not charged` }
  if (!sub.service_id) return { blocked: `${sub.name} has no service, not charged` }
  if (log?.status === 'paid' || log?.status === 'waived') return { blocked: `${sub.name} has nothing left to pay this month` }
  const amount = round2(
    log ? Math.max(log.amount_due - log.amount_paid, 0) : await computeInvoiceAmount(sub.id, currentPeriodMonth()),
  )
  if (amount <= 0) return { blocked: `${sub.name} has nothing left to pay this month` }
  // Local getters, never toISOString() -- same reason as quickPostpone.
  const now = new Date()
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const result = await payServiceLine({
    subscriberId: sub.id,
    amount,
    choice: null,
    newPrice: false,
    paymentDate: today,
    method: 'cash',
    note: null,
    collectorId: sub.default_collector_id,
    staffId,
  })
  return { applied: result.applied }
}

// Smallest expiry day first (client instruction: every list reads smallest
// to largest), no-expiry subscribers last, ties broken by name.
export function compareByExpiryDay(a: SubscriberWithRelations, b: SubscriberWithRelations): number {
  const aDay = expiryDay(a.expiry_date)
  const bDay = expiryDay(b.expiry_date)
  if (aDay !== bDay) {
    if (aDay === null) return 1
    if (bDay === null) return -1
    return aDay - bDay
  }
  return a.name.localeCompare(b.name)
}

// Quick postpone -- days-from-now rather than an absolute date, per
// explicit ask ("how much will this user be postponed... make it in
// days"). Creates the current period's invoice on demand first if one
// doesn't exist yet (same on-demand pattern PaymentModal uses), since
// postpone_invoice needs a real invoice row to act on. Returns true if a
// postponement was actually saved, so the caller knows to refresh.
export async function quickPostpone(
  sub: SubscriberWithRelations,
  log: MonthlyLogRow | undefined,
  staffId: string | null,
  source: string,
): Promise<boolean> {
  const daysStr = window.prompt(`Postpone ${sub.name}'s payment by how many days?`)
  if (!daysStr) return false
  const days = Number(daysStr)
  if (!Number.isFinite(days) || days <= 0) {
    window.alert('Enter a whole number of days greater than 0.')
    return false
  }
  if (!log && sub.service_id) {
    const period = currentPeriodMonth()
    await createPeriodInvoice(sub.id, sub.service_id, period)
    const rows = await listMonthlyLog(period)
    log = rows.find((row) => row.subscriber_id === sub.id)
  }
  if (!log?.invoice_id) {
    window.alert('This subscriber has no billable invoice to postpone.')
    return false
  }
  // Local getters/setters throughout -- never toISOString() for a
  // date-only value, since it converts to UTC first and silently rolls
  // the date back a day anywhere east of UTC (the same class of bug
  // the Excel importer hit; see formatDateLocal in lib/api/import.ts).
  const base = log.due_date ? new Date(`${log.due_date}T00:00:00`) : new Date()
  base.setDate(base.getDate() + days)
  const y = base.getFullYear()
  const m = String(base.getMonth() + 1).padStart(2, '0')
  const d = String(base.getDate()).padStart(2, '0')
  await postponeInvoice(log.invoice_id, `${y}-${m}-${d}`, `Postponed ${days} day(s) from the ${source}`, staffId)
  return true
}
