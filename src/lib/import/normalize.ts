// Reads one ISP export and turns each row into a canonical record, without
// touching the database. Rules (agreed with the client, 2026-12):
//   - only core data (username, name) can stop a row: a row missing one
//     of those, or whose username appears twice, is rejected with reasons,
//   - anything else that's missing or unreadable (service, a date, a
//     number, the MAC...) is left empty for that row, flagged as a
//     'skipped' note, and the row still imports; nothing is dropped
//     silently,
//   - text is trimmed and otherwise kept as written (case, Arabic,
//     transliterations); "None" / "N/A" / whitespace become empty and each
//     such change is noted,
//   - a column the company doesn't export is null, never 0 or '',
//   - anything changed beyond trimming and the normalisations below is
//     noted in the report.
// Pure (no Supabase import) so it runs the same in the browser and in tests.

import * as XLSX from 'xlsx'
import type { Nationality } from '../../types/subscribers'
import { normalizePhone } from '../phone'
import { checkColumns, CORE_COLUMNS, type ColumnCheck, type ProviderProfile, type SourceColumn } from './providers'

export interface SheetData {
  sheetName: string
  headers: string[]
  rows: unknown[][] // raw cell values, header row excluded
  date1904: boolean
}

// Raw cell values (no date conversion, no formatting): Excel date cells
// arrive as serial numbers, which carry no time zone, so a date can't
// shift a day depending on the browser's clock.
export function readSheet(data: ArrayBuffer | Uint8Array): SheetData {
  const wb = XLSX.read(data, { type: 'array' })
  const sheetName = wb.SheetNames[0] ?? ''
  const sheet = wb.Sheets[sheetName]
  const all = sheet
    ? XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true, defval: null, blankrows: false })
    : []
  const headers = (all[0] ?? []).map((h) => String(h ?? '').trim())
  return {
    sheetName,
    headers,
    rows: all.slice(1),
    date1904: Boolean(wb.Workbook?.WBProps?.date1904),
  }
}

export type NoteKind =
  | 'null_conversion' // "None" / "N/A" / whitespace -> empty
  | 'assumed_country_code' // local number, +961 assumed
  | 'phone_not_normalised' // kept raw only
  | 'truncation' // time of day dropped from a date
  | 'nationality_mapped' // Arabic/variant -> Lebanese/Syrian
  | 'nationality_unknown' // not stored in the Lebanese/Syrian field
  | 'mac_case' // MAC upper-cased
  | 'skipped' // value missing or unreadable: left empty, row still imported
  | 'warning'

export interface ReportNote {
  row: number // row number in the Excel file (header = 1)
  username: string
  column: SourceColumn | null
  kind: NoteKind
  from?: string
  to?: string
  message?: string
}

export interface CanonicalRecord {
  row: number
  username: string
  name: string
  password: string | null
  address: string | null
  phoneRaw: string | null
  phone: string | null // +<digits>, or null when it couldn't be read confidently
  note: string | null
  reseller: string | null
  expiryDate: string | null // YYYY-MM-DD
  service: string // '' = none in the file (imported without a service)
  blocked: boolean
  switchValue: string | null
  connectionDate: string | null // YYYY-MM-DD, from Date Created
  price: number | null
  balance: number | null
  region: string | null
  building: string | null
  nationalityRaw: string | null
  nationality: Nationality | null
  mac: string | null
  collector: string | null
  dailyQuota: number | null
  dailyFreeQuota: number | null
  usedQuota: number | null
}

export interface RowReject {
  row: number
  username: string
  reasons: string[]
}

export interface NormalizeResult {
  columns: ColumnCheck
  records: CanonicalRecord[]
  rejects: RowReject[]
  notes: ReportNote[]
}

const NULL_LITERALS = new Set(['none', 'n/a'])
// A literal "None" here is more likely real data than a placeholder (a
// name, a password), so it's kept and flagged instead of emptied.
const KEEP_LITERAL_COLUMNS = new Set<SourceColumn>(['Username', 'Name', 'Password'])
const MAC_RE = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/

function cellText(v: unknown): string {
  if (v == null) return ''
  if (typeof v === 'number') return Number.isInteger(v) ? v.toFixed(0) : String(v)
  return String(v)
}

function pad(n: number, w = 2) {
  return String(n).padStart(w, '0')
}

