import { fold } from '../finance/cardDetail.js'
import type { FinanceDb } from '../finance/db.js'
import { isBillPayment, isRefund } from '../finance/detailService.js'
import {
  type Actor,
  PlanningError,
  audit,
  inTransaction,
  invalid,
  money,
  newId,
  nowIso,
  parseMoney,
  parsePercent,
  percent,
  splitCents,
  text,
} from './common.js'
import type { StructureService } from './structure.js'

export type TxSource = 'pluggy' | 'manual'

/** One transaction as management sees it, after transfers and bill payments are taken out. */
export interface LedgerEntry {
  transactionId: string
  source: TxSource
  date: string
  month: string
  description: string | null
  merchant: string | null
  accountId: string | null
  accountName: string | null
  accountType: string | null
  currency: string | null
  /** expense, income, refund (negative expense) or ignored (transfer, bill payment). */
  flow: 'expense' | 'income' | 'refund' | 'ignored'
  ignoredReason: string | null
  amountCents: number
  pieces: Array<{ areaId: string | null; categoryId: string | null; amountCents: number; shareBp: number | null; origin: string }>
  installmentNumber: number | null
  totalInstallments: number | null
  purchaseDate: string | null
  purchaseAmountCents: number | null
  billId: string | null
}

interface StoredTx {
  pluggy_transaction_id: string
  pluggy_account_id: string
  description: string | null
  merchant_original: string | null
  amount_cents: number
  amount_in_account_currency_cents: number | null
  currency_code: string | null
  account_currency_code: string | null
  date: string
  type: string | null
  category_original: string | null
  installment_number: number | null
  total_installments: number | null
  purchase_date: string | null
  purchase_amount_cents: number | null
  pluggy_bill_id: string | null
  is_iof: number
  account_name: string | null
  account_type: string | null
}

const DEFAULT_PERSONAL = 'area_pessoal'
const DEFAULT_BUSINESS = 'area_prosperfy'

/**
 * Reads bank and manual transactions as management entries. Never writes
 * to the Pluggy rows: corrections go to financial_tx_allocations.
 */
export class LedgerService {
  constructor(
    private readonly db: FinanceDb,
    private readonly structure: StructureService,
  ) {}

  entries(filters: { from?: string; to?: string; month?: string; accountId?: string } = {}): LedgerEntry[] {
    const from = filters.month ? `${filters.month}-01` : filters.from
    const to = filters.month ? `${filters.month}-31` : filters.to
    const out: LedgerEntry[] = []
    const ignored = this.ignoredBankTransactions()

    const conditions = ['t.deleted_at IS NULL']
    const params: Record<string, unknown> = {}
    if (from) {
      conditions.push('substr(t.date, 1, 10) >= @from')
      params.from = from
    }
    if (to) {
      conditions.push('substr(t.date, 1, 10) <= @to')
      params.to = to
    }
    if (filters.accountId) {
      conditions.push('t.pluggy_account_id = @accountId')
      params.accountId = filters.accountId
    }
    const rows = this.db
      .prepare(
        `SELECT t.*, a.name AS account_name, a.type AS account_type
           FROM financial_transactions t
           JOIN financial_accounts a ON a.pluggy_account_id = t.pluggy_account_id
          WHERE ${conditions.join(' AND ')}
          ORDER BY t.date`,
      )
      .all(params) as StoredTx[]
    for (const row of rows) out.push(this.fromBank(row, ignored))

    if (!filters.accountId) {
      const manualConditions = ['deleted_at IS NULL']
      if (from) manualConditions.push('substr(occurred_at, 1, 10) >= @from')
      if (to) manualConditions.push('substr(occurred_at, 1, 10) <= @to')
      const manual = this.db
        .prepare(`SELECT * FROM financial_manual_transactions WHERE ${manualConditions.join(' AND ')} ORDER BY occurred_at`)
        .all(params) as Array<Record<string, any>>
      for (const row of manual) out.push(this.fromManual(row))
    }
    return out
  }

  entry(source: TxSource, transactionId: string): LedgerEntry {
    if (source === 'pluggy') {
      const row = this.db
        .prepare(
          `SELECT t.*, a.name AS account_name, a.type AS account_type
             FROM financial_transactions t
             JOIN financial_accounts a ON a.pluggy_account_id = t.pluggy_account_id
            WHERE t.pluggy_transaction_id = ? AND t.deleted_at IS NULL`,
        )
        .get(transactionId) as StoredTx | undefined
      if (!row) throw new PlanningError(404, 'transaction_not_found', 'Transação não encontrada.')
      return this.fromBank(row, this.ignoredBankTransactions())
    }
    const row = this.db.prepare('SELECT * FROM financial_manual_transactions WHERE id = ? AND deleted_at IS NULL').get(transactionId) as
      | Record<string, any>
      | undefined
    if (!row) throw new PlanningError(404, 'transaction_not_found', 'Lançamento manual não encontrado.')
    return this.fromManual(row)
  }

