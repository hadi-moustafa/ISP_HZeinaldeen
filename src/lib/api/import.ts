// Excel import: the database side. Parsing and normalising live in
// src/lib/import/ (pure, tested against the real exports); this file loads
// what the preview needs to compare against, commits, verifies, and builds
// the reconciliation report.
//
// A subscriber is identified by (company, username), never username alone:
// each ISP panel numbers its own users, and the same username at two
// companies is two different people (see 0040_import_per_company.sql).

import { supabase } from '../supabase'
import { fetchAllRows } from './fetchAll'
import { normalizePhone } from '../phone'
import type { Company, Collector, ServiceWithCompany } from '../../types/reference'
import type { ImportBatchRow, ImportLog } from '../../types/import'
import {
  countBy,
  type CanonicalRecord,
  type NormalizeResult,
  type ReportNote,
  type RowReject,
} from '../import/normalize'
import type { ProviderProfile } from '../import/providers'

const key = (s: string) => s.trim().toLowerCase()

// --- reference data -----------------------------------------------------------

export interface ExistingSubscriberSnapshot {
  id: string
  external_username: string
  name: string
  phone: string | null
  expiry_date: string | null
  connection_status: string
  service_id: string | null
  price: number | null
}

export interface ImportReferenceData {
  company: Company
  companies: Company[]
  services: ServiceWithCompany[] // this company's services only
  collectors: Collector[]
  existingByUsername: Map<string, ExistingSubscriberSnapshot> // this company only
  // Every MAC in the app (any company) -> who has it
  macOwners: Map<string, { id: string; company_id: string | null; username: string | null; name: string }>
}

export async function loadImportReferenceData(companyId: string): Promise<ImportReferenceData> {
  const [companiesRes, servicesRes, collectorsRes, existing, macs] = await Promise.all([
    supabase.from('companies').select('*').order('name'),
    supabase.from('services').select('*, companies(name)').eq('comp_id', companyId).order('name'),
    supabase.from('collectors').select('*').order('name'),
    fetchAllRows<ExistingSubscriberSnapshot>((from, to) =>
      supabase
        .from('subscribers')
        .select('id, external_username, name, phone, expiry_date, connection_status, service_id, price')
        .eq('company_id', companyId)
        .not('external_username', 'is', null)
        .order('id')
        .range(from, to),
    ),
    fetchAllRows<{ id: string; company_id: string | null; external_username: string | null; name: string; mac_address: string }>(
      (from, to) =>
        supabase
          .from('subscribers')
          .select('id, company_id, external_username, name, mac_address')
          .not('mac_address', 'is', null)
          .order('id')
          .range(from, to),
    ),
  ])
  if (companiesRes.error) throw companiesRes.error
  if (servicesRes.error) throw servicesRes.error
  if (collectorsRes.error) throw collectorsRes.error

  const companies = companiesRes.data as Company[]
  const company = companies.find((c) => c.id === companyId)
  if (!company) throw new Error('That company no longer exists')

  const macOwners: ImportReferenceData['macOwners'] = new Map()
  for (const m of macs) {
    macOwners.set(m.mac_address.trim().toUpperCase(), {
      id: m.id,
      company_id: m.company_id,
      username: m.external_username,
      name: m.name,
    })
  }

  return {
    company,
    companies,
    services: servicesRes.data as unknown as ServiceWithCompany[],
    collectors: collectorsRes.data as Collector[],
    existingByUsername: new Map(existing.map((s) => [key(s.external_username), s])),
    macOwners,
  }
}

// --- plan: which rows import, which are rejected and why ----------------------

export interface ImportPlan {
  accepted: CanonicalRecord[]
  rejects: RowReject[] // core data missing: the row isn't imported
  // Values left out of rows that still import (non-core data missing or
  // unreadable), plus file-level column flags. Shown in the "Skip" popup.
  skipped: ReportNote[]
  // Service names in the file with no service of that name under this
  // company (and no mapping picked in the preview). Their rows import
  // without a service unless the admin maps or creates one.
  unresolvedServices: string[]
  serviceIdFor: (r: CanonicalRecord) => string | null
  existingFor: (r: CanonicalRecord) => ExistingSubscriberSnapshot | null
}

