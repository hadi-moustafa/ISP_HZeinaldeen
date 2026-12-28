import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useStaff } from '../../context/StaffContext'
import { createService } from '../../lib/api/services'
import { listCompanies } from '../../lib/api/companies'
import { logActivity } from '../../lib/api/activityLog'
import {
  loadImportReferenceData,
  planImport,
  diffExistingRows,
  buildBatchRows,
  buildReport,
  downloadJson,
  importSubscribersBatch,
  verifyImport,
  listImportLogs,
  type ImportReferenceData,
  type ImportOptions,
  type ImportResult,
  type ProtectedField,
  type VerifyResult,
} from '../../lib/api/import'
import { normalizeSheet, readSheet, type NormalizeResult, type NoteKind, type ReportNote, type SheetData } from '../../lib/import/normalize'
import { missingCoreColumns, profileForCompany, type ProviderProfile } from '../../lib/import/providers'
import { Modal } from '../../components/Modal'
import type { Company } from '../../types/reference'
import type { ImportLog } from '../../types/import'
import { inputClass, primaryButtonClass, secondaryButtonClass, cardClass } from '../../lib/uiClasses'

type Step = 'upload' | 'preview' | 'result'

const NO_OPTIONS: ImportOptions = { update_expiry: false, update_status: false, update_service: false, update_price: false }

const NOTE_LABELS: Record<NoteKind, string> = {
  null_conversion: '"None" / "N/A" / blank-looking value stored as empty',
  assumed_country_code: 'Local phone number: +961 assumed',
  phone_not_normalised: 'Phone kept as written only (not a usable number)',
  truncation: 'Time of day dropped (dates are stored as dates)',
  nationality_mapped: 'Nationality mapped to Lebanese / Syrian',
  nationality_unknown: 'Nationality not Lebanese / Syrian: left empty',
  mac_case: 'MAC address upper-cased',
  skipped: 'Missing or unreadable: left empty, row still imported',
  warning: 'Unusual values to check',
}

function beirutToday() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Beirut' })
}

