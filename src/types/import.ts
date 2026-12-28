import type { ConnectionStatus, Nationality } from './subscribers'

// One row as sent to import_subscribers_batch (see 0040_import_per_company.sql).
// Rows are parsed by src/lib/import/normalize.ts; which company they belong
// to is the admin's choice on the import screen, sent as company_id.
export interface ImportBatchRow {
  external_username: string
  name: string
  phone: string | null
  phone_raw: string | null
  notes: string | null
  connection_status: ConnectionStatus
  expiry_date: string | null
  connection_date: string | null
  service_id: string | null
  company_id: string
  owner_name: string | null
  has_collector: boolean
  default_collector_id: string | null
  address: { line1: string | null; region: string | null } | null
  region_name: string | null
  building: string | null
  password: string | null
  switch: string | null
  mac_address: string | null
  price: number | null
  balance: number | null
  nationality: Nationality | null
  daily_quota: number | null
  daily_free_quota: number | null
  used_quota: number | null
}

export interface ImportLog {
  id: string
  staff_id: string | null
  filename: string
  company_id: string | null
  companies: { name: string } | null
  rows_total: number
  rows_created: number
  rows_updated: number
  rows_unchanged: number
  rows_skipped: number
  skipped: { row: number; username: string; reason: string }[]
  report: unknown
  created_at: string
}
