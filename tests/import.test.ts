import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import * as XLSX from 'xlsx'
import { normalizeSheet, readSheet, type SheetData } from '../src/lib/import/normalize'
import { BASE_COLUMNS, PROVIDERS, QUOTA_COLUMNS, checkColumns, columnsOk, missingCoreColumns, type ProviderProfile } from '../src/lib/import/providers'

const TODAY = '2026-12-01'
const profile = (key: string) => PROVIDERS.find((p) => p.key === key)!

// Build an in-memory .xlsx (so cell types are real Excel ones) and read it back.
function sheetFrom(headers: string[], rows: unknown[][]): SheetData {
  const ws = XLSX.utils.aoa_to_sheet([headers, ...rows])
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1')
  const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer
  return readSheet(buf)
}

// Excel serial for a local date-time, the way the panels store Expiry.
function serial(y: number, m: number, d: number, h = 0, min = 0, s = 0, ms = 0) {
  return (Date.UTC(y, m - 1, d, h, min, s, ms) - Date.UTC(1899, 11, 30)) / 86400000
}

function row(p: ProviderProfile, values: Partial<Record<string, unknown>>): unknown[] {
  const defaults: Record<string, unknown> = {
    Username: 'u1', Name: 'Test', Password: '12345', Address: 'jorn', Mobile: null, Note: null,
    Reseller: 'mostafaz', Expiry: serial(2026, 12, 20, 12, 0, 0, 887), Service: '6MB', Blocked: 0,
    Switch: 'Root', 'Date Created': '2026-08-31 16:44', Price: 0, Balance: 0, Region: null,
    Building: null, Nationality: null, 'Mac Address': null, Collector: null,
    'Daily Quota': null, 'Daily Free Quota': null, 'Used Quota': null,
  }
  return p.columns.map((c) => (c in values ? values[c] : defaults[c]))
}

describe('columns', () => {
  it('accepts each company’s own column set', () => {
    for (const p of PROVIDERS) expect(columnsOk(checkColumns([...p.columns], p))).toBe(true)
  })
  it('IDM has 13 columns, Terra 22', () => {
    expect(profile('idm').columns).toHaveLength(13)
    expect(profile('mdiab').columns).toHaveLength(22)
  })
  it('fails on an unknown column and lists it', () => {
    const c = checkColumns([...BASE_COLUMNS, 'Static IP'], profile('hp'))
    expect(c.unknown).toEqual(['Static IP'])
    expect(columnsOk(c)).toBe(false)
  })
  it('fails when an expected column is missing, but not IDM’s known-absent ones', () => {
    expect(checkColumns(BASE_COLUMNS.filter((c) => c !== 'Mac Address'), profile('nova')).missing).toEqual(['Mac Address'])
    expect(columnsOk(checkColumns([...profile('idm').columns], profile('idm')))).toBe(true)
  })
  it('Terra’s quota columns are unknown to other companies', () => {
    expect(checkColumns([...BASE_COLUMNS, ...QUOTA_COLUMNS], profile('hp')).unknown).toEqual([...QUOTA_COLUMNS])
  })
  it('only a missing Username/Name column is a hard stop', () => {
    expect(missingCoreColumns(checkColumns(BASE_COLUMNS.filter((c) => c !== 'Service'), profile('hp')))).toEqual([])
    expect(missingCoreColumns(checkColumns(BASE_COLUMNS.filter((c) => c !== 'Name'), profile('hp')))).toEqual(['Name'])
  })
  it('unknown and missing non-core columns are flagged; rows still import', () => {
    const hp = profile('hp')
    const headers = [...hp.columns.filter((c) => c !== 'Mac Address' && c !== 'Service'), 'Static IP']
    const values = row(hp, {})
    const cells = hp.columns
      .map((c, i) => [c, values[i]] as const)
      .filter(([c]) => c !== 'Mac Address' && c !== 'Service')
      .map(([, v]) => v)
    const r = normalizeSheet(sheetFrom(headers, [[...cells, '10.0.0.1']]), hp, TODAY)
    expect(r.rejects).toEqual([])
    expect(r.records).toHaveLength(1)
    expect(r.records[0].service).toBe('')
    const file = r.notes.filter((n) => n.kind === 'skipped' && n.row === 1).map((n) => n.message)
    expect(file.some((m) => m?.includes('Static IP'))).toBe(true)
    expect(file.some((m) => m?.includes('Mac Address'))).toBe(true)
    expect(file.some((m) => m?.includes('Service'))).toBe(true)
  })
  it('matches header wording regardless of case/spacing', () => {
    const headers = BASE_COLUMNS.map((h) => ` ${h.toUpperCase()} `)
    expect(columnsOk(checkColumns(headers, profile('nova')))).toBe(true)
  })
})