// serviceOverrides: file service name (lower-cased) -> service id, picked or
// created by the admin in the preview for a name that doesn't match.
export function planImport(
  normalized: NormalizeResult,
  ref: ImportReferenceData,
  serviceOverrides: Record<string, string>,
): ImportPlan {
  const serviceByName = new Map(ref.services.map((s) => [key(s.name), s.id]))
  const serviceIdFor = (r: CanonicalRecord) =>
    r.service ? (serviceByName.get(key(r.service)) ?? serviceOverrides[key(r.service)] ?? null) : null
  const existingFor = (r: CanonicalRecord) => ref.existingByUsername.get(key(r.username)) ?? null

  const unresolved = new Set<string>()
  const skipped: ReportNote[] = normalized.notes.filter((n) => n.kind === 'skipped')
  const accepted: CanonicalRecord[] = []
  for (const rec of normalized.records) {
    let r = rec
    if (r.service && !serviceIdFor(r)) {
      unresolved.add(r.service)
      skipped.push({
        row: r.row,
        username: r.username,
        column: 'Service',
        kind: 'skipped',
        from: r.service,
        message: `no such service under ${ref.company.name}: imported without one (existing subscribers keep theirs)`,
      })
    }
    if (r.mac) {
      const owner = ref.macOwners.get(r.mac)
      const self = existingFor(r)
      if (owner && owner.id !== self?.id) {
        const where = ref.companies.find((c) => c.id === owner.company_id)?.name ?? 'no company'
        skipped.push({
          row: r.row,
          username: r.username,
          column: 'Mac Address',
          kind: 'skipped',
          from: r.mac,
          message: `already belongs to ${owner.name} (${owner.username ?? 'no username'}, ${where}): MAC left empty`,
        })
        r = { ...r, mac: null }
      }
    }
    accepted.push(r)
  }
  skipped.sort((a, b) => a.row - b.row)
  return {
    accepted,
    rejects: normalized.rejects,
    skipped,
    unresolvedServices: [...unresolved],
    serviceIdFor,
    existingFor,
  }
}

// --- what a re-import would change on existing subscribers --------------------

export type ProtectedField = 'expiry' | 'status' | 'service' | 'price'

export interface ImportOptions {
  update_expiry: boolean
  update_status: boolean
  update_service: boolean
  update_price: boolean
}

export interface ExistingRowChange {
  record: CanonicalRecord
  changes: { field: 'name' | 'phone' | ProtectedField; from: string; to: string }[]
}

// Same rules as the RPC: blank never wipes, a 0 price is not a price,
// phones compared after normalisation.
export function diffExistingRows(plan: ImportPlan, ref: ImportReferenceData): ExistingRowChange[] {
  const serviceName = new Map(ref.services.map((s) => [s.id, s.name]))
  const out: ExistingRowChange[] = []
  for (const r of plan.accepted) {
    const current = plan.existingFor(r)
    if (!current) continue
    const changes: ExistingRowChange['changes'] = []
    if (r.name !== current.name) changes.push({ field: 'name', from: current.name, to: r.name })
    const phone = normalizePhone(r.phone)
    if (phone && phone !== current.phone) changes.push({ field: 'phone', from: current.phone ?? '—', to: phone })
    if (r.expiryDate && r.expiryDate !== current.expiry_date)
      changes.push({ field: 'expiry', from: current.expiry_date ?? '—', to: r.expiryDate })
    const status = r.blocked ? 'suspended' : 'active'
    if (status !== current.connection_status) changes.push({ field: 'status', from: current.connection_status, to: status })
    const serviceId = plan.serviceIdFor(r)
    if (serviceId && serviceId !== current.service_id)
      changes.push({
        field: 'service',
        from: (current.service_id && serviceName.get(current.service_id)) || '—',
        to: serviceName.get(serviceId) ?? r.service,
      })
    if (r.price && r.price > 0 && r.price !== Number(current.price ?? 0))
      changes.push({ field: 'price', from: current.price ? String(current.price) : '—', to: String(r.price) })
    if (changes.length) out.push({ record: r, changes })
  }
  return out
}

// --- commit -------------------------------------------------------------------

export function buildBatchRows(plan: ImportPlan, ref: ImportReferenceData): ImportBatchRow[] {
  const collectorByName = new Map(ref.collectors.map((c) => [key(c.name), c]))
  return plan.accepted.map((r) => {
    const collector = r.collector ? collectorByName.get(key(r.collector)) : undefined
    return {
      external_username: r.username,
      name: r.name,
      phone: r.phone,
      phone_raw: r.phoneRaw,
      notes: r.note,
      connection_status: r.blocked ? 'suspended' : 'active',
      expiry_date: r.expiryDate,
      connection_date: r.connectionDate,
      service_id: plan.serviceIdFor(r),
      company_id: ref.company.id,
      owner_name: r.reseller,
      has_collector: Boolean(collector),
      default_collector_id: collector?.id ?? null,
      // Address column -> the addresses list (matched/created by name);
      // Region -> a region under that address. Same as before 0040.
      address: r.address ? { line1: r.address, region: r.address } : null,
      region_name: r.region,
      building: r.building,
      password: r.password,
      switch: r.switchValue,
      mac_address: r.mac,
      price: r.price,
      balance: r.balance,
      nationality: r.nationality,
      daily_quota: r.dailyQuota,
      daily_free_quota: r.dailyFreeQuota,
      used_quota: r.usedQuota,
    }
  })
}