// Excel serial -> 'YYYY-MM-DD' plus the time of day that was dropped (if any).
function serialToDate(v: number, date1904: boolean): { date: string; droppedTime: string | null } | null {
  const day = XLSX.SSF.parse_date_code(Math.floor(v), { date1904 })
  if (!day) return null
  const date = `${day.y}-${pad(day.m)}-${pad(day.d)}`
  const ms = Math.round((v - Math.floor(v)) * 86400000)
  if (ms === 0) return { date, droppedTime: null }
  const h = Math.floor(ms / 3600000)
  const m = Math.floor((ms % 3600000) / 60000)
  const s = Math.floor((ms % 60000) / 1000)
  const frac = ms % 1000
  return { date, droppedTime: `${pad(h)}:${pad(m)}:${pad(s)}${frac ? '.' + pad(frac, 3) : ''}` }
}

function validYmd(y: number, m: number, d: number) {
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

// Text dates: ISO 'YYYY-MM-DD[ HH:MM[:SS[.fff]]]' (what the panels send),
// or day-first 'DD/MM/YYYY' (how dates are written in Lebanon).
function textToDate(str: string): { date: string; droppedTime: string | null } | null {
  const iso = str.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?$/)
  if (iso) {
    if (!validYmd(+iso[1], +iso[2], +iso[3])) return null
    const time = iso[4] ?? null
    return { date: `${iso[1]}-${iso[2]}-${iso[3]}`, droppedTime: time }
  }
  const dmy = str.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/)
  if (dmy) {
    const d = +dmy[1]
    const m = +dmy[2]
    const y = dmy[3].length === 2 ? 2000 + +dmy[3] : +dmy[3]
    if (!validYmd(y, m, d)) return null
    return { date: `${y}-${pad(m)}-${pad(d)}`, droppedTime: null }
  }
  return null
}

export function mapNationality(raw: string | null): Nationality | null {
  if (!raw) return null
  const s = raw.trim().toLowerCase()
  if (s.startsWith('لبنان') || s.startsWith('leb') || s === 'lb') return 'Lebanese'
  if (s.startsWith('سوري') || s.startsWith('syr') || s === 'sy') return 'Syrian'
  return null
}

