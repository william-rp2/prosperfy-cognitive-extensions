import type { FinanceDb } from '../finance/db.js'
import {
  type Actor,
  PlanningError,
  addMonths,
  audit,
  checkVersion,
  dueDate,
  has,
  inTransaction,
  invalid,
  money,
  monthDiff,
  monthsBetween,
  newId,
  nowIso,
  oneOf,
  optionalDate,
  optionalInt,
  optionalMonth,
  parseMoney,
  requireMonth,
  requiredText,
  text,
  today,
} from './common.js'
import type { LedgerService, TxSource } from './ledger.js'
import type { StructureService } from './structure.js'

export const SOURCE_KINDS = ['client', 'salary', 'asset_sale', 'family', 'food_benefit', 'advertiser', 'business_profit', 'other'] as const
const SOURCE_PERIODICITIES = ['once', 'monthly', 'bimonthly', 'quarterly', 'semiannual', 'yearly', 'installments'] as const
const STEP: Record<string, number> = { once: 0, monthly: 1, bimonthly: 2, quarterly: 3, semiannual: 6, yearly: 12, installments: 1 }

export const INCOME_STATUSES = ['expected', 'negotiating', 'proposal', 'goal', 'received', 'partially_received', 'late', 'cancelled'] as const
/** Money that may be planned against. Proposals, goals and negotiations are not money. */
export const PLANNABLE_INCOME = new Set(['expected', 'received', 'partially_received', 'late'])
const MANUAL_INCOME_STATUSES = new Set(['expected', 'negotiating', 'proposal', 'goal', 'cancelled'])

interface SourceRow {
  id: string
  name: string
  category_id: string | null
  area_id: string | null
  kind: string
  expected_cents: number
  periodicity: string
  total_installments: number | null
  expected_day: number | null
  start_month: string
  end_month: string | null
  restrictions: string | null
  status: string
  notes: string | null
  version: number
  created_at: string
  updated_at: string
}

export interface ExpectedRow {
  id: string
  source_id: string | null
  month: string
  name: string
  expected_cents: number
  expected_date: string | null
  status: (typeof INCOME_STATUSES)[number]
  area_id: string | null
  category_id: string | null
  detached: number
  external_key: string | null
  notes: string | null
  version: number
  created_at: string
  updated_at: string
}

export class IncomeService {
  constructor(
    private readonly db: FinanceDb,
    private readonly structure: StructureService,
    private readonly ledger: LedgerService,
  ) {}

  // ---------------- sources ----------------

  listSources(filters: { status?: string; areaId?: string } = {}) {
    let rows = this.db.prepare('SELECT * FROM financial_income_sources ORDER BY name').all() as SourceRow[]
    if (filters.status) rows = rows.filter(row => row.status === filters.status)
    if (filters.areaId) {
      const areas = new Set(this.structure.areaSubtree(filters.areaId))
      rows = rows.filter(row => row.area_id && areas.has(row.area_id))
    }
    return { sources: rows.map(row => this.presentSource(row)) }
  }

  requireSource(id: string) {
    const row = this.db.prepare('SELECT * FROM financial_income_sources WHERE id = ?').get(id) as SourceRow | undefined
    if (!row) throw new PlanningError(404, 'income_source_not_found', 'Fonte de receita não encontrada.')
    return row
  }