describe('null handling', () => {
  const hp = profile('hp')
  it('"None", "N/A" and whitespace become empty, each one noted', () => {
    const s = sheetFrom([...hp.columns], [
      row(hp, { Username: 'a', Note: 'None', Mobile: 'None', 'Mac Address': 'N/A', Building: '   ' }),
    ])
    const r = normalizeSheet(s, hp, TODAY)
    expect(r.records[0]).toMatchObject({ note: null, phoneRaw: null, phone: null, mac: null, building: null })
    const conv = r.notes.filter((n) => n.kind === 'null_conversion').map((n) => n.column)
    expect(conv.sort()).toEqual(['Building', 'Mac Address', 'Mobile', 'Note'])
  })
  it('a name that is literally "None" is kept and flagged, not swallowed', () => {
    const r = normalizeSheet(sheetFrom([...hp.columns], [row(hp, { Name: 'None' })]), hp, TODAY)
    expect(r.records[0].name).toBe('None')
    expect(r.notes.some((n) => n.kind === 'warning' && n.column === 'Name')).toBe(true)
  })
  it('columns IDM doesn’t export are null, not 0', () => {
    const idm = profile('idm')
    const r = normalizeSheet(sheetFrom([...idm.columns], [row(idm, { Service: 'HSIPRO-4M-UNL' })]), idm, TODAY)
    expect(r.records[0]).toMatchObject({ balance: null, region: null, building: null, nationality: null, mac: null, collector: null })
    expect(r.records[0].price).toBe(0)
  })
})

describe('text values', () => {
  const nova = profile('nova')
  it('trims, keeps case, transliterations and Arabic exactly', () => {
    const r = normalizeSheet(
      sheetFrom([...nova.columns], [
        row(nova, { Name: '7ad bnt em malk ', Address: 'Jorn', Region: 'الجميجمة', Building: 'بناية الحسن' }),
      ]),
      nova,
      TODAY,
    )
    expect(r.records[0]).toMatchObject({ name: '7ad bnt em malk', address: 'Jorn', region: 'الجميجمة', building: 'بناية الحسن' })
  })
  it('numeric zone ids in Region stay as text', () => {
    const r = normalizeSheet(sheetFrom([...nova.columns], [row(nova, { Region: 3 })]), nova, TODAY)
    expect(r.records[0].region).toBe('3')
  })
  it('Arabic nationality maps onto Lebanese/Syrian and is noted', () => {
    const r = normalizeSheet(
      sheetFrom([...nova.columns], [
        row(nova, { Username: 'a', Nationality: 'لبناني' }),
        row(nova, { Username: 'b', Nationality: 'سوري' }),
        row(nova, { Username: 'c', Nationality: 'مصري' }),
      ]),
      nova,
      TODAY,
    )
    expect(r.records.map((x) => x.nationality)).toEqual(['Lebanese', 'Syrian', null])
    expect(r.records[2].nationalityRaw).toBe('مصري')
    expect(r.notes.filter((n) => n.kind === 'nationality_mapped')).toHaveLength(2)
    expect(r.notes.filter((n) => n.kind === 'nationality_unknown')).toHaveLength(1)
  })
})