export function normalizeSheet(sheet: SheetData, profile: ProviderProfile, today: string): NormalizeResult {
  const columns = checkColumns(sheet.headers, profile)
  const records: CanonicalRecord[] = []
  const rejects: RowReject[] = []
  const notes: ReportNote[] = []

  // column -> index in the row array
  const index = new Map<SourceColumn, number>()
  sheet.headers.forEach((h, i) => {
    const col = columns.matched.get(h)
    if (col && !index.has(col)) index.set(col, i)
  })

  sheet.rows.forEach((cells, i) => {
    const row = i + 2
    const reasons: string[] = []
    const rowNotes: Omit<ReportNote, 'username'>[] = []
    const has = (col: SourceColumn) => index.has(col)
    const raw = (col: SourceColumn): unknown => (has(col) ? cells[index.get(col)!] : null)
    // Non-core value missing or unreadable: left empty, row still imports.
    const skip = (col: SourceColumn, value: string | null, message: string) =>
      rowNotes.push({ row, column: col, kind: 'skipped', ...(value !== null ? { from: value } : {}), message })

    // Trimmed text, with "None" / "N/A" / whitespace -> null (noted).
    const text = (col: SourceColumn): string | null => {
      if (!has(col)) return null
      const v = raw(col)
      const original = cellText(v)
      const t = original.trim()
      if (t === '') {
        if (original !== '') rowNotes.push({ row, column: col, kind: 'null_conversion', from: JSON.stringify(original), to: 'empty' })
        return null
      }
      if (NULL_LITERALS.has(t.toLowerCase())) {
        if (KEEP_LITERAL_COLUMNS.has(col)) {
          rowNotes.push({ row, column: col, kind: 'warning', message: `${col} is literally "${t}"; kept as written` })
          return t
        }
        rowNotes.push({ row, column: col, kind: 'null_conversion', from: t, to: 'empty' })
        return null
      }
      return t
    }

    const number = (col: SourceColumn, integer = false): number | null => {
      if (!has(col)) return null
      const v = raw(col)
      if (v == null || cellText(v).trim() === '') return null
      const n = typeof v === 'number' ? v : Number(cellText(v).trim())
      if (!Number.isFinite(n) || (integer && !Number.isInteger(n))) {
        skip(col, cellText(v), `not a ${integer ? 'whole ' : ''}number`)
        return null
      }
      return n
    }

    const date = (col: SourceColumn): string | null => {
      if (!has(col)) return null
      const v = raw(col)
      if (v == null || cellText(v).trim() === '') return null
      const parsed =
        typeof v === 'number' ? serialToDate(v, sheet.date1904) : v instanceof Date ? null : textToDate(cellText(v).trim())
      if (!parsed) {
        skip(col, cellText(v), 'not a date')
        return null
      }
      if (parsed.droppedTime) {
        rowNotes.push({
          row,
          column: col,
          kind: 'truncation',
          from: `${parsed.date} ${parsed.droppedTime}`,
          to: parsed.date,
          message: 'stored as a date; time of day dropped',
        })
      }
      return parsed.date
    }

    const username = text('Username') ?? ''
    const name = text('Name') ?? ''
    const service = text('Service') ?? ''
    if (!username) reasons.push('missing username')
    if (!name) reasons.push('missing name')
    if (!service && has('Service')) skip('Service', null, 'no service: imported without one (existing subscribers keep theirs)')

    // Phone: raw kept as written; normalised copy is +<digits>.
    const phoneRaw = text('Mobile')
    let phone: string | null = null
    if (phoneRaw) {
      const digits = phoneRaw.replace(/\D/g, '')
      if (phoneRaw.startsWith('+') || phoneRaw.startsWith('00')) {
        // Has its own country code: keep it (Syrian, UK, US, Saudi numbers exist).
        const own = phoneRaw.startsWith('00') ? digits.slice(2) : digits
        phone = own.length >= 8 && /^[+\d\s()\-.]+$/.test(phoneRaw) ? `+${own}` : null
      } else if (/^[\d\s()\-.]+$/.test(phoneRaw)) {
        phone = normalizePhone(phoneRaw)
        if (phone?.startsWith('+961') && !digits.startsWith('961')) {
          rowNotes.push({ row, column: 'Mobile', kind: 'assumed_country_code', from: phoneRaw, to: phone })
        }
      }
      if (!phone) {
        rowNotes.push({
          row,
          column: 'Mobile',
          kind: 'phone_not_normalised',
          from: phoneRaw,
          message: 'kept as written only; no usable number stored',
        })
      }
    }

    // MAC: upper-case only; must then look like AA:BB:CC:DD:EE:FF.
    let mac = text('Mac Address')
    if (mac) {
      const upper = mac.toUpperCase()
      if (!MAC_RE.test(upper)) {
        skip('Mac Address', mac, 'not a valid MAC address')
        mac = null
      } else {
        if (upper !== mac) rowNotes.push({ row, column: 'Mac Address', kind: 'mac_case', from: mac, to: upper })
        mac = upper
      }
    }

    // Blocked: 0 or 1, nothing else.
    let blocked = false
    if (has('Blocked')) {
      const b = cellText(raw('Blocked')).trim()
      if (b === '1') {
        blocked = true
        rowNotes.push({ row, column: 'Blocked', kind: 'warning', message: 'Blocked = 1: imported as suspended' })
      } else if (b !== '0') {
        skip('Blocked', b, 'not 0 or 1: treated as not blocked')
      }
    }

    const nationalityRaw = text('Nationality')
    const nationality = mapNationality(nationalityRaw)
    if (nationalityRaw && nationality && nationalityRaw !== nationality) {
      rowNotes.push({ row, column: 'Nationality', kind: 'nationality_mapped', from: nationalityRaw, to: nationality })
    } else if (nationalityRaw && !nationality) {
      rowNotes.push({
        row,
        column: 'Nationality',
        kind: 'nationality_unknown',
        from: nationalityRaw,
        message: 'not Lebanese/Syrian; nationality left empty',
      })
    }

    const record: CanonicalRecord = {
      row,
      username,
      name,
      password: text('Password'),
      address: text('Address'),
      phoneRaw,
      phone,
      note: text('Note'),
      reseller: text('Reseller'),
      expiryDate: date('Expiry'),
      service,
      blocked,
      switchValue: text('Switch'),
      connectionDate: date('Date Created'),
      price: number('Price'),
      balance: number('Balance'),
      region: text('Region'),
      building: text('Building'),
      nationalityRaw,
      nationality,
      mac,
      collector: text('Collector'),
      dailyQuota: number('Daily Quota', true),
      dailyFreeQuota: number('Daily Free Quota', true),
      usedQuota: number('Used Quota', true),
    }

    // Values every export so far has had. Anything else isn't wrong, just
    // new, so it's highlighted rather than rejected.
    const warn = (column: SourceColumn, message: string) => rowNotes.push({ row, column, kind: 'warning', message })
    if (record.switchValue !== null && record.switchValue !== 'Root') warn('Switch', `Switch is "${record.switchValue}" (always "Root" so far)`)
    if (record.price !== null && record.price !== 0) warn('Price', `Price is ${record.price} (always 0 so far)`)
    if (record.balance !== null && record.balance !== 0) warn('Balance', `Balance is ${record.balance} (always 0 so far)`)
    if (record.collector) warn('Collector', `Collector is "${record.collector}" (always empty so far)`)
    if (record.expiryDate && record.connectionDate && record.expiryDate < record.connectionDate)
      warn('Expiry', `Expiry ${record.expiryDate} is before Date Created ${record.connectionDate}`)
    if (record.connectionDate && record.connectionDate > today)
      warn('Date Created', `Date Created ${record.connectionDate} is in the future`)
    if (record.expiryDate && record.expiryDate < today) warn('Expiry', `Expiry ${record.expiryDate} has already passed`)

    for (const n of rowNotes) notes.push({ ...n, username })
    if (reasons.length) rejects.push({ row, username, reasons })
    else records.push(record)
  })

  // Duplicate usernames inside the file: we can't tell which copy is right,
  // so every copy is rejected (username is core). A duplicate MAC only
  // loses the MAC: the rows still import, without it.
  rejectDuplicates(records, rejects, (r) => r.username.toLowerCase(), (v) => `username "${v}" appears more than once in the file`)
  dropDuplicateMacs(records, notes)

  // Columns: a missing core column stops everything (checked by the page);
  // anything else is flagged once and the import goes on.
  const columnNotes: ReportNote[] = []
  const fileNote = (message: string): ReportNote => ({ row: 1, username: '', column: null, kind: 'skipped', message })
  for (const h of columns.unknown) columnNotes.push(fileNote(`column "${h}" isn't one we know: ignored`))
  for (const c of columns.missing.filter((c) => !CORE_COLUMNS.includes(c)))
    columnNotes.push(fileNote(`column "${c}" is missing from the file: left empty for every row`))
  for (const c of columns.duplicated) columnNotes.push(fileNote(`column "${c}" appears twice: the first one is used`))

  rejects.sort((a, b) => a.row - b.row)
  return { columns, records, rejects, notes: [...columnNotes, ...notes] }
}