export type RowOutcome = 'inserted' | 'updated' | 'unchanged'

export interface ImportResult {
  created: number
  updated: number
  unchanged: number
  skipped: number
  outcomes: { username: string; outcome: RowOutcome }[]
}

export async function importSubscribersBatch(args: {
  rows: ImportBatchRow[]
  companyId: string
  filename: string
  staffId: string | null
  rowsTotal: number
  rejects: RowReject[]
  options: ImportOptions
  report: ImportReport
}): Promise<ImportResult> {
  const { data, error } = await supabase.rpc('import_subscribers_batch', {
    p_rows: args.rows,
    p_staff_id: args.staffId,
    p_filename: args.filename,
    p_rows_total: args.rowsTotal,
    p_skipped: args.rejects.map((r) => ({ row: r.row, username: r.username || '(blank)', reason: r.reasons.join('; ') })),
    p_options: args.options,
    p_company_id: args.companyId,
    p_report: args.report,
  })
  if (error) throw error
  return data as ImportResult
}

// --- reconciliation report ----------------------------------------------------

export interface ImportReport {
  mode: 'dry-run' | 'committed'
  filename: string
  company: string
  provider: string
  generated_at: string
  columns: string[]
  counts: {
    read: number
    inserted: number | null // null on a dry run (not known until commit)
    updated: number | null
    unchanged: number | null
    rejected: number
    // dry run only: what the preview expects
    expected_new: number
    expected_existing: number
  }
  balanced: boolean | null
  rejects: RowReject[]
  skipped: ReportNote[]
  notes: ReportNote[]
  service_counts: Record<string, number>
  reseller_counts: Record<string, number>
  options: ImportOptions
  outcomes?: ImportResult['outcomes']
}

export function buildReport(args: {
  filename: string
  company: Company
  profile: ProviderProfile
  columns: string[]
  readCount: number
  plan: ImportPlan
  notes: ReportNote[]
  options: ImportOptions
  result?: ImportResult
}): ImportReport {
  const { plan, result } = args
  const counts = {
    read: args.readCount,
    inserted: result?.created ?? null,
    updated: result?.updated ?? null,
    unchanged: result?.unchanged ?? null,
    rejected: plan.rejects.length,
    expected_new: plan.accepted.filter((r) => !plan.existingFor(r)).length,
    expected_existing: plan.accepted.filter((r) => plan.existingFor(r)).length,
  }
  const all = [...plan.accepted]
  return {
    mode: result ? 'committed' : 'dry-run',
    filename: args.filename,
    company: args.company.name,
    provider: args.profile.key,
    generated_at: new Date().toISOString(),
    columns: args.columns,
    counts,
    balanced: result
      ? counts.read === result.created + result.updated + result.unchanged + counts.rejected
      : counts.read === counts.expected_new + counts.expected_existing + counts.rejected,
    rejects: plan.rejects,
    skipped: plan.skipped,
    notes: args.notes,
    service_counts: countBy(all, (r) => r.service || null),
    reseller_counts: countBy(all, (r) => r.reseller),
    options: args.options,
    outcomes: result?.outcomes,
  }
}