describe('phones', () => {
  const hp = profile('hp')
  const phoneOf = (Mobile: string) => {
    const r = normalizeSheet(sheetFrom([...hp.columns], [row(hp, { Mobile })]), hp, TODAY)
    return { rec: r.records[0], notes: r.notes.filter((n) => n.column === 'Mobile') }
  }
  it.each([
    ['+961 76 454 227', '+96176454227'],
    ['+961 3 919 555', '+9613919555'],
    ['+96171287073', '+96171287073'],
    ['+963 985 326 860', '+963985326860'],
    ['+1 (313) 571-6666', '+13135716666'],
    ['+44 7392 113781', '+447392113781'],
    ['+966 55 910 2197', '+966559102197'],
  ])('%s keeps its own country code', (raw, expected) => {
    const { rec, notes } = phoneOf(raw)
    expect(rec.phone).toBe(expected)
    expect(rec.phoneRaw).toBe(raw)
    expect(notes).toHaveLength(0)
  })
  it.each([
    ['81608310', '+96181608310'],
    ['71 012 594', '+96171012594'],
  ])('local %s gets +961 and is flagged', (raw, expected) => {
    const { rec, notes } = phoneOf(raw)
    expect(rec.phone).toBe(expected)
    expect(notes.map((n) => n.kind)).toEqual(['assumed_country_code'])
  })
  it('a number stored as a numeric cell still reads correctly', () => {
    const r = normalizeSheet(sheetFrom([...hp.columns], [row(hp, { Mobile: 76989587 })]), hp, TODAY)
    expect(r.records[0]).toMatchObject({ phoneRaw: '76989587', phone: '+96176989587' })
  })
  it('junk is kept raw only and reported', () => {
    const { rec, notes } = phoneOf('call Ali')
    expect(rec).toMatchObject({ phoneRaw: 'call Ali', phone: null })
    expect(notes.map((n) => n.kind)).toEqual(['phone_not_normalised'])
  })
})

describe('dates', () => {
  it('hp/nova/Terra Excel date-times: date kept, dropped time (incl. .887) reported', () => {
    const hp = profile('hp')
    const r = normalizeSheet(sheetFrom([...hp.columns], [row(hp, { Expiry: serial(2026, 12, 30, 12, 0, 0, 887) })]), hp, TODAY)
    expect(r.records[0].expiryDate).toBe('2026-12-30')
    const t = r.notes.find((n) => n.kind === 'truncation' && n.column === 'Expiry')!
    expect(t.from).toBe('2026-12-30 12:00:00.887')
  })
  it('IDM date-only text: no time invented, nothing truncated', () => {
    const idm = profile('idm')
    const r = normalizeSheet(sheetFrom([...idm.columns], [row(idm, { Expiry: '2026-12-20' })]), idm, TODAY)
    expect(r.records[0].expiryDate).toBe('2026-12-20')
    expect(r.notes.some((n) => n.kind === 'truncation' && n.column === 'Expiry')).toBe(false)
  })
  it('Date Created "YYYY-MM-DD HH:MM" -> date, time reported', () => {
    const hp = profile('hp')
    const r = normalizeSheet(sheetFrom([...hp.columns], [row(hp, { 'Date Created': '2025-08-31 00:00' })]), hp, TODAY)
    expect(r.records[0].connectionDate).toBe('2025-08-31')
    expect(r.notes.find((n) => n.column === 'Date Created')?.from).toBe('2025-08-31 00:00')
  })
  it('warnings, not rejects: expiry before created / already passed / created in future', () => {
    const hp = profile('hp')
    const r = normalizeSheet(
      sheetFrom([...hp.columns], [row(hp, { Expiry: '2026-11-01', 'Date Created': '2026-12-05 10:00' })]),
      hp,
      TODAY,
    )
    expect(r.records).toHaveLength(1)
    const w = r.notes.filter((n) => n.kind === 'warning').map((n) => n.message)
    expect(w.some((m) => m?.includes('before Date Created'))).toBe(true)
    expect(w.some((m) => m?.includes('already passed'))).toBe(true)
    expect(w.some((m) => m?.includes('in the future'))).toBe(true)
  })
  it('an unreadable date is skipped (left empty, flagged); the row imports', () => {
    const hp = profile('hp')
    const r = normalizeSheet(sheetFrom([...hp.columns], [row(hp, { Expiry: 'soon' })]), hp, TODAY)
    expect(r.rejects).toEqual([])
    expect(r.records[0].expiryDate).toBeNull()
    expect(r.notes.find((n) => n.kind === 'skipped')).toMatchObject({ column: 'Expiry', from: 'soon' })
  })
  it('missing service is skipped; missing name/username rejects', () => {
    const hp = profile('hp')
    const r = normalizeSheet(
      sheetFrom([...hp.columns], [
        row(hp, { Username: 'a', Service: null }),
        row(hp, { Username: 'b', Name: null }),
        row(hp, { Username: null }),
      ]),
      hp,
      TODAY,
    )
    expect(r.records.map((x) => x.username)).toEqual(['a'])
    expect(r.notes.some((n) => n.kind === 'skipped' && n.column === 'Service')).toBe(true)
    expect(r.rejects.map((x) => x.reasons[0])).toEqual(['missing name', 'missing username'])
  })
})

