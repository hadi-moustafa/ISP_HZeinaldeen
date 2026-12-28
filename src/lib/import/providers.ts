// One profile per ISP panel we import from. Each panel exports the same
// column names, but not the same set of columns: IDM leaves six out, Terra
// adds three quota columns. A profile lists exactly the columns that
// company's export has, so:
//   - a column we've never seen stops the import (we'd otherwise drop it),
//   - a column the profile expects but the file lacks stops it too (the
//     export changed, or the wrong company was picked).
// A 5th company needs only a new entry here.
//
// Which company a file belongs to always comes from the admin's choice on
// the import screen, never from the file: every export's tab is "Sheet1",
// and the Reseller column isn't unique to one company (mostafaz is in two).

export const BASE_COLUMNS = [
  'Username', 'Name', 'Password', 'Address', 'Mobile', 'Note', 'Reseller',
  'Expiry', 'Service', 'Blocked', 'Switch', 'Date Created', 'Price',
  'Balance', 'Region', 'Building', 'Nationality', 'Mac Address', 'Collector',
] as const

export const QUOTA_COLUMNS = ['Daily Quota', 'Daily Free Quota', 'Used Quota'] as const

export type SourceColumn = (typeof BASE_COLUMNS)[number] | (typeof QUOTA_COLUMNS)[number]

export const ALL_COLUMNS: readonly SourceColumn[] = [...BASE_COLUMNS, ...QUOTA_COLUMNS]

export interface ProviderProfile {
  key: string
  label: string
  // The company these rows belong to. null = the generic profile, used for
  // a company that has no profile of its own yet.
  companyId: string | null
  columns: readonly SourceColumn[]
}

const without = (...drop: SourceColumn[]) => BASE_COLUMNS.filter((c) => !drop.includes(c))

export const PROVIDERS: readonly ProviderProfile[] = [
  {
    key: 'hp',
    label: 'High speed (hp)',
    companyId: '79a573aa-10dd-400b-97e0-34c0814f0979',
    columns: BASE_COLUMNS,
  },
  {
    key: 'idm',
    label: 'IDM',
    companyId: 'b1091e21-99d9-4820-98a3-5ac5cca032bb',
    // IDM's export has no Balance, Region, Building, Nationality, MAC or Collector.
    columns: without('Balance', 'Region', 'Building', 'Nationality', 'Mac Address', 'Collector'),
  },
  {
    key: 'nova',
    label: 'NOVA',
    companyId: '0469eed8-7848-43be-b8d6-271642fe18d8',
    columns: BASE_COLUMNS,
  },
  {
    key: 'mdiab',
    label: 'Terra (mdiab)',
    companyId: 'ffc0fbe5-b903-4bb2-b059-e77bc3dc2289',
    columns: [...BASE_COLUMNS, ...QUOTA_COLUMNS],
  },
]

// A company without its own profile: the full standard column set.
export const STANDARD_PROFILE: ProviderProfile = {
  key: 'standard',
  label: 'Standard export (19 columns)',
  companyId: null,
  columns: BASE_COLUMNS,
}

export function profileForCompany(companyId: string): ProviderProfile {
  return PROVIDERS.find((p) => p.companyId === companyId) ?? STANDARD_PROFILE
}

// Header wording, ignoring case and spacing ("mac address", " Mac  Address").
export function headerKey(header: string) {
  return header.trim().toLowerCase().replace(/\s+/g, ' ')
}

export interface ColumnCheck {
  // file header text -> the column it is
  matched: Map<string, SourceColumn>
  unknown: string[] // in the file, not in this company's export
  missing: SourceColumn[] // in this company's export, not in the file
  duplicated: SourceColumn[] // two headers for one column
}

export function checkColumns(headers: string[], profile: ProviderProfile): ColumnCheck {
  const expected = new Map(profile.columns.map((c) => [headerKey(c), c]))
  const matched = new Map<string, SourceColumn>()
  const unknown: string[] = []
  const seen = new Map<SourceColumn, number>()
  for (const h of headers) {
    const col = expected.get(headerKey(h))
    if (!col) {
      unknown.push(h)
      continue
    }
    matched.set(h, col)
    seen.set(col, (seen.get(col) ?? 0) + 1)
  }
  return {
    matched,
    unknown,
    missing: profile.columns.filter((c) => !seen.has(c)),
    duplicated: [...seen].filter(([, n]) => n > 1).map(([c]) => c),
  }
}

// Without these a row can't be identified, so a file missing one can't be
// imported at all. Every other column is optional: missing -> empty,
// flagged; unknown -> ignored, flagged.
export const CORE_COLUMNS: readonly SourceColumn[] = ['Username', 'Name']

export function missingCoreColumns(check: ColumnCheck): SourceColumn[] {
  return check.missing.filter((c) => CORE_COLUMNS.includes(c))
}

// Exact match with this company's export (no column flags at all).
export function columnsOk(check: ColumnCheck) {
  return check.unknown.length === 0 && check.missing.length === 0 && check.duplicated.length === 0
}