export function downloadJson(filename: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

// --- verify: re-read the database and compare with the file -------------------

export interface VerifyResult {
  expected: number
  found: number
  diffs: { username: string; field: string; expected: string; actual: string }[]
  skipped: string[] // fields deliberately not compared, and why
}

interface StoredRow {
  external_username: string
  name: string
  phone: string | null
  phone_raw: string | null
  notes: string | null
  password: string | null
  switch: string | null
  mac_address: string | null
  building: string | null
  balance: number | null
  nationality: string | null
  connection_date: string | null
  expiry_date: string | null
  connection_status: string
  service_id: string | null
  daily_quota: number | null
  daily_free_quota: number | null
  used_quota: number | null
  owners: { name: string } | null
  addresses: { name: string } | null
  regions: { name: string } | null
}

const ownerKey = (s: string | null | undefined) => (s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

// For every imported row: the subscriber exists under this company and each
// field the import writes holds the expected value. Fields that a re-import
// deliberately leaves alone (unticked options; blank in the file never
// wipes) are only compared where the import would have written them.
export async function verifyImport(
  companyId: string,
  plan: ImportPlan,
  options: ImportOptions,
  outcomes: ImportResult['outcomes'],
): Promise<VerifyResult> {
  const stored = await fetchAllRows<StoredRow>((from, to) =>
    supabase
      .from('subscribers')
      .select(
        'external_username, name, phone, phone_raw, notes, password, switch, mac_address, building, balance, nationality, connection_date, expiry_date, connection_status, service_id, daily_quota, daily_free_quota, used_quota, owners(name), addresses(name), regions(name)',
      )
      .eq('company_id', companyId)
      .not('external_username', 'is', null)
      .order('id')
      .range(from, to),
  )
  const byUser = new Map(stored.map((s) => [key(s.external_username), s]))
  const inserted = new Set(outcomes.filter((o) => o.outcome === 'inserted').map((o) => key(o.username)))
  const diffs: VerifyResult['diffs'] = []
  let found = 0

  for (const r of plan.accepted) {
    const s = byUser.get(key(r.username))
    if (!s) {
      diffs.push({ username: r.username, field: '(row)', expected: 'present', actual: 'missing' })
      continue
    }
    found++
    const isNew = inserted.has(key(r.username))
    const cmp = (field: string, expected: unknown, actual: unknown, when = true) => {
      if (!when) return
      const e = expected == null ? '' : String(expected)
      const a = actual == null ? '' : String(actual)
      if (e !== a) diffs.push({ username: r.username, field, expected: e || '—', actual: a || '—' })
    }
    // "blank in the file never wipes" -> only compare when the file has a value (or the row is new)
    const given = (v: unknown) => isNew || (v !== null && v !== undefined)
    cmp('name', r.name, s.name)
    cmp('phone', normalizePhone(r.phone), s.phone, given(r.phone))
    cmp('phone_raw', r.phoneRaw, s.phone_raw, given(r.phoneRaw))
    cmp('notes', r.note, s.notes, given(r.note))
    cmp('password', r.password, s.password, given(r.password))
    cmp('switch', r.switchValue, s.switch, given(r.switchValue))
    cmp('mac_address', r.mac, s.mac_address, given(r.mac))
    cmp('building', r.building, s.building, given(r.building))
    cmp('balance', r.balance === null ? null : Number(r.balance), s.balance === null ? null : Number(s.balance), given(r.balance))
    cmp('nationality', r.nationality, s.nationality, given(r.nationality))
    cmp('connection_date', r.connectionDate, s.connection_date, given(r.connectionDate))
    cmp('daily_quota', r.dailyQuota, s.daily_quota, given(r.dailyQuota))
    cmp('daily_free_quota', r.dailyFreeQuota, s.daily_free_quota, given(r.dailyFreeQuota))
    cmp('used_quota', r.usedQuota, s.used_quota, given(r.usedQuota))
    cmp('address', r.address?.toLowerCase(), s.addresses?.name.toLowerCase(), given(r.address))
    cmp('region', r.region?.toLowerCase(), s.regions?.name.toLowerCase(), given(r.region) && !!r.address)
    cmp('owner', ownerKey(r.reseller), ownerKey(s.owners?.name), given(r.reseller))
    cmp('expiry_date', r.expiryDate, s.expiry_date, (isNew || options.update_expiry) && given(r.expiryDate))
    cmp('connection_status', r.blocked ? 'suspended' : 'active', s.connection_status, isNew || options.update_status)
    // No service in the file: an existing subscriber keeps theirs.
    cmp('service', plan.serviceIdFor(r), s.service_id, isNew || (options.update_service && plan.serviceIdFor(r) !== null))
  }

  const skipped: string[] = []
  if (!options.update_expiry) skipped.push('expiry (existing subscribers): left as the app has it, not ticked')
  if (!options.update_status) skipped.push('status (existing subscribers): left as the app has it, not ticked')
  if (!options.update_service) skipped.push('service (existing subscribers): left as the app has it, not ticked')
  skipped.push('price: a 0 in the file means "no custom price", so it is not compared')
  skipped.push('address/region/owner: compared by name, ignoring case (the lists merge "Jorn"/"jorn")')

  return { expected: plan.accepted.length, found, diffs, skipped }
}

export async function listImportLogs() {
  const { data, error } = await supabase
    .from('import_logs')
    .select('*, companies(name)')
    .order('created_at', { ascending: false })
    .limit(20)
  if (error) throw error
  return data as ImportLog[]
}