  /**
   * Classifies (or splits) a transaction by area and category. pieces is
   * [{areaId, categoryId, amount | percent}]; one piece = the whole value.
   * The bank row is untouched; a later call replaces the classification.
   */
  classify(source: TxSource, transactionId: string, rawPieces: Array<Record<string, unknown>>, actor: Actor, origin = 'manual') {
    const entry = this.entry(source, transactionId)
    if (entry.flow === 'ignored') {
      throw new PlanningError(409, 'transaction_ignored', `Esta transação não entra nos gastos (${entry.ignoredReason}). Classifique as compras que a compõem.`)
    }
    if (rawPieces.length === 0) throw invalid('pieces', 'precisa de pelo menos uma parte.')
    const total = Math.abs(entry.amountCents)
    const parsed = rawPieces.map((piece, index) => {
      const areaId = text(piece.areaId, `pieces[${index}].areaId`)
      const categoryId = text(piece.categoryId, `pieces[${index}].categoryId`)
      if (!areaId && !categoryId) throw invalid(`pieces[${index}]`, 'precisa de área ou categoria.')
      const category = categoryId ? this.structure.requireCategory(categoryId) : undefined
      if (areaId) this.structure.requireArea(areaId)
      const hasAmount = piece.amount !== undefined && piece.amount !== null && piece.amount !== ''
      const hasPercent = piece.percent !== undefined && piece.percent !== null && piece.percent !== ''
      if (rawPieces.length > 1 && hasAmount === hasPercent) throw invalid(`pieces[${index}]`, 'precisa de amount ou percent (um dos dois).')
      return {
        areaId: areaId ?? category?.area_id ?? null,
        categoryId: categoryId ?? null,
        amount: hasAmount ? parseMoney(piece.amount, `pieces[${index}].amount`) : null,
        bp: hasPercent ? parsePercent(piece.percent, `pieces[${index}].percent`) : null,
      }
    })
    let amounts: number[]
    let shares: Array<number | null>
    if (parsed.length === 1 && parsed[0].amount === null && parsed[0].bp === null) {
      amounts = [total]
      shares = [10000]
    } else if (parsed.every(piece => piece.bp !== null)) {
      const sum = parsed.reduce((acc, piece) => acc + (piece.bp ?? 0), 0)
      if (sum !== 10000) throw invalid('pieces', `os percentuais precisam somar 100 (somam ${percent(sum)}).`)
      amounts = splitCents(total, parsed.map(piece => piece.bp!))
      shares = parsed.map(piece => piece.bp)
    } else if (parsed.every(piece => piece.amount !== null)) {
      const sum = parsed.reduce((acc, piece) => acc + (piece.amount ?? 0), 0)
      if (sum !== total) throw invalid('pieces', `os valores precisam somar ${money(total)} (somam ${money(sum)}).`)
      if (parsed.some(piece => (piece.amount ?? 0) <= 0)) throw invalid('pieces', 'cada valor precisa ser positivo.')
      amounts = parsed.map(piece => piece.amount!)
      shares = parsed.map(() => null)
    } else {
      throw invalid('pieces', 'use só valores ou só percentuais em um mesmo rateio.')
    }

    return inTransaction(this.db, () => {
      const before = this.allocationRows(source, transactionId)
      this.db.prepare('DELETE FROM financial_tx_allocations WHERE transaction_src = ? AND transaction_id = ?').run(source, transactionId)
      const insert = this.db.prepare(
        `INSERT INTO financial_tx_allocations (id, transaction_id, transaction_src, area_id, category_id, amount_cents, share_bp, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const now = nowIso()
      parsed.forEach((piece, index) => insert.run(newId('alc'), transactionId, source, piece.areaId, piece.categoryId, amounts[index], shares[index], origin, now))
      // Keep the legacy 008 tables in step so older readers agree.
      if (source === 'pluggy' && parsed.length === 1 && parsed[0].categoryId) {
        const row = this.db.prepare('SELECT category_original FROM financial_transactions WHERE pluggy_transaction_id = ?').get(transactionId) as {
          category_original: string | null
        }
        this.db
          .prepare(
            `INSERT INTO financial_category_overrides (pluggy_transaction_id, category_id, previous_category_original, overridden_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(pluggy_transaction_id) DO UPDATE SET category_id = excluded.category_id, overridden_by = excluded.overridden_by, updated_at = excluded.updated_at`,
          )
          .run(transactionId, parsed[0].categoryId, row.category_original, `${actor.origin}:${actor.actor}`, now, now)
        this.db
          .prepare(`UPDATE financial_category_suggestions SET status = 'approved', category_id = ? WHERE pluggy_transaction_id = ? AND status = 'pending'`)
          .run(parsed[0].categoryId, transactionId)
      }
      const after = this.allocationRows(source, transactionId)
      audit(this.db, actor, 'transaction_classification', `${source}:${transactionId}`, before.length ? 'update' : 'create', before, after)
      return this.presentEntry(this.entry(source, transactionId))
    })
  }

  /** Undo: back to whatever the bank or the older override said. */
  unclassify(source: TxSource, transactionId: string, actor: Actor) {
    return inTransaction(this.db, () => {
      const before = this.allocationRows(source, transactionId)
      if (before.length === 0) throw new PlanningError(404, 'no_classification', 'Não há classificação gerencial para desfazer.')
      this.db.prepare('DELETE FROM financial_tx_allocations WHERE transaction_src = ? AND transaction_id = ?').run(source, transactionId)
      audit(this.db, actor, 'transaction_classification', `${source}:${transactionId}`, 'undo', before, null)
      return this.presentEntry(this.entry(source, transactionId))
    })
  }

  presentEntry(entry: LedgerEntry) {
    return {
      transactionId: entry.transactionId,
      source: entry.source,
      date: entry.date,
      description: entry.description,
      merchant: entry.merchant,
      account: entry.accountName,
      accountId: entry.accountId,
      accountType: entry.accountType,
      flow: entry.flow,
      ignoredReason: entry.ignoredReason,
      amount: money(entry.amountCents),
      installment: entry.totalInstallments ? `${entry.installmentNumber}/${entry.totalInstallments}` : null,
      purchaseDate: entry.purchaseDate,
      purchaseAmount: money(entry.purchaseAmountCents),
      pieces: entry.pieces.map(piece => ({
        area: this.structure.areaRef(piece.areaId),
        category: this.structure.categoryRef(piece.categoryId),
        amount: money(piece.amountCents),
        percent: percent(piece.shareBp),
        origin: piece.origin,
      })),
      classified: entry.pieces.some(piece => piece.categoryId),
    }
  }

  private allocationRows(source: TxSource, transactionId: string) {
    return this.db
      .prepare('SELECT * FROM financial_tx_allocations WHERE transaction_src = ? AND transaction_id = ? ORDER BY created_at, id')
      .all(source, transactionId) as Array<{ area_id: string | null; category_id: string | null; amount_cents: number; share_bp: number | null; source: string }>
  }

  private ignoredBankTransactions() {
    const rows = this.db
      .prepare(
        `SELECT source_transaction_id, target_transaction_id, link_type FROM financial_tx_links
          WHERE status = 'confirmed' AND link_type IN ('own_transfer', 'bill_payment')`,
      )
      .all() as Array<{ source_transaction_id: string; target_transaction_id: string | null; link_type: string }>
    const map = new Map<string, string>()
    for (const row of rows) {
      map.set(row.source_transaction_id, row.link_type === 'bill_payment' ? 'pagamento de fatura' : 'transferência entre contas próprias')
      if (row.link_type === 'own_transfer' && row.target_transaction_id) map.set(row.target_transaction_id, 'transferência entre contas próprias')
    }
    return map
  }

  private fromBank(row: StoredTx, ignored: Map<string, string>): LedgerEntry {
    const amount = this.effectiveAmount(row)
    const isCard = row.account_type === 'CREDIT'
    const debit = (row.type ?? '').toUpperCase() === 'DEBIT' || (!row.type && row.amount_cents < 0)
    let flow: LedgerEntry['flow']
    let reason: string | null = ignored.get(row.pluggy_transaction_id) ?? null
    if (!reason && !isCard && isBillPayment(row.description)) reason = 'pagamento de fatura'
    if (reason) flow = 'ignored'
    else if (amount === null) {
      flow = 'ignored'
      reason = 'moeda sem conversão'
    } else if (debit) flow = 'expense'
    else if (isCard && isBillPayment(row.description)) {
      flow = 'ignored'
      reason = 'pagamento recebido na fatura'
    } else if (isCard || isRefund(row.description)) flow = 'refund'
    else flow = 'income'
    const value = amount ?? Math.abs(row.amount_cents)
    return {
      transactionId: row.pluggy_transaction_id,
      source: 'pluggy',
      date: row.date.slice(0, 10),
      month: row.date.slice(0, 7),
      description: row.description,
      merchant: row.merchant_original,
      accountId: row.pluggy_account_id,
      accountName: row.account_name,
      accountType: row.account_type,
      currency: row.account_currency_code ?? row.currency_code,
      flow,
      ignoredReason: reason,
      amountCents: flow === 'refund' ? -value : value,
      pieces: flow === 'ignored' ? [] : this.piecesForBank(row, value),
      installmentNumber: row.installment_number,
      totalInstallments: row.total_installments,
      purchaseDate: row.purchase_date,
      purchaseAmountCents: row.purchase_amount_cents,
      billId: row.pluggy_bill_id,
    }
  }

  private fromManual(row: Record<string, any>): LedgerEntry {
    const value = Math.abs(Number(row.amount_cents))
    const flow = row.direction === 'income' ? 'income' : 'expense'
    const explicit = this.allocationRows('manual', String(row.id))
    const category = row.category_id ? this.structure.getCategory(String(row.category_id)) : undefined
    return {
      transactionId: String(row.id),
      source: 'manual',
      date: String(row.occurred_at).slice(0, 10),
      month: String(row.occurred_at).slice(0, 7),
      description: row.description ?? null,
      merchant: null,
      accountId: row.account_id ?? null,
      accountName: 'Lançamento manual',
      accountType: 'MANUAL',
      currency: 'BRL',
      flow,
      ignoredReason: null,
      amountCents: value,
      pieces: explicit.length
        ? explicit.map(piece => ({ areaId: piece.area_id, categoryId: piece.category_id, amountCents: piece.amount_cents, shareBp: piece.share_bp, origin: piece.source }))
        : [{ areaId: category?.area_id ?? DEFAULT_PERSONAL, categoryId: category?.id ?? null, amountCents: value, shareBp: 10000, origin: 'manual_entry' }],
      installmentNumber: null,
      totalInstallments: null,
      purchaseDate: null,
      purchaseAmountCents: null,
      billId: null,
    }
  }

  /** Order: v3 allocations, then 008 splits, then override/bank category. */
  private piecesForBank(row: StoredTx, value: number): LedgerEntry['pieces'] {
    const explicit = this.allocationRows('pluggy', row.pluggy_transaction_id)
    if (explicit.length) {
      const weights = explicit.map(piece => piece.amount_cents)
      const amounts = splitCents(value, weights)
      return explicit.map((piece, index) => ({
        areaId: piece.area_id,
        categoryId: piece.category_id,
        amountCents: amounts[index],
        shareBp: piece.share_bp,
        origin: piece.source,
      }))
    }
    const scope = this.db.prepare('SELECT scope FROM financial_transaction_scope WHERE pluggy_transaction_id = ?').get(row.pluggy_transaction_id) as
      | { scope: string }
      | undefined
    const splits = this.db
      .prepare('SELECT category_id, percent FROM financial_transaction_splits WHERE pluggy_transaction_id = ? ORDER BY rowid')
      .all(row.pluggy_transaction_id) as Array<{ category_id: string; percent: number }>
    if (splits.length) {
      const amounts = splitCents(value, splits.map(split => split.percent))
      return splits.map((split, index) => {
        const category = this.structure.getCategory(split.category_id)
        return {
          areaId: category?.area_id ?? (scope?.scope === 'business' ? DEFAULT_BUSINESS : DEFAULT_PERSONAL),
          categoryId: split.category_id,
          amountCents: amounts[index],
          shareBp: split.percent * 100,
          origin: 'legacy_split',
        }
      })
    }
    const override = this.db.prepare('SELECT category_id FROM financial_category_overrides WHERE pluggy_transaction_id = ?').get(row.pluggy_transaction_id) as
      | { category_id: string }
      | undefined
    let category = override ? this.structure.getCategory(override.category_id) : undefined
    let origin = override ? 'approved' : 'unclassified'
    if (!category && row.category_original) {
      const matches = this.db
        .prepare(`SELECT * FROM financial_categories WHERE lower(name) = lower(?) AND status = 'active'`)
        .all(row.category_original) as Array<{ id: string; area_id: string | null }>
      if (matches.length === 1) {
        category = this.structure.getCategory(matches[0].id)
        origin = 'bank_category'
      }
    }
    const areaId = scope
      ? scope.scope === 'business'
        ? category?.area_id && this.structure.rootArea(category.area_id)?.kind !== 'personal'
          ? category.area_id
          : DEFAULT_BUSINESS
        : category?.area_id && this.structure.rootArea(category.area_id)?.kind === 'personal'
          ? category.area_id
          : DEFAULT_PERSONAL
      : (category?.area_id ?? null)
    return [{ areaId, categoryId: category?.id ?? null, amountCents: value, shareBp: 10000, origin }]
  }

  private effectiveAmount(row: StoredTx): number | null {
    const tx = (row.currency_code ?? '').toUpperCase()
    const account = (row.account_currency_code ?? '').toUpperCase()
    if (!tx || !account || tx === account) return Math.abs(row.amount_cents)
    if (row.amount_in_account_currency_cents != null) return Math.abs(row.amount_in_account_currency_cents)
    return null
  }
}

export function merchantKey(entry: Pick<LedgerEntry, 'merchant' | 'description'>) {
  return fold(entry.merchant || entry.description || '')
}