function dropDuplicateMacs(records: CanonicalRecord[], notes: ReportNote[]) {
  const counts = new Map<string, number>()
  for (const r of records) if (r.mac) counts.set(r.mac, (counts.get(r.mac) ?? 0) + 1)
  for (const r of records) {
    if (r.mac && counts.get(r.mac)! > 1) {
      notes.push({
        row: r.row,
        username: r.username,
        column: 'Mac Address',
        kind: 'skipped',
        from: r.mac,
        message: 'appears more than once in the file: MAC left empty',
      })
      r.mac = null
    }
  }
}

function rejectDuplicates(
  records: CanonicalRecord[],
  rejects: RowReject[],
  key: (r: CanonicalRecord) => string | null,
  reason: (value: string) => string,
) {
  const counts = new Map<string, number>()
  for (const r of records) {
    const k = key(r)
    if (k) counts.set(k, (counts.get(k) ?? 0) + 1)
  }
  for (let i = records.length - 1; i >= 0; i--) {
    const k = key(records[i])
    if (k && counts.get(k)! > 1) {
      rejects.push({ row: records[i].row, username: records[i].username, reasons: [reason(k)] })
      records.splice(i, 1)
    }
  }
}

export function countBy(records: CanonicalRecord[], key: (r: CanonicalRecord) => string | null) {
  const out: Record<string, number> = {}
  for (const r of records) {
    const k = key(r) ?? '(empty)'
    out[k] = (out[k] ?? 0) + 1
  }
  return out
}