describe('validation', () => {
  const nova = profile('nova')
  it('MAC: lowercase is upper-cased (noted); malformed is skipped', () => {
    const r = normalizeSheet(
      sheetFrom([...nova.columns], [
        row(nova, { Username: 'a', 'Mac Address': '80:af:ca:db:cf:6d' }),
        row(nova, { Username: 'b', 'Mac Address': '80-AF-CA' }),
      ]),
      nova,
      TODAY,
    )
    expect(r.records[0].mac).toBe('80:AF:CA:DB:CF:6D')
    expect(r.notes.some((n) => n.kind === 'mac_case')).toBe(true)
    expect(r.rejects).toEqual([])
    expect(r.records[1].mac).toBeNull()
    expect(r.notes.some((n) => n.kind === 'skipped' && n.username === 'b')).toBe(true)
  })
  it('duplicate usernames (any case) reject every copy; duplicate MACs only lose the MAC', () => {
    const r = normalizeSheet(
      sheetFrom([...nova.columns], [
        row(nova, { Username: 'hzd1', 'Mac Address': '80:AF:CA:00:00:01' }),
        row(nova, { Username: 'HZD1', 'Mac Address': '80:AF:CA:00:00:02' }),
        row(nova, { Username: 'x', 'Mac Address': '80:AF:CA:00:00:03' }),
        row(nova, { Username: 'y', 'Mac Address': '80:af:ca:00:00:03' }),
        row(nova, { Username: 'ok', 'Mac Address': '80:AF:CA:00:00:04' }),
      ]),
      nova,
      TODAY,
    )
    expect(r.records.map((x) => x.username)).toEqual(['x', 'y', 'ok'])
    expect(r.records.map((x) => x.mac)).toEqual([null, null, '80:AF:CA:00:00:04'])
    expect(r.rejects).toHaveLength(2)
  })
  it('Blocked: 0/1 only; 1 is suspended + flagged', () => {
    const r = normalizeSheet(
      sheetFrom([...nova.columns], [row(nova, { Username: 'a', Blocked: 1 }), row(nova, { Username: 'b', Blocked: 2 })]),
      nova,
      TODAY,
    )
    expect(r.records[0].blocked).toBe(true)
    expect(r.records[1].blocked).toBe(false)
    expect(r.rejects).toEqual([])
    expect(r.notes.some((n) => n.kind === 'skipped' && n.column === 'Blocked')).toBe(true)
  })
  it('Terra quota columns are read as whole numbers beyond 32 bits', () => {
    const t = profile('mdiab')
    const r = normalizeSheet(
      sheetFrom([...t.columns], [
        row(t, { Service: 'Up to 10M 500GB', 'Daily Quota': 40321009, 'Daily Free Quota': 4439571187, 'Used Quota': 212452695781 }),
      ]),
      t,
      TODAY,
    )
    expect(r.records[0]).toMatchObject({ dailyQuota: 40321009, dailyFreeQuota: 4439571187, usedQuota: 212452695781 })
  })
  it('the same username in two companies’ files is two different records', () => {
    const hp = profile('hp')
    const a = normalizeSheet(sheetFrom([...hp.columns], [row(hp, { Username: 'Moustafa208', Name: 'A' })]), hp, TODAY)
    const b = normalizeSheet(sheetFrom([...nova.columns], [row(nova, { Username: 'Moustafa208', Name: 'B' })]), nova, TODAY)
    expect(a.rejects).toHaveLength(0)
    expect(b.rejects).toHaveLength(0)
  })
})