export function ImportPage() {
  const { staff } = useStaff()
  const fileInputRef = useRef<HTMLInputElement>(null)

  const [step, setStep] = useState<Step>('upload')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [logs, setLogs] = useState<ImportLog[]>([])
  const [companies, setCompanies] = useState<Company[]>([])
  const [companyId, setCompanyId] = useState('')

  const [filename, setFilename] = useState('')
  const [sheet, setSheet] = useState<SheetData | null>(null)
  const [profile, setProfile] = useState<ProviderProfile | null>(null)
  const [normalized, setNormalized] = useState<NormalizeResult | null>(null)
  const [ref, setRef] = useState<ImportReferenceData | null>(null)

  // file service name (lower-cased) -> service id, for a name with no match
  const [serviceOverrides, setServiceOverrides] = useState<Record<string, string>>({})
  const [newServiceForm, setNewServiceForm] = useState<Record<string, { sell_price: string; paid_price: string }>>({})
  // Which app-managed fields a re-import may overwrite on EXISTING
  // subscribers. All off by default (see 0032).
  const [options, setOptions] = useState<ImportOptions>(NO_OPTIONS)

  const [result, setResult] = useState<ImportResult | null>(null)
  const [verify, setVerify] = useState<VerifyResult | null>(null)
  // The "what's missing" popup; 'confirm' = opened from Confirm, so it
  // offers Skip & import.
  const [skipPopup, setSkipPopup] = useState<null | 'view' | 'confirm'>(null)

  useEffect(() => {
    listImportLogs().then(setLogs).catch(() => {})
    listCompanies()
      .then((cs) => setCompanies(cs as Company[]))
      .catch(() => {})
  }, [])

  function reset() {
    setStep('upload')
    setFilename('')
    setSheet(null)
    setProfile(null)
    setNormalized(null)
    setRef(null)
    setServiceOverrides({})
    setNewServiceForm({})
    setOptions(NO_OPTIONS)
    setResult(null)
    setVerify(null)
    setSkipPopup(null)
    setError(null)
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  async function handleFile(file: File) {
    if (!companyId) return
    setLoading(true)
    setError(null)
    try {
      const data = readSheet(await file.arrayBuffer())
      if (data.headers.length === 0) throw new Error('No columns found in this file')
      const p = profileForCompany(companyId)
      const n = normalizeSheet(data, p, beirutToday())
      setFilename(file.name)
      setSheet(data)
      setProfile(p)
      setNormalized(n)
      if (missingCoreColumns(n.columns).length === 0) setRef(await loadImportReferenceData(companyId))
      setStep('preview')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to read the file')
    } finally {
      setLoading(false)
    }
  }

  const plan = useMemo(
    () => (normalized && ref ? planImport(normalized, ref, serviceOverrides) : null),
    [normalized, ref, serviceOverrides],
  )

  if (step === 'upload' || !sheet || !normalized || !profile) return renderUpload()

  // Only a missing core column (Username / Name) stops the import; any other
  // column difference is flagged and skipped.
  if (missingCoreColumns(normalized.columns).length > 0 || !ref || !plan) return renderColumnError()

  const company = ref.company
  const existingChanges = diffExistingRows(plan, ref)
  const protectedCounts: Record<ProtectedField, number> = { expiry: 0, status: 0, service: 0, price: 0 }
  for (const c of existingChanges) {
    for (const ch of c.changes) if (ch.field in protectedCounts) protectedCounts[ch.field as ProtectedField] += 1
  }
  const newCount = plan.accepted.filter((r) => !plan.existingFor(r)).length
  const existingCount = plan.accepted.length - newCount

  const report = (res?: ImportResult) =>
    buildReport({
      filename,
      company,
      profile,
      columns: sheet.headers,
      readCount: sheet.rows.length,
      plan,
      notes: normalized.notes,
      options,
      result: res,
    })
  const reportName = (mode: string) =>
    `import-${profile.key}-${filename.replace(/\.[^.]+$/, '').replace(/[^\w-]+/g, '_')}-${mode}.json`

  async function createServiceForName(serviceName: string) {
    const k = serviceName.trim().toLowerCase()
    const draft = newServiceForm[k]
    if (!draft?.sell_price || !draft.paid_price) {
      setError('Fill in both prices before creating the service.')
      return
    }
    setLoading(true)
    setError(null)
    try {
      const service = await createService({
        comp_id: company.id,
        name: serviceName,
        sell_price: Number(draft.sell_price),
        paid_price: Number(draft.paid_price),
        is_active: true,
      })
      setRef((prev) => (prev ? { ...prev, services: [...prev.services, { ...service, companies: { name: company.name } }] } : prev))
      setServiceOverrides((prev) => ({ ...prev, [k]: service.id }))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create service')
    } finally {
      setLoading(false)
    }
  }

  async function handleConfirm() {
    if (!plan || !ref) return
    setSkipPopup(null)
    setLoading(true)
    setError(null)
    try {
      const dry = report()
      const res = await importSubscribersBatch({
        rows: buildBatchRows(plan, ref),
        companyId: company.id,
        filename,
        staffId: staff?.id ?? null,
        rowsTotal: sheet!.rows.length,
        rejects: plan.rejects,
        options,
        report: dry,
      })
      logActivity(
        staff?.id ?? null,
        `${staff?.username ?? 'Someone'} imported ${filename} for ${company.name}: ${res.created} created, ${res.updated} updated, ${res.unchanged} unchanged, ${res.skipped} rejected`,
        'import',
      )
      setResult(res)
      setStep('result')
      setVerify(await verifyImport(company.id, plan, options, res.outcomes))
      listImportLogs().then(setLogs).catch(() => {})
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Import failed; nothing was saved')
    } finally {
      setLoading(false)
    }
  }

  async function runVerify() {
    if (!plan || !result) return
    setLoading(true)
    try {
      setVerify(await verifyImport(company.id, plan, options, result.outcomes))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Verification failed')
    } finally {
      setLoading(false)
    }
  }

  if (step === 'result' && result) return renderResult()
  return renderPreview()

  // --- views ------------------------------------------------------------------

  function renderUpload() {
    const chosen = companyId ? profileForCompany(companyId) : null
    return (
      <div>
        <h1 className="mb-4 text-lg font-semibold text-neutral-900">Import subscribers from Excel</h1>
        <div className={cardClass}>
          <p className="mb-4 text-sm text-neutral-600">
            Pick the company first, then upload its export from the ISP panel (.xlsx). The same username at two
            companies is two different people, so a file only ever updates its own company's subscribers. Nothing
            is saved until you confirm the preview.
          </p>
          {error && <p className="mb-4 text-sm text-red-600">{error}</p>}
          <label className="mb-1 block text-sm font-medium text-neutral-700">Company</label>
          <select
            value={companyId}
            onChange={(e) => setCompanyId(e.target.value)}
            className={`${inputClass} mb-2`}
            disabled={loading}
          >
            <option value="">Choose the company this file is from…</option>
            {companies.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          {chosen && (
            <p className="mb-4 text-xs text-neutral-500">
              Expected columns ({chosen.label}, {chosen.columns.length}): {chosen.columns.join(', ')}
            </p>
          )}
          <input
            ref={fileInputRef}
            type="file"
            accept=".xlsx,.xls"
            disabled={loading || !companyId}
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) handleFile(file)
            }}
            className="block w-full text-sm text-neutral-700 file:mr-3 file:rounded-md file:border-0 file:bg-blue-600 file:px-4 file:py-2.5 file:text-sm file:font-medium file:text-white disabled:opacity-50"
          />
          {loading && <p className="mt-3 text-sm text-neutral-500">Reading file…</p>}
        </div>

        {logs.length > 0 && (
          <div className="mt-6">
            <h2 className="mb-2 text-sm font-semibold text-neutral-700">Recent imports</h2>
            <div className="space-y-2">
              {logs.map((log) => (
                <div key={log.id} className={`${cardClass} text-sm`}>
                  <p className="font-medium text-neutral-900">
                    {log.filename}
                    {log.companies && <span className="font-normal text-neutral-500"> · {log.companies.name}</span>}
                  </p>
                  <p className="text-neutral-500">
                    {new Date(log.created_at).toLocaleString()} · {log.rows_created} created · {log.rows_updated} updated
                    {log.rows_unchanged ? ` · ${log.rows_unchanged} unchanged` : ''} · {log.rows_skipped} rejected
                  </p>
                  {log.report != null && (
                    <button
                      type="button"
                      onClick={() => downloadJson(`import-report-${log.created_at.slice(0, 10)}-${log.filename}.json`, log.report)}
                      className="mt-1 text-xs font-medium text-blue-600"
                    >
                      Download report
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    )
  }

  function renderColumnError() {
    const missing = missingCoreColumns(normalized!.columns)
    const companyName = companies.find((x) => x.id === companyId)?.name ?? 'this company'
    return (
      <div>
        <h1 className="mb-4 text-lg font-semibold text-neutral-900">Can't import · {filename}</h1>
        {error && <p className="mb-4 text-sm text-red-600">{error}</p>}
        {missing.length > 0 && (
          <div className="mb-4 rounded-md bg-red-50 p-3 text-sm text-red-700">
            <p className="mb-2">
              Every subscriber needs a username and a name, and this file has no column for:{' '}
              <strong>{missing.join(', ')}</strong>. Check you picked the right company ({companyName}) and the right
              file. Any other missing column is fine: it's skipped and flagged.
            </p>
          </div>
        )}
        <button onClick={reset} className={secondaryButtonClass}>
          Start again
        </button>
      </div>
    )
  }

  function renderNotes() {
    const notes = normalized!.notes.filter((n) => n.kind !== 'skipped')
    const groups = new Map<NoteKind, typeof notes>()
    for (const n of notes) groups.set(n.kind, [...(groups.get(n.kind) ?? []), n])
    if (groups.size === 0) return null
    return (
      <div className="mb-4">
        <h2 className="mb-2 text-sm font-semibold text-neutral-700">What the importer changes or flags</h2>
        <div className="space-y-1.5">
          {[...groups].map(([kind, list]) => (
            <details key={kind} className={`${cardClass} text-sm`}>
              <summary className={`cursor-pointer ${kind === 'warning' ? 'text-orange-700' : 'text-neutral-800'}`}>
                {NOTE_LABELS[kind]} <span className="font-semibold">({list.length})</span>
              </summary>
              <div className="mt-2 max-h-60 space-y-0.5 overflow-y-auto text-xs text-neutral-600">
                {list.map((n, i) => (
                  <p key={i}>
                    Row {n.row} · {n.username || '(blank)'}
                    {n.column ? ` · ${n.column}` : ''}: {n.from !== undefined ? `${n.from}` : ''}
                    {n.to !== undefined ? ` → ${n.to}` : ''}
                    {n.message ? ` ${n.from !== undefined ? '— ' : ''}${n.message}` : ''}
                  </p>
                ))}
              </div>
            </details>
          ))}
        </div>
      </div>
    )
  }

  function renderPreview() {
    const companyServices = ref!.services
    const p = plan!
    return (
      <div>
        <h1 className="mb-1 text-lg font-semibold text-neutral-900">Preview · {filename}</h1>
        <p className="mb-4 text-sm text-neutral-600">
          Company: <strong>{company.name}</strong> ({profile!.label}). Nothing has been saved yet.
        </p>

        {error && <p className="mb-4 text-sm text-red-600">{error}</p>}

        <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Stat label="Rows in file" value={sheet!.rows.length} />
          <Stat label="New subscribers" value={newCount} tone="text-emerald-600" />
          <Stat label={`Already in ${company.name}`} value={existingCount} tone="text-blue-600" />
          <Stat label="Not imported (no username/name)" value={p.rejects.length} tone="text-red-600" />
        </div>

        {(p.skipped.length > 0 || p.rejects.length > 0) && (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-md bg-orange-50 p-3 text-sm text-orange-800">
            <p>
              {skippedRowCount(p.skipped) > 0 && (
                <>
                  <strong>{skippedRowCount(p.skipped)}</strong> row(s) have missing or unreadable data. They still import;
                  only that data is skipped.{' '}
                </>
              )}
              {p.skipped.some((n) => n.row === 1) && <>Some columns differ from {company.name}'s usual export. </>}
              {p.rejects.length > 0 && (
                <>
                  <strong>{p.rejects.length}</strong> row(s) have no username or name and are skipped.
                </>
              )}
            </p>
            <button type="button" onClick={() => setSkipPopup('view')} className={secondaryButtonClass}>
              See what's missing
            </button>
          </div>
        )}

        {p.unresolvedServices.length > 0 && (
          <div className="mb-4">
            <h2 className="mb-1 text-sm font-semibold text-neutral-700">
              Services not found under {company.name}
            </h2>
            <p className="mb-2 text-xs text-neutral-500">
              Rows with these services import without a service (existing subscribers keep theirs) unless you map
              each one to an existing {company.name} service or create it. Plans are never created automatically.
            </p>
            <div className="space-y-2">
              {p.unresolvedServices.map((name) => {
                const k = name.trim().toLowerCase()
                const draft = newServiceForm[k] ?? { sell_price: '', paid_price: '' }
                return (
                  <div key={name} className={cardClass}>
                    <p className="mb-2 text-sm font-medium text-neutral-800">{name}</p>
                    <select
                      value=""
                      onChange={(e) => setServiceOverrides((prev) => ({ ...prev, [k]: e.target.value }))}
                      className={`${inputClass} mb-3`}
                    >
                      <option value="">Map to an existing {company.name} service…</option>
                      {companyServices.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                    <p className="mb-2 text-xs text-neutral-500">— or create it —</p>
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        placeholder="Sell price"
                        value={draft.sell_price}
                        onChange={(e) => setNewServiceForm((prev) => ({ ...prev, [k]: { ...draft, sell_price: e.target.value } }))}
                        className={inputClass}
                      />
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        placeholder="Paid price"
                        value={draft.paid_price}
                        onChange={(e) => setNewServiceForm((prev) => ({ ...prev, [k]: { ...draft, paid_price: e.target.value } }))}
                        className={inputClass}
                      />
                    </div>
                    <button type="button" disabled={loading} onClick={() => createServiceForName(name)} className={`${secondaryButtonClass} mt-2`}>
                      Create & use
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {p.rejects.length > 0 && (
          <details className="mb-4 rounded-md bg-red-50 p-3 text-sm text-red-700" open={p.rejects.length <= 10}>
            <summary className="cursor-pointer font-medium">
              {p.rejects.length} row(s) will not be imported (no username or name)
            </summary>
            <div className="mt-2 max-h-60 space-y-0.5 overflow-y-auto text-xs">
              {p.rejects.map((r) => (
                <p key={`${r.row}-${r.reasons.join()}`}>
                  Row {r.row} · {r.username || '(blank)'}: {r.reasons.join('; ')}
                </p>
              ))}
            </div>
          </details>
        )}

        {renderNotes()}

        {existingChanges.length > 0 && (
          <div className="mb-4">
            <h2 className="mb-1 text-sm font-semibold text-neutral-700">
              Changes to existing subscribers ({existingChanges.length})
            </h2>
            <p className="mb-2 text-xs text-neutral-500">
              Name, phone and the panel's other details follow the file. These are managed in the app (payments move
              the expiry, Deactivate changes the status, the Pay modal sets custom prices), so they're left as they
              are unless you tick them:
            </p>
            <div className="mb-3 grid grid-cols-2 gap-2">
              {(
                [
                  ['expiry', 'update_expiry', 'Expiry date'],
                  ['status', 'update_status', 'Connection status'],
                  ['service', 'update_service', 'Service'],
                  ['price', 'update_price', 'Custom price'],
                ] as const
              ).map(([field, opt, label]) => (
                <label
                  key={field}
                  className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-sm ${
                    protectedCounts[field] === 0 ? 'border-neutral-100 text-neutral-400' : 'border-neutral-200 text-neutral-800'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={options[opt]}
                    disabled={protectedCounts[field] === 0}
                    onChange={(e) => setOptions((o) => ({ ...o, [opt]: e.target.checked }))}
                    className="h-4 w-4"
                  />
                  Update {label.toLowerCase()} ({protectedCounts[field]})
                </label>
              ))}
            </div>
            <div className="max-h-72 space-y-1.5 overflow-y-auto">
              {existingChanges.slice(0, 50).map(({ record, changes }) => (
                <div key={record.row} className="rounded-lg border border-neutral-100 bg-white px-3 py-2 text-xs">
                  <p className="font-semibold text-neutral-800">
                    {record.name} <span className="font-normal text-neutral-400">({record.username})</span>
                  </p>
                  {changes.map((ch) => {
                    const applies = ch.field === 'name' || ch.field === 'phone' || options[`update_${ch.field}` as keyof ImportOptions]
                    return (
                      <p key={ch.field} className={applies ? 'text-neutral-700' : 'text-neutral-400 line-through'}>
                        {ch.field}: {ch.from} → {ch.to}
                      </p>
                    )
                  })}
                </div>
              ))}
              {existingChanges.length > 50 && <p className="text-xs text-neutral-400">…and {existingChanges.length - 50} more</p>}
            </div>
          </div>
        )}

        <CountsTable title="Rows per service" counts={report().service_counts} />
        <CountsTable title="Rows per reseller" counts={report().reseller_counts} />

        <div className="flex flex-wrap gap-2">
          <button onClick={reset} className={secondaryButtonClass}>
            Cancel
          </button>
          <button onClick={() => downloadJson(reportName('dry-run'), report())} className={secondaryButtonClass}>
            Download report
          </button>
          <button
            onClick={() => (p.skipped.length > 0 || p.rejects.length > 0 ? setSkipPopup('confirm') : handleConfirm())}
            disabled={loading || p.accepted.length === 0}
            className={primaryButtonClass}
          >
            {loading ? 'Importing…' : `Confirm import (${p.accepted.length} rows)`}
          </button>
        </div>
        {renderSkipPopup()}
      </div>
    )
  }

  function renderSkipPopup() {
    const p = plan!
    const fileLevel = p.skipped.filter((n) => n.row === 1)
    const byColumn = new Map<string, ReportNote[]>()
    for (const n of p.skipped) {
      if (n.row === 1) continue
      const k = n.column ?? 'Other'
      byColumn.set(k, [...(byColumn.get(k) ?? []), n])
    }
    return (
      <Modal
        open={skipPopup !== null}
        onClose={() => setSkipPopup(null)}
        title={skipPopup === 'confirm' ? 'Some data is missing' : "What's missing"}
      >
        <p className="mb-3 text-sm text-neutral-600">
          {p.accepted.length} row(s) will import. The values below are missing or unreadable, so they're left empty
          and the rest of the row is saved. Nothing already in the app is wiped by a blank. You can fix them later
          from Subscribers with missing data.
        </p>
        {fileLevel.length > 0 && (
          <div className="mb-3">
            <p className="mb-1 text-sm font-semibold text-neutral-800">Columns</p>
            <ul className="list-disc pl-5 text-xs text-neutral-600">
              {fileLevel.map((n, i) => (
                <li key={i}>{n.message}</li>
              ))}
            </ul>
          </div>
        )}
        {[...byColumn].map(([column, list]) => (
          <details key={column} className="mb-2 rounded-lg border border-neutral-200 px-3 py-2 text-sm" open={byColumn.size === 1}>
            <summary className="cursor-pointer font-medium text-neutral-800">
              {column} <span className="text-orange-700">({list.length} row{list.length === 1 ? '' : 's'})</span>
            </summary>
            <div className="mt-1 max-h-48 space-y-0.5 overflow-y-auto text-xs text-neutral-600">
              {list.map((n, i) => (
                <p key={i}>
                  Row {n.row} · {n.username}
                  {n.from !== undefined ? `: "${n.from}"` : ''} — {n.message}
                </p>
              ))}
            </div>
          </details>
        ))}
        {p.rejects.length > 0 && (
          <details className="mb-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            <summary className="cursor-pointer font-medium">
              Not imported: no username or name ({p.rejects.length} row{p.rejects.length === 1 ? '' : 's'})
            </summary>
            <div className="mt-1 max-h-48 space-y-0.5 overflow-y-auto text-xs">
              {p.rejects.map((r) => (
                <p key={`${r.row}-${r.reasons.join()}`}>
                  Row {r.row} · {r.username || '(blank)'}: {r.reasons.join('; ')}
                </p>
              ))}
            </div>
          </details>
        )}
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <button type="button" onClick={() => setSkipPopup(null)} className={secondaryButtonClass}>
            {skipPopup === 'confirm' ? 'Back' : 'Close'}
          </button>
          {skipPopup === 'confirm' && (
            <button type="button" onClick={handleConfirm} disabled={loading || p.accepted.length === 0} className={primaryButtonClass}>
              Skip missing data & import ({p.accepted.length})
            </button>
          )}
        </div>
      </Modal>
    )
  }

  function renderResult() {
    const res = result!
    const full = report(res)
    return (
      <div>
        <h1 className="mb-4 text-lg font-semibold text-neutral-900">Import complete · {company.name}</h1>
        <div className={`${cardClass} mb-4`}>
          <p className="text-neutral-900">
            <span className="font-semibold">{res.created}</span> created · <span className="font-semibold">{res.updated}</span>{' '}
            updated · <span className="font-semibold">{res.unchanged}</span> unchanged ·{' '}
            <span className="font-semibold">{res.skipped}</span> not imported (no username/name)
          </p>
          <p className={`mt-1 text-sm ${full.balanced ? 'text-emerald-700' : 'text-red-600'}`}>
            {full.balanced
              ? `All ${full.counts.read} rows of ${filename} accounted for.`
              : `Counts don't add up to the ${full.counts.read} rows read — check the report.`}
          </p>
          {skippedRowCount(plan!.skipped) > 0 && (
            <p className="mt-1 text-sm text-orange-700">
              {skippedRowCount(plan!.skipped)} row(s) were imported with some data skipped (left empty).{' '}
              <button type="button" onClick={() => setSkipPopup('view')} className="font-medium underline">
                See what's missing
              </button>
            </p>
          )}
        </div>

        {error && <p className="mb-4 text-sm text-red-600">{error}</p>}

        <div className={`${cardClass} mb-4 text-sm`}>
          <p className="mb-1 font-semibold text-neutral-800">Check against the database</p>
          {!verify ? (
            <p className="text-neutral-500">{loading ? 'Checking…' : 'Not checked yet.'}</p>
          ) : verify.diffs.length === 0 ? (
            <p className="text-emerald-700">
              All {verify.found} of {verify.expected} imported rows are in {company.name} with the values from the file.
            </p>
          ) : (
            <div className="text-red-700">
              <p>
                {verify.found} of {verify.expected} rows found; {verify.diffs.length} difference(s):
              </p>
              <div className="mt-1 max-h-60 overflow-y-auto text-xs">
                {verify.diffs.map((d, i) => (
                  <p key={i}>
                    {d.username} · {d.field}: file {d.expected}, database {d.actual}
                  </p>
                ))}
              </div>
            </div>
          )}
          {verify && (
            <ul className="mt-2 list-disc pl-5 text-xs text-neutral-500">
              {verify.skipped.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ul>
          )}
        </div>

        <div className="flex flex-wrap gap-2">
          <button onClick={reset} className={primaryButtonClass}>
            Import another file
          </button>
          <button onClick={runVerify} disabled={loading} className={secondaryButtonClass}>
            Check again
          </button>
          <button onClick={() => downloadJson(reportName('committed'), { ...full, verify })} className={secondaryButtonClass}>
            Download report
          </button>
          <Link to="/admin/subscriber-tools?tab=missing" className={secondaryButtonClass}>
            Subscribers with missing data
          </Link>
        </div>
        {renderSkipPopup()}
      </div>
    )
  }
}

// Rows (not file-level column notes) with at least one skipped value.
function skippedRowCount(skipped: ReportNote[]) {
  return new Set(skipped.filter((n) => n.row !== 1).map((n) => n.row)).size
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: string }) {
  return (
    <div className={cardClass}>
      <p className={`text-xl font-semibold ${tone ?? 'text-neutral-900'}`}>{value}</p>
      <p className="text-xs text-neutral-500">{label}</p>
    </div>
  )
}

function CountsTable({ title, counts }: { title: string; counts: Record<string, number> }) {
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1])
  if (entries.length === 0) return null
  return (
    <div className="mb-4">
      <h2 className="mb-1 text-sm font-semibold text-neutral-700">{title} (rows that will import)</h2>
      <div className={`${cardClass} text-sm`}>
        {entries.map(([k, n]) => (
          <p key={k} className="flex justify-between gap-3">
            <span className="text-neutral-700">{k}</span>
            <span className="font-medium text-neutral-900">{n}</span>
          </p>
        ))}
      </div>
    </div>
  )
}
