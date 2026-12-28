import { randomUUID } from 'node:crypto'

import type { FinanceDb } from '../finance/db.js'

export class PlanningError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message)
  }
}

export type Origin = 'ui' | 'api' | 'mcp' | 'system'

/** Who is changing data, and through which door. Goes into every audit row. */
export interface Actor {
  origin: Origin
  actor: string
  operationId: string
}

export const SYSTEM_ACTOR: Actor = { origin: 'system', actor: 'system', operationId: 'system' }

export function newId(prefix: string) {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 16)}`
}

export function nowIso() {
  return new Date().toISOString()
}

// ---------- money: exact parsing, never through a float ----------

/**
 * Accepts 1234.5, "1234.50", "1.234,50", "R$ 1.234,50", "-10". Returns cents.
 * A JSON number is turned into a string first and parsed by digits, so
 * 0.1 + 0.2 style drift cannot enter the ledger.
 */
export function parseMoney(value: unknown, field = 'valor'): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw invalid(field, 'precisa ser um número.')
    value = value.toFixed(2)
  }
  if (typeof value !== 'string') throw invalid(field, 'precisa ser um número.')
  let text = value.trim().replace(/^R\$\s*/i, '').replace(/\s/g, '')
  if (!text) throw invalid(field, 'está vazio.')
  const negative = text.startsWith('-')
  if (negative) text = text.slice(1)
  if (text.includes(',')) text = text.replace(/\./g, '').replace(',', '.')
  if (!/^\d+(\.\d{1,2})?$/.test(text)) throw invalid(field, 'precisa ter no máximo duas casas decimais.')
  const [whole, fraction = ''] = text.split('.')
  const cents = Number(whole) * 100 + Number((fraction + '00').slice(0, 2))
  if (!Number.isSafeInteger(cents)) throw invalid(field, 'é grande demais.')
  return negative ? -cents : cents
}

export function optionalMoney(value: unknown, field?: string): number | null {
  if (value === undefined || value === null || value === '') return null
  return parseMoney(value, field)
}

export function money(cents: number | null | undefined): string | null {
  if (cents === null || cents === undefined) return null
  const sign = cents < 0 ? '-' : ''
  const abs = Math.abs(cents)
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`
}

/** Percent as text or number ("12.5" -> 1250 bp). */
export function parsePercent(value: unknown, field = 'percentual'): number {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim().replace(',', '.').replace('%', '') : ''
  if (!/^\d+(\.\d{1,2})?$/.test(text)) throw invalid(field, 'precisa ser um percentual com até duas casas.')
  const [whole, fraction = ''] = text.split('.')
  const bp = Number(whole) * 100 + Number((fraction + '00').slice(0, 2))
  if (bp <= 0 || bp > 10000) throw invalid(field, 'precisa estar entre 0,01 e 100.')
  return bp
}

export function percent(bp: number | null | undefined): string | null {
  if (bp === null || bp === undefined) return null
  return `${Math.floor(bp / 100)}.${String(bp % 100).padStart(2, '0')}`
}

/** Splits total into parts proportional to weights; the remainder goes to the last part. */
export function splitCents(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0)
  if (sum <= 0) return weights.map(() => 0)
  let used = 0
  return weights.map((weight, index) => {
    if (index === weights.length - 1) return total - used
    const part = Math.floor((total * weight) / sum)
    used += part
    return part
  })
}

// ---------- dates ----------

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/
const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/

export function requireMonth(value: unknown, field = 'mês'): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!MONTH.test(text)) throw invalid(field, 'precisa estar no formato AAAA-MM.')
  return text
}

export function optionalMonth(value: unknown, field?: string): string | null {
  if (value === undefined || value === null || value === '') return null
  return requireMonth(value, field)
}

export function optionalDate(value: unknown, field = 'data'): string | null {
  if (value === undefined || value === null || value === '') return null
  const text = typeof value === 'string' ? value.trim().slice(0, 10) : ''
  if (!DATE.test(text)) throw invalid(field, 'precisa estar no formato AAAA-MM-DD.')
  return text
}

export function addMonths(month: string, count: number): string {
  const [year, mon] = month.split('-').map(Number)
  const index = year * 12 + (mon - 1) + count
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`
}

export function monthDiff(from: string, to: string): number {
  const [fy, fm] = from.split('-').map(Number)
  const [ty, tm] = to.split('-').map(Number)
  return ty * 12 + tm - (fy * 12 + fm)
}

export function monthsBetween(from: string, to: string): string[] {
  const out: string[] = []
  for (let month = from; month <= to; month = addMonths(month, 1)) out.push(month)
  return out
}

export function dueDate(month: string, day: number | null | undefined): string | null {
  if (!day) return null
  const [year, mon] = month.split('-').map(Number)
  const last = new Date(Date.UTC(year, mon, 0)).getUTCDate()
  return `${month}-${String(Math.min(day, last)).padStart(2, '0')}`
}

export function today(): string {
  return new Date().toISOString().slice(0, 10)
}

// ---------- input helpers ----------

export function invalid(field: string, reason: string) {
  return new PlanningError(400, 'invalid_argument', `${field} ${reason}`, { field })
}

export function text(value: unknown, field: string, options: { required?: boolean; max?: number } | number = {}): string | null {
  const { required = false, max = 200 } = typeof options === 'number' ? { max: options } : options
  if (value === undefined || value === null) {
    if (required) throw invalid(field, 'é obrigatório.')
    return null
  }
  if (typeof value !== 'string') throw invalid(field, 'precisa ser texto.')
  const trimmed = value.trim()
  if (!trimmed) {
    if (required) throw invalid(field, 'é obrigatório.')
    return null
  }
  if (trimmed.length > max) throw invalid(field, `aceita no máximo ${max} caracteres.`)
  return trimmed
}

export function requiredText(value: unknown, field: string, max = 200): string {
  return text(value, field, { required: true, max })!
}

export function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string, fallback?: T): T {
  if ((value === undefined || value === null || value === '') && fallback !== undefined) return fallback
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return value as T
  throw invalid(field, `precisa ser um de: ${allowed.join(', ')}.`)
}

export function optionalInt(value: unknown, field: string, min: number, max: number): number | null {
  if (value === undefined || value === null || value === '') return null
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw invalid(field, `precisa ser inteiro entre ${min} e ${max}.`)
  return parsed
}

export function has(body: Record<string, unknown>, key: string) {
  return Object.prototype.hasOwnProperty.call(body, key)
}

// ---------- audit and optimistic locking ----------

export function audit(db: FinanceDb, actor: Actor, entity: string, entityId: string, action: string, before: unknown, after: unknown) {
  db.prepare(
    `INSERT INTO financial_audit_log (id, operation_id, origin, actor, entity, entity_id, action, before_json, after_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    newId('aud'),
    actor.operationId,
    actor.origin,
    actor.actor,
    entity,
    entityId,
    action,
    before === undefined || before === null ? null : JSON.stringify(before),
    after === undefined || after === null ? null : JSON.stringify(after),
    nowIso(),
  )
}

/** Rejects a stale write when the caller sent the version it read. */
export function checkVersion(row: { version: number }, expected: unknown, entity: string) {
  if (expected === undefined || expected === null || expected === '') return
  const wanted = Number(expected)
  if (!Number.isInteger(wanted) || wanted !== row.version) {
    throw new PlanningError(409, 'version_conflict', `${entity} mudou desde a última leitura. Leia de novo e repita.`, {
      currentVersion: row.version,
    })
  }
}

export function inTransaction<T>(db: FinanceDb, work: () => T): T {
  return db.transaction(work)()
}