// The real December exports, when present locally (never committed).
const SAMPLES = [
  { key: 'hp', file: 'import-samples/hp 12.xlsx', rows: 82, macs: 82 },
  { key: 'idm', file: 'import-samples/idm 12.xlsx', rows: 93, macs: 0 },
  { key: 'nova', file: 'import-samples/nova 12.xlsx', rows: 91, macs: 90 },
  { key: 'mdiab', file: 'import-samples/ListUsers - 2026-12-01.xlsx', rows: 10, macs: 10 },
]
const haveSamples = SAMPLES.every((s) => existsSync(s.file))

describe.skipIf(!haveSamples)('real December exports', () => {
  const results = SAMPLES.map((s) => ({ ...s, r: normalizeSheet(readSheet(readFileSync(s.file)), profile(s.key), TODAY) }))

  it.each(SAMPLES.map((s) => s.key))('%s: columns match, every row imports, counts match the spec', (key) => {
    const { r, rows, macs } = results.find((x) => x.key === key)!
    expect(columnsOk(r.columns)).toBe(true)
    expect(r.rejects).toEqual([])
    expect(r.records).toHaveLength(rows)
    expect(new Set(r.records.map((x) => x.username.toLowerCase())).size).toBe(rows)
    expect(r.records.filter((x) => x.mac).length).toBe(macs)
  })

  it('every value is what the spec says it should be', () => {
    const all = results.flatMap((x) => x.r.records)
    expect(all).toHaveLength(276)
    expect(all.every((x) => x.blocked === false && x.price === 0 && x.collector === null)).toBe(true)
    expect(all.every((x) => x.switchValue === 'Root')).toBe(true)
    expect(all.every((x) => x.balance === null || x.balance === 0)).toBe(true)
    // no MAC appears in two files
    const macs = all.map((x) => x.mac).filter(Boolean)
    expect(new Set(macs).size).toBe(macs.length)
  })

  it('the null conversions the spec lists', () => {
    const conv = (key: string, column: string) =>
      results.find((x) => x.key === key)!.r.notes.filter((n) => n.kind === 'null_conversion' && n.column === column).length
    expect(conv('hp', 'Note')).toBe(55)
    expect(conv('hp', 'Mobile')).toBe(6)
    expect(conv('nova', 'Mac Address')).toBe(1)
    expect(conv('idm', 'Mobile')).toBe(1)
  })

  it('the 7 usernames shared between companies are all present, per company', () => {
    const shared = ['admin18', 'hzd1', 'hzd2', 'moustafa105', 'moustafa106', 'moustafa12', 'moustafa208']
    const where = (u: string) => results.filter((x) => x.r.records.some((r) => r.username.toLowerCase() === u)).map((x) => x.key)
    expect(Object.fromEntries(shared.map((u) => [u, where(u)]))).toEqual({
      admin18: ['hp', 'idm'],
      hzd1: ['idm', 'nova'],
      hzd2: ['idm', 'nova'],
      moustafa105: ['hp', 'nova'],
      moustafa106: ['hp', 'nova'],
      moustafa12: ['hp', 'nova'],
      moustafa208: ['hp', 'idm', 'nova'],
    })
  })

  it('Wavenet64@mdiab is an IDM row', () => {
    expect(results.find((x) => x.key === 'idm')!.r.records.some((r) => r.username === 'Wavenet64@mdiab')).toBe(true)
  })

  it('expiry ranges match the spec', () => {
    const range = (key: string) => {
      const d = results.find((x) => x.key === key)!.r.records.map((r) => r.expiryDate!).sort()
      return [d[0], d[d.length - 1]]
    }
    expect(range('hp')).toEqual(['2026-12-02', '2026-12-30'])
    expect(range('idm')).toEqual(['2026-12-01', '2026-12-30'])
    expect(range('nova')).toEqual(['2026-12-01', '2026-12-30'])
    expect(range('mdiab')).toEqual(['2026-12-11', '2026-12-26'])
  })
})