  createSource(body: Record<string, unknown>, actor: Actor) {
    const externalKey = text(body.externalKey, 'externalKey', 200)
    if (externalKey) {
      const existing = this.db.prepare('SELECT * FROM financial_income_sources WHERE external_key = ?').get(externalKey) as SourceRow | undefined
      if (existing) return { source: this.presentSource(existing), generated: 0, deduplicated: true }
    }
    const values = this.sourceValues(body)
    const id = newId('src')
    const now = nowIso()
    return inTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO financial_income_sources (id, name, category_id, area_id, kind, expected_cents, periodicity, total_installments, expected_day,
             start_month, end_month, restrictions, status, notes, external_key, created_at, updated_at)
           VALUES (@id, @name, @category_id, @area_id, @kind, @expected_cents, @periodicity, @total_installments, @expected_day,
             @start_month, @end_month, @restrictions, @status, @notes, @external_key, @now, @now)`,
        )
        .run({ ...values, id, now, external_key: externalKey })
      const created = this.requireSource(id)
      audit(this.db, actor, 'income_source', id, 'create', null, created)
      const until = optionalMonth(body.generateUntil, 'generateUntil') ?? this.horizon(created)
      const generated = this.generate(created, created.start_month, until, oneOf(body.initialStatus, INCOME_STATUSES, 'initialStatus', 'expected'), actor)
      return { source: this.presentSource(created), generated: generated.length }
    })
  }

  updateSource(id: string, body: Record<string, unknown>, actor: Actor) {
    return inTransaction(this.db, () => {
      const before = this.requireSource(id)
      checkVersion(before, body.expectedVersion, 'A fonte de receita')
      const fromMonth = optionalMonth(body.fromMonth, 'fromMonth') ?? today().slice(0, 7)
      const values = this.sourceValues({ ...this.sourceBody(before), ...body })
      this.db
        .prepare(
          `UPDATE financial_income_sources SET name = @name, category_id = @category_id, area_id = @area_id, kind = @kind,
             expected_cents = @expected_cents, periodicity = @periodicity, total_installments = @total_installments, expected_day = @expected_day,
             start_month = @start_month, end_month = @end_month, restrictions = @restrictions, status = @status, notes = @notes,
             version = version + 1, updated_at = @now
           WHERE id = @id`,
        )
        .run({ ...values, id, now: nowIso() })
      const after = this.requireSource(id)
      audit(this.db, actor, 'income_source', id, 'update', before, after)
      const updated: string[] = []
      if (after.status === 'active') {
        for (const row of this.expectedOfSource(id).filter(item => item.month >= fromMonth)) {
          if (row.detached || this.receivedOf(row.id) > 0 || row.status === 'cancelled') continue
          this.db
            .prepare(`UPDATE financial_expected_incomes SET name = ?, expected_cents = ?, expected_date = ?, area_id = ?, category_id = ?, version = version + 1, updated_at = ? WHERE id = ?`)
            .run(after.name, after.expected_cents, dueDate(row.month, after.expected_day), after.area_id, after.category_id, nowIso(), row.id)
          updated.push(row.month)
        }
        this.generate(after, fromMonth, this.horizon(after), 'expected', actor)
      } else {
        for (const row of this.expectedOfSource(id).filter(item => item.month >= fromMonth)) {
          if (this.receivedOf(row.id) > 0 || row.status === 'cancelled') continue
          this.setExpectedStatus(row, 'cancelled', actor)
          updated.push(row.month)
        }
      }
      return { source: this.presentSource(after), updatedMonths: updated }
    })
  }

  // ---------------- expected income ----------------

  listExpected(filters: { month?: string; from?: string; to?: string; status?: string; sourceId?: string; areaId?: string }) {
    const conditions: string[] = []
    const params: Record<string, unknown> = {}
    if (filters.month) {
      conditions.push('month = @month')
      params.month = requireMonth(filters.month)
    }
    if (filters.from) {
      conditions.push('month >= @from')
      params.from = requireMonth(filters.from, 'from')
    }
    if (filters.to) {
      conditions.push('month <= @to')
      params.to = requireMonth(filters.to, 'to')
    }
    if (filters.sourceId) {
      conditions.push('source_id = @sourceId')
      params.sourceId = filters.sourceId
    }
    let rows = this.db
      .prepare(`SELECT * FROM financial_expected_incomes ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''} ORDER BY month, expected_date, name`)
      .all(params) as ExpectedRow[]
    if (filters.areaId) {
      const areas = new Set(this.structure.areaSubtree(filters.areaId))
      rows = rows.filter(row => row.area_id && areas.has(row.area_id))
    }
    let list = rows.map(row => this.presentExpected(row))
    if (filters.status) list = list.filter(row => row.status === filters.status)
    return { incomes: list }
  }

  requireExpected(id: string) {
    const row = this.db.prepare('SELECT * FROM financial_expected_incomes WHERE id = ?').get(id) as ExpectedRow | undefined
    if (!row) throw new PlanningError(404, 'expected_income_not_found', 'Receita prevista não encontrada.')
    return row
  }

  createExpected(body: Record<string, unknown>, actor: Actor) {
    const month = requireMonth(body.month)
    const sourceId = text(body.sourceId, 'sourceId')
    const source = sourceId ? this.requireSource(sourceId) : undefined
    const externalKey = text(body.externalKey, 'externalKey', 200)
    if (externalKey) {
      const existing = this.db.prepare('SELECT * FROM financial_expected_incomes WHERE external_key = ?').get(externalKey) as ExpectedRow | undefined
      if (existing) return { ...this.presentExpected(existing), deduplicated: true }
    }
    if (source) {
      const existing = this.db.prepare('SELECT * FROM financial_expected_incomes WHERE source_id = ? AND month = ?').get(source.id, month) as ExpectedRow | undefined
      if (existing) throw new PlanningError(409, 'duplicate_expected_income', `${source.name} já tem previsão em ${month}. Edite a existente.`, { existingId: existing.id })
    }
    const categoryId = text(body.categoryId, 'categoryId') ?? source?.category_id ?? null
    if (categoryId) this.structure.requireCategory(categoryId)
    const areaId = text(body.areaId, 'areaId') ?? source?.area_id ?? (categoryId ? this.structure.getCategory(categoryId)?.area_id : null) ?? null
    if (areaId) this.structure.requireArea(areaId)
    const status = oneOf(body.status, INCOME_STATUSES, 'status', 'expected')
    if (!MANUAL_INCOME_STATUSES.has(status)) throw invalid('status', 'recebida, parcial e atrasada são calculadas a partir dos recebimentos.')
    const id = newId('inc')
    const now = nowIso()
    return inTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO financial_expected_incomes (id, source_id, month, name, expected_cents, expected_date, status, area_id, category_id, external_key, notes, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          source?.id ?? null,
          month,
          text(body.name, 'name', 120) ?? source?.name ?? invalidName(),
          body.amount !== undefined && body.amount !== '' ? parseMoney(body.amount, 'amount') : (source?.expected_cents ?? invalidAmount()),
          optionalDate(body.expectedDate, 'expectedDate') ?? (source ? dueDate(month, source.expected_day) : null),
          status,
          areaId,
          categoryId,
          externalKey,
          text(body.notes, 'notes', 1000),
          now,
          now,
        )
      const created = this.requireExpected(id)
      audit(this.db, actor, 'expected_income', id, 'create', null, created)
      return this.presentExpected(created)
    })
  }

  updateExpected(id: string, body: Record<string, unknown>, actor: Actor) {
    return inTransaction(this.db, () => {
      const before = this.requireExpected(id)
      checkVersion(before, body.expectedVersion, 'A receita prevista')
      const status = has(body, 'status') ? oneOf(body.status, INCOME_STATUSES, 'status') : before.status
      if (has(body, 'status') && !MANUAL_INCOME_STATUSES.has(status)) throw invalid('status', 'recebida, parcial e atrasada são calculadas a partir dos recebimentos.')
      const expected = has(body, 'amount') ? parseMoney(body.amount, 'amount') : before.expected_cents
      if (expected < 0) throw invalid('amount', 'não pode ser negativo.')
      const committed = this.committedFixed(id)
      if (expected < committed && PLANNABLE_INCOME.has(status)) {
        throw new PlanningError(409, 'income_overcommitted', `Já há ${money(committed)} destinados desta receita. Reduza as destinações antes.`)
      }
      const categoryId = has(body, 'categoryId') ? text(body.categoryId, 'categoryId') : before.category_id
      if (categoryId && categoryId !== before.category_id) this.structure.requireCategory(categoryId)
      const areaId = has(body, 'areaId') ? text(body.areaId, 'areaId') : before.area_id
      if (areaId && areaId !== before.area_id) this.structure.requireArea(areaId)
      this.db
        .prepare(
          `UPDATE financial_expected_incomes SET name = ?, expected_cents = ?, expected_date = ?, status = ?, area_id = ?, category_id = ?, notes = ?,
             detached = CASE WHEN source_id IS NOT NULL THEN 1 ELSE detached END, version = version + 1, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          has(body, 'name') ? requiredText(body.name, 'name', 120) : before.name,
          expected,
          has(body, 'expectedDate') ? optionalDate(body.expectedDate, 'expectedDate') : before.expected_date,
          status,
          areaId,
          categoryId,
          has(body, 'notes') ? text(body.notes, 'notes', 1000) : before.notes,
          nowIso(),
          id,
        )
      const after = this.requireExpected(id)
      if (!PLANNABLE_INCOME.has(this.effectiveStatus(after))) this.flagFundingAtRisk(id, actor)
      audit(this.db, actor, 'expected_income', id, 'update', before, after)
      return this.presentExpected(after)
    })
  }

  // ---------------- receipts and reconciliation ----------------

  /**
   * Confirms money arrived. With a bank transaction it is reconciled;
   * without one it is money received outside the synced banks.
   * Partial, different and repeated receipts are all accepted.
   */
  recordReceipt(expectedId: string, body: Record<string, unknown>, actor: Actor) {
    return inTransaction(this.db, () => {
      const expected = this.requireExpected(expectedId)
      if (expected.status === 'cancelled') throw new PlanningError(409, 'income_cancelled', 'Esta receita está cancelada.')
      const transactionId = text(body.transactionId, 'transactionId')
      let source: TxSource | null = null
      let amount: number
      let receivedAt: string
      if (transactionId) {
        source = oneOf(body.source, ['pluggy', 'manual'] as const, 'source', 'pluggy')
        const entry = this.ledger.entry(source, transactionId)
        if (entry.flow !== 'income') throw new PlanningError(409, 'not_an_income', `Só entradas conciliam uma receita (esta é ${entry.flow}).`)
        const other = this.db
          .prepare(`SELECT expected_income_id FROM financial_income_receipts WHERE transaction_src = ? AND transaction_id = ?`)
          .get(source, transactionId) as { expected_income_id: string } | undefined
        if (other) throw new PlanningError(409, 'receipt_already_reconciled', 'Esta entrada já concilia outra receita prevista.', { expectedIncomeId: other.expected_income_id })
        amount = body.amount !== undefined && body.amount !== '' ? parseMoney(body.amount, 'amount') : Math.abs(entry.amountCents)
        if (amount > Math.abs(entry.amountCents)) throw invalid('amount', `não pode passar do valor da entrada (${money(Math.abs(entry.amountCents))}).`)
        receivedAt = entry.date
      } else {
        amount = parseMoney(body.amount, 'amount')
        receivedAt = optionalDate(body.receivedAt, 'receivedAt') ?? today()
      }
      if (amount <= 0) throw invalid('amount', 'precisa ser positivo.')
      const id = newId('rcp')
      this.db
        .prepare(
          `INSERT INTO financial_income_receipts (id, expected_income_id, transaction_id, transaction_src, amount_cents, received_at, notes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, expectedId, transactionId, source, amount, receivedAt, text(body.notes, 'notes', 500), nowIso())
      audit(this.db, actor, 'expected_income', expectedId, 'receipt', null, { receiptId: id, amount: money(amount), source, transactionId })
      return this.presentExpected(this.requireExpected(expectedId))
    })
  }

  removeReceipt(receiptId: string, actor: Actor) {
    return inTransaction(this.db, () => {
      const row = this.db.prepare('SELECT * FROM financial_income_receipts WHERE id = ?').get(receiptId) as Record<string, unknown> | undefined
      if (!row) throw new PlanningError(404, 'receipt_not_found', 'Recebimento não encontrado.')
      this.db.prepare('DELETE FROM financial_income_receipts WHERE id = ?').run(receiptId)
      audit(this.db, actor, 'expected_income', String(row.expected_income_id), 'receipt_undo', row, null)
      return this.presentExpected(this.requireExpected(String(row.expected_income_id)))
    })
  }

  /**
   * Bank credits of the month not yet reconciled, with candidate expected
   * incomes by value and date. Nothing is reconciled automatically.
   */
  reconciliationCandidates(month: string) {
    requireMonth(month)
    const used = new Set(
      (this.db.prepare(`SELECT transaction_src || ':' || transaction_id AS key FROM financial_income_receipts WHERE transaction_id IS NOT NULL`).all() as Array<{ key: string }>).map(
        row => row.key,
      ),
    )
    const window = [addMonths(month, -1), month, addMonths(month, 1)]
    const open = this.db
      .prepare(`SELECT * FROM financial_expected_incomes WHERE month IN (?, ?, ?) AND status NOT IN ('cancelled')`)
      .all(...window) as ExpectedRow[]
    const credits = this.ledger.entries({ month }).filter(entry => entry.flow === 'income' && !used.has(`${entry.source}:${entry.transactionId}`))
    return {
      month,
      unreconciled: credits.map(entry => {
        const candidates = open
          .map(row => {
            const missing = row.expected_cents - this.receivedOf(row.id)
            if (missing <= 0) return null
            const diff = Math.abs(missing - entry.amountCents)
            const name = row.name.toLowerCase()
            const text = `${entry.description ?? ''} ${entry.merchant ?? ''}`.toLowerCase()
            const nameHit = name.split(/\s+/).some(token => token.length >= 4 && text.includes(token))
            const confidence = Math.max(0, Math.min(100, (diff === 0 ? 70 : diff <= missing * 0.05 ? 45 : 10) + (nameHit ? 30 : 0)))
            return { expectedIncomeId: row.id, name: row.name, month: row.month, missing: money(missing), confidence }
          })
          .filter((row): row is NonNullable<typeof row> => Boolean(row) && row!.confidence >= 40)
          .sort((a, b) => b.confidence - a.confidence)
          .slice(0, 3)
        return { transaction: this.ledger.presentEntry(entry), candidates }
      }),
    }
  }

  receivedOf(expectedId: string) {
    return (this.db.prepare('SELECT coalesce(sum(amount_cents), 0) AS total FROM financial_income_receipts WHERE expected_income_id = ?').get(expectedId) as { total: number }).total
  }

  effectiveStatus(row: ExpectedRow, received = this.receivedOf(row.id)): ExpectedRow['status'] {
    if (row.status === 'cancelled') return 'cancelled'
    if (row.expected_cents > 0 && received >= row.expected_cents) return 'received'
    if (received > 0) return 'partially_received'
    if (row.status !== 'expected') return row.status
    const due = row.expected_date ?? dueDate(row.month, 31)!
    return due < today() ? 'late' : 'expected'
  }

  presentExpected(row: ExpectedRow) {
    const received = this.receivedOf(row.id)
    const status = this.effectiveStatus(row, received)
    const receipts = this.db.prepare('SELECT * FROM financial_income_receipts WHERE expected_income_id = ? ORDER BY received_at').all(row.id) as Array<Record<string, any>>
    return {
      id: row.id,
      sourceId: row.source_id,
      month: row.month,
      name: row.name,
      expected: money(row.expected_cents),
      received: money(received),
      missing: money(Math.max(row.expected_cents - received, 0)),
      difference: received > row.expected_cents ? money(received - row.expected_cents) : null,
      expectedDate: row.expected_date,
      status,
      storedStatus: row.status,
      countsAsMoney: PLANNABLE_INCOME.has(status),
      confirmed: status === 'received' || status === 'partially_received',
      area: this.structure.areaRef(row.area_id),
      category: this.structure.categoryRef(row.category_id),
      receipts: receipts.map(receipt => ({
        id: receipt.id,
        amount: money(receipt.amount_cents),
        receivedAt: receipt.received_at,
        source: receipt.transaction_src,
        transactionId: receipt.transaction_id,
        notes: receipt.notes,
      })),
      notes: row.notes,
      version: row.version,
      updatedAt: row.updated_at,
    }
  }

  presentSource(row: SourceRow) {
    const history = this.db
      .prepare(
        `SELECT e.month, e.expected_cents, coalesce(sum(r.amount_cents), 0) AS received
           FROM financial_expected_incomes e LEFT JOIN financial_income_receipts r ON r.expected_income_id = e.id
          WHERE e.source_id = ? GROUP BY e.id ORDER BY e.month`,
      )
      .all(row.id) as Array<{ month: string; expected_cents: number; received: number }>
    return {
      id: row.id,
      name: row.name,
      kind: row.kind,
      category: this.structure.categoryRef(row.category_id),
      area: this.structure.areaRef(row.area_id),
      expected: money(row.expected_cents),
      periodicity: row.periodicity,
      totalInstallments: row.total_installments,
      expectedDay: row.expected_day,
      startMonth: row.start_month,
      endMonth: row.end_month,
      restrictions: row.restrictions,
      status: row.status,
      notes: row.notes,
      history: history.map(item => ({ month: item.month, expected: money(item.expected_cents), received: money(item.received) })),
      version: row.version,
    }
  }

  // ---------------- internals ----------------

  private committedFixed(expectedId: string) {
    return (
      this.db
        .prepare(`SELECT coalesce(sum(amount_cents), 0) AS total FROM financial_funding_allocations WHERE expected_income_id = ? AND status = 'active' AND mode = 'fixed'`)
        .get(expectedId) as { total: number }
    ).total
  }

  /** Funding from money that stopped counting stays visible but flagged; nothing is deleted. */
  private flagFundingAtRisk(expectedId: string, actor: Actor) {
    const count = (this.db.prepare(`SELECT count(*) AS n FROM financial_funding_allocations WHERE expected_income_id = ? AND status = 'active'`).get(expectedId) as { n: number }).n
    if (count > 0) audit(this.db, actor, 'expected_income', expectedId, 'funding_at_risk', null, { allocations: count })
  }

  private setExpectedStatus(row: ExpectedRow, status: string, actor: Actor) {
    this.db.prepare('UPDATE financial_expected_incomes SET status = ?, version = version + 1, updated_at = ? WHERE id = ?').run(status, nowIso(), row.id)
    audit(this.db, actor, 'expected_income', row.id, 'status', { status: row.status }, { status })
  }

  private generate(source: SourceRow, from: string, until: string, status: string, actor: Actor) {
    if (source.status !== 'active') return []
    const created: string[] = []
    const start = from < source.start_month ? source.start_month : from
    const last =
      source.periodicity === 'once'
        ? source.start_month
        : source.periodicity === 'installments' && source.total_installments
          ? addMonths(source.start_month, source.total_installments - 1)
          : source.end_month
    const end = last && last < until ? last : until
    if (start > end) return created
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO financial_expected_incomes (id, source_id, month, name, expected_cents, expected_date, status, area_id, category_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (const month of monthsBetween(start, end)) {
      const diff = monthDiff(source.start_month, month)
      if (source.periodicity === 'once' ? diff !== 0 : diff % STEP[source.periodicity] !== 0) continue
      const id = newId('inc')
      const installment = source.periodicity === 'installments' ? diff + 1 : null
      const result = insert.run(
        id,
        source.id,
        month,
        installment ? `${source.name} (${installment}/${source.total_installments})` : source.name,
        source.expected_cents,
        dueDate(month, source.expected_day),
        status,
        source.area_id,
        source.category_id,
        nowIso(),
        nowIso(),
      )
      if (result.changes) {
        created.push(id)
        audit(this.db, actor, 'expected_income', id, 'generate', null, { sourceId: source.id, month })
      }
    }
    return created
  }

  private horizon(source: SourceRow) {
    if (source.periodicity === 'once') return source.start_month
    if (source.periodicity === 'installments' && source.total_installments) return addMonths(source.start_month, source.total_installments - 1)
    const base = source.start_month > today().slice(0, 7) ? source.start_month : today().slice(0, 7)
    const horizon = addMonths(base, 11)
    return source.end_month && source.end_month < horizon ? source.end_month : horizon
  }

  private expectedOfSource(sourceId: string) {
    return this.db.prepare('SELECT * FROM financial_expected_incomes WHERE source_id = ? ORDER BY month').all(sourceId) as ExpectedRow[]
  }

  private sourceValues(body: Record<string, unknown>) {
    const categoryId = text(body.categoryId, 'categoryId')
    const category = categoryId ? this.structure.requireCategory(categoryId) : undefined
    const areaId = text(body.areaId, 'areaId') ?? category?.area_id ?? null
    if (areaId) this.structure.requireArea(areaId)
    const periodicity = oneOf(body.periodicity, SOURCE_PERIODICITIES, 'periodicity', 'monthly')
    const totalInstallments = optionalInt(body.totalInstallments, 'totalInstallments', 1, 480)
    if (periodicity === 'installments' && !totalInstallments) throw invalid('totalInstallments', 'é obrigatório para venda parcelada.')
    const startMonth = requireMonth(body.startMonth, 'startMonth')
    const endMonth = optionalMonth(body.endMonth, 'endMonth')
    if (endMonth && endMonth < startMonth) throw invalid('endMonth', 'não pode ser antes de startMonth.')
    const expected = parseMoney(body.amount ?? body.expectedAmount ?? '0', 'amount')
    if (expected < 0) throw invalid('amount', 'não pode ser negativo.')
    return {
      name: requiredText(body.name, 'name', 120),
      category_id: categoryId,
      area_id: areaId,
      kind: oneOf(body.kind, SOURCE_KINDS, 'kind', 'other'),
      expected_cents: expected,
      periodicity,
      total_installments: periodicity === 'installments' ? totalInstallments : null,
      expected_day: optionalInt(body.expectedDay, 'expectedDay', 1, 31),
      start_month: startMonth,
      end_month: endMonth,
      restrictions: text(body.restrictions, 'restrictions', 500),
      status: oneOf(body.status, ['active', 'paused', 'ended', 'cancelled'] as const, 'status', 'active'),
      notes: text(body.notes, 'notes', 1000),
    }
  }

  private sourceBody(row: SourceRow): Record<string, unknown> {
    return {
      name: row.name,
      categoryId: row.category_id,
      areaId: row.area_id,
      kind: row.kind,
      amount: money(row.expected_cents),
      periodicity: row.periodicity,
      totalInstallments: row.total_installments,
      expectedDay: row.expected_day,
      startMonth: row.start_month,
      endMonth: row.end_month,
      restrictions: row.restrictions,
      status: row.status,
      notes: row.notes,
    }
  }
}

function invalidName(): never {
  throw invalid('name', 'é obrigatório quando não há fonte.')
}

function invalidAmount(): never {
  throw invalid('amount', 'é obrigatório quando não há fonte.')
}
