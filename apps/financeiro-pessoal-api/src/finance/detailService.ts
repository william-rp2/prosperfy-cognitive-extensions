import { createHash, randomUUID } from 'node:crypto'

import { extractCardDetail, fold, isIofText } from './cardDetail.js'
import type { CategoriesRepository, FinancialCategoryRow } from './categoriesRepository.js'
import { CategoryOverridesRepository } from './categoryOverridesRepository.js'
import type { FinanceDb } from './db.js'
import { fromCents } from './types.js'

export class DetailError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

type Scope = 'personal' | 'business'

interface StoredTx {
  pluggy_transaction_id: string
  pluggy_account_id: string
  description: string | null
  merchant_original: string | null
  amount_cents: number
  currency_code: string | null
  amount_in_account_currency_cents: number | null
  account_currency_code: string | null
  date: string
  type: string | null
  category_original: string | null
  raw_data: string | null
  installment_number: number | null
  total_installments: number | null
  remaining_installments: number | null
  purchase_date: string | null
  purchase_amount_cents: number | null
  pluggy_bill_id: string | null
  foreign_currency: string | null
  foreign_amount_cents: number | null
  brl_amount_cents: number | null
  is_iof: number
  account_name: string | null
  account_type: string | null
}

interface SplitRow {
  pluggy_transaction_id: string
  category_id: string
  percent: number
  amount_cents: number
}

interface LinkRow {
  id: string
  link_type: string
  source_transaction_id: string
  target_transaction_id: string | null
  target_bill_id: string | null
  status: string
}

const CARD_COLUMNS = [
  'installment_number',
  'total_installments',
  'remaining_installments',
  'purchase_date',
  'purchase_amount_cents',
  'pluggy_bill_id',
  'foreign_currency',
  'foreign_amount_cents',
  'brl_amount_cents',
  'is_iof',
] as const

export class DetailService {
  private readonly overrides: CategoryOverridesRepository

  constructor(
    private readonly db: FinanceDb,
    private readonly categories: CategoriesRepository,
  ) {
    this.overrides = new CategoryOverridesRepository(db)
  }

  refresh() {
    this.promoteMetadata()
    this.suggestLinks()
    this.applyMerchantRules()
  }

  listCategories() {
    return this.categories.listAll().map(category => this.categoryPayload(category))
  }

  listInstallments(filters: { accountId?: string; month?: string; limit?: number; onlyInstallments?: boolean }) {
    this.refresh()
    const limit = clampLimit(filters.limit)
    const conditions = [
      't.deleted_at IS NULL',
      't.is_iof = 0',
      '(t.total_installments IS NOT NULL OR t.foreign_currency IS NOT NULL OR t.pluggy_bill_id IS NOT NULL)',
    ]
    const params: Record<string, unknown> = { limit }
    if (filters.onlyInstallments) conditions.push('t.total_installments IS NOT NULL')
    if (filters.accountId) {
      conditions.push('t.pluggy_account_id = @accountId')
      params.accountId = filters.accountId
    }
    if (filters.month) {
      conditions.push("substr(t.date, 1, 7) = @month")
      params.month = filters.month
    }
    const rows = this.db
      .prepare(
        `SELECT t.*, a.name AS account_name, a.type AS account_type
         FROM financial_transactions t
         JOIN financial_accounts a ON a.pluggy_account_id = t.pluggy_account_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY t.date DESC
         LIMIT @limit`,
      )
      .all(params) as StoredTx[]
    return { installments: rows.map(row => this.presentTx(row)), total: rows.length }
  }

  futureCommitments(monthsAhead = 12, now = new Date()) {
    this.refresh()
    const horizon = clampMonths(monthsAhead)
    const startMonth = now.toISOString().slice(0, 7)
    const endMonth = addMonths(now.toISOString(), horizon).slice(0, 7)
    const rows = this.loadTxs()
    const groups = new Map<string, StoredTx>()
    for (const row of rows) {
      if (row.total_installments == null || row.installment_number == null || row.is_iof) continue
      const key = [
        row.pluggy_account_id,
        fold(row.merchant_original || row.description),
        row.total_installments,
        row.purchase_date ?? '',
        Math.abs(row.amount_cents),
      ].join('|')
      const current = groups.get(key)
      if (!current || (row.installment_number ?? 0) > (current.installment_number ?? 0)) groups.set(key, row)
    }

    const lines: Array<Record<string, unknown>> = []
    for (const sample of groups.values()) {
      const total = sample.total_installments ?? 0
      const seen = sample.installment_number ?? 0
      const splits = this.splitsFor(sample.pluggy_transaction_id)
      const category = this.effectiveCategory(sample)
      const scope = this.scopeFor(sample.pluggy_transaction_id, category)
      for (let number = seen + 1; number <= total; number += 1) {
        const when = addMonths(sample.date, number - seen)
        const month = when.slice(0, 7)
        if (month < startMonth || month > endMonth) continue
        const pieces = splits.length > 0 ? splits : [{ category_id: category?.id ?? '', percent: 100, amount_cents: Math.abs(sample.amount_cents), pluggy_transaction_id: sample.pluggy_transaction_id }]
        for (const piece of pieces) {
          const pieceCategory = piece.category_id ? this.categories.getById(piece.category_id) : category
          lines.push({
            month,
            kind: 'installment',
            accountId: sample.pluggy_account_id,
            accountName: sample.account_name,
            description: sample.description,
            category: pieceCategory?.name ?? null,
            categoryId: pieceCategory?.id ?? null,
            scope: pieceCategory?.scope ?? scope,
            installmentNumber: number,
            totalInstallments: total,
            amount: fromCents(piece.amount_cents),
            purchaseDate: sample.purchase_date,
          })
        }
      }
    }

    const installmentKeys = new Set(lines.map(line => `${line.month}|${fold(String(line.description ?? ''))}`))
    for (const recurring of this.projectRecurring(rows, startMonth, endMonth)) {
      const key = `${recurring.month}|${fold(String(recurring.description ?? ''))}`
      if (installmentKeys.has(key)) continue
      lines.push(recurring)
    }

    lines.sort((a, b) => String(a.month).localeCompare(String(b.month)) || String(a.description).localeCompare(String(b.description)))
    const byMonth = new Map<string, { month: string; total: number; count: number }>()
    for (const line of lines) {
      const bucket = byMonth.get(String(line.month)) ?? { month: String(line.month), total: 0, count: 0 }
      bucket.total = Math.round((bucket.total + Number(line.amount)) * 100) / 100
      bucket.count += 1
      byMonth.set(bucket.month, bucket)
    }
    return { commitments: lines, byMonth: [...byMonth.values()], generatedAt: now.toISOString() }
  }

  listSuggestions(limit = 50) {
    this.refresh()
    const rows = this.db
      .prepare(
        `SELECT s.id, s.pluggy_transaction_id, s.category_id, s.scope, s.source, s.status, t.description, t.date, t.amount_cents
         FROM financial_category_suggestions s
         JOIN financial_transactions t ON t.pluggy_transaction_id = s.pluggy_transaction_id
         WHERE s.status = 'pending'
         ORDER BY s.created_at DESC
         LIMIT ?`,
      )
      .all(clampLimit(limit)) as Array<Record<string, unknown>>
    return {
      suggestions: rows.map(row => ({
        id: row.id,
        transactionId: row.pluggy_transaction_id,
        description: row.description,
        date: row.date,
        amount: fromCents(Number(row.amount_cents)),
        categoryId: row.category_id,
        category: this.categories.getById(String(row.category_id))?.name ?? null,
        scope: row.scope,
        source: row.source,
        status: row.status,
      })),
    }
  }

  approveCategory(transactionId: string, categoryId: string, scope: Scope = 'personal') {
    const category = this.requireCategory(categoryId)
    const tx = this.requireTx(transactionId)
    const chosen = this.normalizeScope(scope)
    this.overrides.set(transactionId, category.id, tx.category_original, 'finance-detail')
    this.setScope(transactionId, chosen)
    this.db
      .prepare(
        `UPDATE financial_category_suggestions
         SET status = 'approved', category_id = ?, scope = ?
         WHERE pluggy_transaction_id = ? AND status = 'pending'`,
      )
      .run(category.id, chosen, transactionId)

    const links = this.linksFrom(transactionId, 'iof')
    for (const link of links) {
      if (link.status === 'confirmed') {
        const source = this.requireTx(link.source_transaction_id)
        this.overrides.set(link.source_transaction_id, category.id, source.category_original, 'finance-detail')
        this.setScope(link.source_transaction_id, chosen)
      } else if (link.status === 'suggested') {
        this.upsertSuggestion(link.source_transaction_id, category.id, chosen, 'iof_link')
      }
    }
    return { transactionId, category: this.categoryPayload(category), scope: chosen }
  }

  setMerchantRule(pattern: string, categoryId: string, scope: Scope = 'personal') {
    const category = this.requireCategory(categoryId)
    const normalized = fold(pattern)
    if (normalized.length < 3) throw new DetailError(400, 'invalid_pattern', 'O estabelecimento precisa de pelo menos 3 letras.')
    const chosen = this.normalizeScope(scope)
    const now = new Date().toISOString()
    this.db
      .prepare(
        `INSERT INTO financial_merchant_rules (id, pattern, category_id, scope, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(pattern) DO UPDATE SET category_id = excluded.category_id, scope = excluded.scope`,
      )
      .run(randomUUID(), normalized, category.id, chosen, now)
    const created = this.applyMerchantRules()
    return { pattern: normalized, category: this.categoryPayload(category), scope: chosen, suggestions: created }
  }

  setSplit(transactionId: string, parts: Array<{ categoryId: string; percent: number }>) {
    this.requireTx(transactionId)
    if (parts.length < 2) throw new DetailError(400, 'invalid_split', 'O rateio precisa de pelo menos duas categorias.')
    const resolved = parts.map(part => ({
      category: this.requireCategory(part.categoryId),
      percent: part.percent,
    }))
    if (resolved.some(part => !Number.isInteger(part.percent) || part.percent <= 0 || part.percent >= 100)) {
      throw new DetailError(400, 'invalid_split', 'Cada percentual precisa ser um inteiro entre 1 e 99.')
    }
    const sum = resolved.reduce((total, part) => total + part.percent, 0)
    if (sum !== 100) throw new DetailError(400, 'invalid_split', 'Os percentuais precisam somar 100.')
    const tx = this.requireTx(transactionId)
    const totalCents = Math.abs(tx.amount_cents)
    const now = new Date().toISOString()
    let allocated = 0
    const rows = resolved.map((part, index) => {
      const amount = index === resolved.length - 1 ? totalCents - allocated : Math.round((totalCents * part.percent) / 100)
      allocated += amount
      return { category: part.category, percent: part.percent, amount }
    })
    const write = this.db.transaction(() => {
      this.db.prepare('DELETE FROM financial_transaction_splits WHERE pluggy_transaction_id = ?').run(transactionId)
      const insert = this.db.prepare(
        `INSERT INTO financial_transaction_splits (id, pluggy_transaction_id, category_id, percent, amount_cents, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      for (const row of rows) insert.run(randomUUID(), transactionId, row.category.id, row.percent, row.amount, now)
    })
    write()
    return {
      transactionId,
      parts: rows.map(row => ({
        categoryId: row.category.id,
        category: row.category.name,
        percent: row.percent,
        amount: fromCents(row.amount),
      })),
    }
  }

  importPurchases(text: string) {
    const before = this.countTransactions()
    const parsed = parsePurchaseLines(text)
    if (parsed.length === 0) throw new DetailError(400, 'invalid_rows', 'Nenhuma linha de compra foi reconhecida.')
    const groups = new Map<string, typeof parsed>()
    for (const row of parsed) {
      const key = row.reference
        ? `ref:${fold(row.store)}|${row.date}|${fold(row.reference)}`
        : `row:${row.product}|${row.date}|${row.totalCents}|${fold(row.store)}|${fold(row.reference)}`
      const bucket = groups.get(key) ?? []
      bucket.push(row)
      groups.set(key, bucket)
    }

    let created = 0
    let duplicates = 0
    const documents: Array<Record<string, unknown>> = []
    const now = new Date().toISOString()
    for (const [key, items] of groups) {
      const externalKey = createHash('sha256').update(key).digest('hex')
      const existing = this.db.prepare('SELECT id FROM financial_documents WHERE external_key = ?').get(externalKey) as { id: string } | undefined
      if (existing) {
        duplicates += 1
        documents.push(this.presentDocument(existing.id))
        continue
      }
      const category = items[0].category ? this.requireCategory(items[0].category) : null
      const total = items.reduce((sum, item) => sum + item.totalCents, 0)
      const documentId = randomUUID()
      const insert = this.db.transaction(() => {
        this.db
          .prepare(
            `INSERT INTO financial_documents (id, kind, store, purchased_at, payment_terms, installment_count, category_id, reference, total_cents, source, external_key, created_at)
             VALUES (?, 'spreadsheet', ?, ?, ?, ?, ?, ?, ?, 'spreadsheet', ?, ?)`,
          )
          .run(
            documentId,
            items[0].store,
            items[0].date,
            items[0].terms,
            items[0].installments,
            category?.id ?? null,
            items[0].reference || null,
            total,
            externalKey,
            now,
          )
        const itemInsert = this.db.prepare(
          `INSERT INTO financial_document_items (id, document_id, product, quantity, unit_cents, total_cents, category_id)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        for (const item of items) {
          const itemCategory = item.category ? this.requireCategory(item.category) : category
          itemInsert.run(randomUUID(), documentId, item.product, item.quantity, item.unitCents, item.totalCents, itemCategory?.id ?? null)
        }
        this.suggestDocumentMatch(documentId, total, items[0].date, items[0].store)
      })
      insert()
      created += 1
      documents.push(this.presentDocument(documentId))
    }
    return {
      created,
      duplicates,
      transactionsBefore: before,
      transactionsAfter: this.countTransactions(),
      countedAsExpense: false,
      documents,
    }
  }

  listDocuments(status?: string) {
    const rows = this.db.prepare('SELECT id FROM financial_documents ORDER BY purchased_at DESC').all() as Array<{ id: string }>
    const documents = rows.map(row => this.presentDocument(row.id)).filter(document => {
      if (!status) return true
      const matchStatus = (document.match as { status?: string } | null)?.status ?? 'unmatched'
      return matchStatus === status
    })
    return { documents, countedAsExpense: false }
  }

  linkDocument(documentId: string, transactionId: string) {
    this.requireTx(transactionId)
    const document = this.db.prepare('SELECT id FROM financial_documents WHERE id = ?').get(documentId) as { id: string } | undefined
    if (!document) throw new DetailError(404, 'document_not_found', 'Comprovante não encontrado.')
    const before = this.countTransactions()
    const now = new Date().toISOString()
    this.db
      .prepare(
        `INSERT INTO financial_document_matches (id, document_id, pluggy_transaction_id, status, created_at)
         VALUES (?, ?, ?, 'confirmed', ?)
         ON CONFLICT(document_id, pluggy_transaction_id) DO UPDATE SET status = 'confirmed'`,
      )
      .run(randomUUID(), documentId, transactionId, now)
    return {
      document: this.presentDocument(documentId),
      transactionsBefore: before,
      transactionsAfter: this.countTransactions(),
      countedAsExpense: false,
    }
  }

  confirmLink(linkId: string) {
    const link = this.db.prepare('SELECT * FROM financial_tx_links WHERE id = ?').get(linkId) as LinkRow | undefined
    if (!link) throw new DetailError(404, 'link_not_found', 'Vínculo não encontrado.')
    this.db.prepare(`UPDATE financial_tx_links SET status = 'confirmed', updated_at = ? WHERE id = ?`).run(new Date().toISOString(), linkId)
    if (link.link_type === 'iof' && link.target_transaction_id) {
      const override = this.overrides.get(link.target_transaction_id)
      if (override) {
        const source = this.requireTx(link.source_transaction_id)
        const scope = this.scopeFor(link.target_transaction_id, this.categories.getById(override.category_id))
        this.overrides.set(link.source_transaction_id, override.category_id, source.category_original, 'finance-detail')
        this.setScope(link.source_transaction_id, scope)
      }
    }
    return { linkId, status: 'confirmed', linkType: link.link_type }
  }

  private promoteMetadata() {
    const rows = this.db
      .prepare(
        `SELECT pluggy_transaction_id, amount_cents, currency_code, amount_in_account_currency_cents, account_currency_code, description, raw_data,
                installment_number, total_installments, remaining_installments, purchase_date, purchase_amount_cents, pluggy_bill_id,
                foreign_currency, foreign_amount_cents, brl_amount_cents, is_iof
         FROM financial_transactions WHERE deleted_at IS NULL`,
      )
      .all() as Array<Record<string, unknown>>
    const update = this.db.prepare(
      `UPDATE financial_transactions SET
         installment_number = ?, total_installments = ?, remaining_installments = ?, purchase_date = ?, purchase_amount_cents = ?,
         pluggy_bill_id = ?, foreign_currency = ?, foreign_amount_cents = ?, brl_amount_cents = ?, is_iof = ?
       WHERE pluggy_transaction_id = ?`,
    )
    const write = this.db.transaction(() => {
      for (const row of rows) {
        let raw: unknown = null
        if (typeof row.raw_data === 'string' && row.raw_data) {
          try {
            raw = JSON.parse(row.raw_data)
          } catch {
            raw = null
          }
        }
        const detail = extractCardDetail({
          amountCents: Number(row.amount_cents),
          currencyCode: (row.currency_code as string | null) ?? null,
          accountCurrencyCode: (row.account_currency_code as string | null) ?? null,
          amountInAccountCurrencyCents: (row.amount_in_account_currency_cents as number | null) ?? null,
          description: (row.description as string | null) ?? null,
          rawData: raw,
        })
        const next = [
          detail.installmentNumber,
          detail.totalInstallments,
          detail.remainingInstallments,
          detail.purchaseDate,
          detail.purchaseAmountCents,
          detail.billId,
          detail.foreignCurrency,
          detail.foreignAmountCents,
          detail.brlAmountCents,
          detail.isIof ? 1 : 0,
        ]
        const current = CARD_COLUMNS.map(column => row[column] ?? null)
        if (next.every((value, index) => value === current[index] || (value == null && current[index] == null))) continue
        update.run(...next, row.pluggy_transaction_id)
      }
    })
    write()
  }

  private suggestLinks() {
    const txs = this.loadTxs()
    const existing = new Set(
      (this.db.prepare('SELECT source_transaction_id, link_type FROM financial_tx_links').all() as Array<{ source_transaction_id: string; link_type: string }>).map(
        row => `${row.source_transaction_id}|${row.link_type}`,
      ),
    )
    const bills = this.db
      .prepare('SELECT pluggy_bill_id, due_date, total_amount_cents FROM financial_credit_card_bills')
      .all() as Array<{ pluggy_bill_id: string; due_date: string | null; total_amount_cents: number | null }>

    for (const tx of txs) {
      if (tx.is_iof && !existing.has(`${tx.pluggy_transaction_id}|iof`)) {
        const candidates = txs
          .filter(other => other.pluggy_account_id === tx.pluggy_account_id && !other.is_iof && other.foreign_currency && daysBetween(other.date, tx.date) <= 5)
          .sort((a, b) => daysBetween(a.date, tx.date) - daysBetween(b.date, tx.date) || a.pluggy_transaction_id.localeCompare(b.pluggy_transaction_id))
        if (candidates.length > 0) {
          const closest = candidates[0]
          const second = candidates[1]
          const unique = !second || daysBetween(closest.date, tx.date) < daysBetween(second.date, tx.date)
          this.insertLink(tx.pluggy_transaction_id, closest.pluggy_transaction_id, null, 'iof', unique ? 'confirmed' : 'suggested')
          existing.add(`${tx.pluggy_transaction_id}|iof`)
        }
      }

      if (isBillPayment(tx.description) && tx.account_type === 'BANK' && !existing.has(`${tx.pluggy_transaction_id}|bill_payment`)) {
        const amount = Math.abs(tx.amount_cents)
        const matches = bills
          .filter(bill => bill.total_amount_cents != null && Math.abs(bill.total_amount_cents - amount) <= 100 && bill.due_date && daysBetween(bill.due_date, tx.date) <= 10)
          .sort((a, b) => Math.abs((a.total_amount_cents ?? 0) - amount) - Math.abs((b.total_amount_cents ?? 0) - amount))
        if (matches.length > 0) {
          const exact = matches.filter(bill => bill.total_amount_cents === amount)
          const chosen = (exact.length === 1 ? exact : matches).slice(0, 1)[0]
          const status = exact.length === 1 ? 'confirmed' : 'suggested'
          this.insertLink(tx.pluggy_transaction_id, null, chosen.pluggy_bill_id, 'bill_payment', status)
          existing.add(`${tx.pluggy_transaction_id}|bill_payment`)
        }
      }

      if (isRefund(tx.description) && !existing.has(`${tx.pluggy_transaction_id}|refund`)) {
        const amount = Math.abs(tx.amount_cents)
        const candidates = txs
          .filter(other => other.pluggy_transaction_id !== tx.pluggy_transaction_id && other.pluggy_account_id === tx.pluggy_account_id && !other.is_iof && !isRefund(other.description) && Math.abs(other.amount_cents) === amount && other.date <= tx.date && daysBetween(other.date, tx.date) <= 90 && sharesToken(`${other.merchant_original ?? ''} ${other.description ?? ''}`, tx.description ?? ''))
          .sort((a, b) => daysBetween(a.date, tx.date) - daysBetween(b.date, tx.date))
        if (candidates.length > 0) {
          this.insertLink(tx.pluggy_transaction_id, candidates[0].pluggy_transaction_id, null, 'refund', candidates.length === 1 ? 'confirmed' : 'suggested')
          existing.add(`${tx.pluggy_transaction_id}|refund`)
        }
      }
    }

    const banks = txs.filter(tx => tx.account_type === 'BANK' && !tx.is_iof)
    for (const debit of banks.filter(tx => tx.type === 'DEBIT')) {
      if (existing.has(`${debit.pluggy_transaction_id}|own_transfer`)) continue
      const credits = banks.filter(tx => tx.type === 'CREDIT' && tx.pluggy_account_id !== debit.pluggy_account_id && Math.abs(tx.amount_cents) === Math.abs(debit.amount_cents) && daysBetween(tx.date, debit.date) <= 2)
      if (credits.length !== 1) continue
      this.insertLink(debit.pluggy_transaction_id, credits[0].pluggy_transaction_id, null, 'own_transfer', 'confirmed')
      existing.add(`${debit.pluggy_transaction_id}|own_transfer`)
    }
  }

  private applyMerchantRules() {
    const rules = this.db.prepare('SELECT pattern, category_id, scope FROM financial_merchant_rules').all() as Array<{ pattern: string; category_id: string; scope: Scope }>
    if (rules.length === 0) return 0
    let created = 0
    for (const tx of this.loadTxs()) {
      if (tx.is_iof || this.overrides.get(tx.pluggy_transaction_id)) continue
      const haystack = fold(`${tx.merchant_original ?? ''} ${tx.description ?? ''}`)
      const match = rules
        .filter(rule => haystack.includes(rule.pattern))
        .sort((a, b) => b.pattern.length - a.pattern.length)[0]
      if (!match) continue
      if (this.upsertSuggestion(tx.pluggy_transaction_id, match.category_id, match.scope, 'merchant_rule')) created += 1
    }
    return created
  }

  private presentTx(row: StoredTx) {
    const category = this.effectiveCategory(row)
    const splits = this.splitsFor(row.pluggy_transaction_id)
    const links = this.db
      .prepare('SELECT * FROM financial_tx_links WHERE source_transaction_id = ? OR target_transaction_id = ?')
      .all(row.pluggy_transaction_id, row.pluggy_transaction_id) as LinkRow[]
    const iofLinks = links.filter(link => link.link_type === 'iof' && link.target_transaction_id === row.pluggy_transaction_id && link.status !== 'rejected')
    const iof = iofLinks.map(link => {
      const source = this.db.prepare('SELECT amount_cents, description FROM financial_transactions WHERE pluggy_transaction_id = ?').get(link.source_transaction_id) as { amount_cents: number; description: string | null }
      return { transactionId: link.source_transaction_id, amount: fromCents(Math.abs(source.amount_cents)), status: link.status, description: source.description }
    })
    const excluded = links.some(link => link.source_transaction_id === row.pluggy_transaction_id && link.status === 'confirmed' && (link.link_type === 'own_transfer' || link.link_type === 'bill_payment'))
    return {
      transactionId: row.pluggy_transaction_id,
      accountId: row.pluggy_account_id,
      accountName: row.account_name,
      description: row.description,
      merchant: row.merchant_original,
      date: row.date,
      amount: fromCents(row.amount_cents),
      installmentNumber: row.installment_number,
      totalInstallments: row.total_installments,
      remainingInstallments: row.remaining_installments,
      purchaseDate: row.purchase_date,
      purchaseAmount: fromCents(row.purchase_amount_cents),
      billId: row.pluggy_bill_id,
      foreignCurrency: row.foreign_currency,
      foreignAmount: fromCents(row.foreign_amount_cents),
      amountBrl: fromCents(row.brl_amount_cents),
      category: category ? this.categoryPayload(category) : null,
      scope: this.scopeFor(row.pluggy_transaction_id, category),
      splits: splits.map(split => ({
        categoryId: split.category_id,
        category: this.categories.getById(split.category_id)?.name ?? null,
        percent: split.percent,
        amount: fromCents(split.amount_cents),
      })),
      iof,
      iofAmount: roundMoney(iof.reduce((sum, item) => sum + Number(item.amount), 0)),
      links: links
        .filter(link => link.source_transaction_id === row.pluggy_transaction_id)
        .map(link => ({ id: link.id, type: link.link_type, status: link.status, transactionId: link.target_transaction_id, billId: link.target_bill_id })),
      excludedFromSpend: excluded,
    }
  }

  private projectRecurring(rows: StoredTx[], startMonth: string, endMonth: string) {
    const excluded = new Set(
      (this.db.prepare(`SELECT source_transaction_id FROM financial_tx_links WHERE status = 'confirmed' AND link_type IN ('own_transfer', 'bill_payment')`).all() as Array<{ source_transaction_id: string }>).map(row => row.source_transaction_id),
    )
    const groups = new Map<string, StoredTx[]>()
    for (const row of rows) {
      if (row.is_iof || row.total_installments != null || row.type === 'CREDIT' || excluded.has(row.pluggy_transaction_id)) continue
      const key = fold(row.merchant_original || row.description)
      if (key.length < 3) continue
      const bucket = groups.get(key) ?? []
      bucket.push(row)
      groups.set(key, bucket)
    }
    const projected: Array<Record<string, unknown>> = []
    for (const bucket of groups.values()) {
      const months = new Set(bucket.map(row => row.date.slice(0, 7)))
      if (months.size < 2) continue
      const latest = bucket.reduce((a, b) => (a.date > b.date ? a : b))
      const month = addMonths(latest.date, 1).slice(0, 7)
      if (month < startMonth || month > endMonth) continue
      const average = Math.round(bucket.reduce((sum, row) => sum + Math.abs(row.amount_cents), 0) / bucket.length)
      const category = this.effectiveCategory(latest)
      projected.push({
        month,
        kind: 'recurring',
        accountId: latest.pluggy_account_id,
        accountName: latest.account_name,
        description: latest.description,
        category: category?.name ?? null,
        categoryId: category?.id ?? null,
        scope: this.scopeFor(latest.pluggy_transaction_id, category),
        installmentNumber: null,
        totalInstallments: null,
        amount: fromCents(average),
        purchaseDate: null,
      })
    }
    return projected
  }

  private suggestDocumentMatch(documentId: string, totalCents: number, date: string, store: string) {
    const candidates = (this.loadTxs() as StoredTx[])
      .filter(tx => !tx.is_iof && Math.abs(tx.amount_cents) === totalCents && daysBetween(tx.date, date) <= 3 && sharesToken(`${tx.merchant_original ?? ''} ${tx.description ?? ''}`, store))
      .sort((a, b) => daysBetween(a.date, date) - daysBetween(b.date, date))
    if (candidates.length === 0) return
    this.db
      .prepare(
        `INSERT INTO financial_document_matches (id, document_id, pluggy_transaction_id, status, created_at)
         VALUES (?, ?, ?, 'suggested', ?)`,
      )
      .run(randomUUID(), documentId, candidates[0].pluggy_transaction_id, new Date().toISOString())
  }

  private presentDocument(documentId: string) {
    const document = this.db.prepare('SELECT * FROM financial_documents WHERE id = ?').get(documentId) as Record<string, unknown>
    const items = this.db.prepare('SELECT * FROM financial_document_items WHERE document_id = ?').all(documentId) as Array<Record<string, unknown>>
    const match = this.db
      .prepare(`SELECT pluggy_transaction_id, status FROM financial_document_matches WHERE document_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(documentId) as { pluggy_transaction_id: string; status: string } | undefined
    const category = document.category_id ? this.categories.getById(String(document.category_id)) : undefined
    return {
      id: document.id,
      kind: document.kind,
      store: document.store,
      purchasedAt: document.purchased_at,
      paymentTerms: document.payment_terms,
      installmentCount: document.installment_count,
      reference: document.reference,
      total: fromCents(Number(document.total_cents)),
      category: category ? this.categoryPayload(category) : null,
      source: document.source,
      countedAsExpense: false,
      items: items.map(item => ({
        product: item.product,
        quantity: item.quantity,
        unitAmount: fromCents(Number(item.unit_cents)),
        total: fromCents(Number(item.total_cents)),
        categoryId: item.category_id,
      })),
      match: match ? { transactionId: match.pluggy_transaction_id, status: match.status } : null,
    }
  }

  private loadTxs() {
    return this.db
      .prepare(
        `SELECT t.*, a.name AS account_name, a.type AS account_type
         FROM financial_transactions t
         JOIN financial_accounts a ON a.pluggy_account_id = t.pluggy_account_id
         WHERE t.deleted_at IS NULL`,
      )
      .all() as Array<StoredTx & { deleted_at: string | null }>
  }

  private splitsFor(transactionId: string) {
    return this.db.prepare('SELECT * FROM financial_transaction_splits WHERE pluggy_transaction_id = ?').all(transactionId) as SplitRow[]
  }

  private linksFrom(transactionId: string, type: string) {
    return this.db
      .prepare(`SELECT * FROM financial_tx_links WHERE target_transaction_id = ? AND link_type = ?`)
      .all(transactionId, type) as LinkRow[]
  }

  private effectiveCategory(tx: { pluggy_transaction_id: string; category_original: string | null }) {
    const override = this.overrides.get(tx.pluggy_transaction_id)
    if (override) return this.categories.getById(override.category_id)
    if (!tx.category_original) return undefined
    const matches = this.categories.findByName(tx.category_original)
    return matches.length === 1 ? matches[0] : undefined
  }

  private scopeFor(transactionId: string, category?: FinancialCategoryRow): Scope {
    const row = this.db.prepare('SELECT scope FROM financial_transaction_scope WHERE pluggy_transaction_id = ?').get(transactionId) as { scope: Scope } | undefined
    if (row) return row.scope
    return category?.scope === 'business' ? 'business' : 'personal'
  }

  private setScope(transactionId: string, scope: Scope) {
    const now = new Date().toISOString()
    this.db
      .prepare(
        `INSERT INTO financial_transaction_scope (pluggy_transaction_id, scope, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(pluggy_transaction_id) DO UPDATE SET scope = excluded.scope, updated_at = excluded.updated_at`,
      )
      .run(transactionId, scope, now)
  }

  private upsertSuggestion(transactionId: string, categoryId: string, scope: Scope, source: string) {
    const pending = this.db
      .prepare(`SELECT id, category_id, scope FROM financial_category_suggestions WHERE pluggy_transaction_id = ? AND status = 'pending'`)
      .get(transactionId) as { id: string; category_id: string; scope: string } | undefined
    if (pending?.category_id === categoryId && pending.scope === scope) return false
    if (pending) this.db.prepare('DELETE FROM financial_category_suggestions WHERE id = ?').run(pending.id)
    this.db
      .prepare(
        `INSERT INTO financial_category_suggestions (id, pluggy_transaction_id, category_id, scope, source, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(randomUUID(), transactionId, categoryId, scope, source, new Date().toISOString())
    return true
  }

  private insertLink(source: string, target: string | null, billId: string | null, type: string, status: string) {
    const now = new Date().toISOString()
    this.db
      .prepare(
        `INSERT INTO financial_tx_links (id, link_type, source_transaction_id, target_transaction_id, target_bill_id, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(randomUUID(), type, source, target, billId, status, now, now)
  }

  private requireCategory(idOrName: string) {
    const byId = this.categories.getById(idOrName)
    if (byId) return byId
    const matches = this.categories.findByName(idOrName)
    if (matches.length === 1) return matches[0]
    if (matches.length === 0) throw new DetailError(404, 'category_not_found', 'Categoria não encontrada.')
    throw new DetailError(409, 'category_ambiguous', 'Mais de uma categoria combina com esse nome.')
  }

  private requireTx(transactionId: string) {
    const row = this.db.prepare('SELECT * FROM financial_transactions WHERE pluggy_transaction_id = ? AND deleted_at IS NULL').get(transactionId) as StoredTx | undefined
    if (!row) throw new DetailError(404, 'transaction_not_found', 'Transação não encontrada.')
    return row
  }

  private countTransactions() {
    const row = this.db.prepare('SELECT COUNT(*) AS total FROM financial_transactions').get() as { total: number }
    return row.total
  }

  private normalizeScope(scope: string): Scope {
    if (scope === 'business' || scope === 'personal') return scope
    throw new DetailError(400, 'invalid_scope', 'scope deve ser personal ou business.')
  }

  private categoryPayload(category: FinancialCategoryRow) {
    const parent = category.parent_id ? this.categories.getById(category.parent_id) : undefined
    return {
      id: category.id,
      name: category.name,
      kind: category.kind,
      parentId: category.parent_id,
      parentName: parent?.name ?? null,
      scope: category.scope ?? 'personal',
    }
  }
}

function clampLimit(limit: number | undefined) {
  if (limit == null || !Number.isFinite(limit)) return 50
  return Math.min(100, Math.max(1, Math.trunc(limit)))
}

function clampMonths(value: number) {
  if (!Number.isFinite(value)) return 12
  return Math.min(36, Math.max(1, Math.trunc(value)))
}

function addMonths(iso: string, months: number) {
  const date = new Date(iso)
  const day = date.getUTCDate()
  date.setUTCDate(1)
  date.setUTCMonth(date.getUTCMonth() + months)
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()
  date.setUTCDate(Math.min(day, last))
  return date.toISOString()
}

function daysBetween(a: string, b: string) {
  const left = Date.parse(a.length === 10 ? `${a}T00:00:00.000Z` : a)
  const right = Date.parse(b.length === 10 ? `${b}T00:00:00.000Z` : b)
  if (!Number.isFinite(left) || !Number.isFinite(right)) return 9999
  return Math.abs(left - right) / 86_400_000
}

function roundMoney(value: number) {
  return Math.round(value * 100) / 100
}

export function isBillPayment(description: string | null) {
  const upper = fold(description)
  return (upper.includes('PAG') && upper.includes('FAT')) || upper.includes('LIQUIDACAO FATURA')
}

export function isRefund(description: string | null) {
  const upper = fold(description)
  if (isIofText(description)) return false
  return upper.includes('ESTORNO') || upper.includes('DEVOLU') || upper.includes('REFUND')
}

function sharesToken(left: string, right: string) {
  const tokens = fold(left).split(/[^A-Z0-9]+/).filter(token => token.length >= 4)
  const other = fold(right)
  return tokens.some(token => other.includes(token))
}

interface PurchaseLine {
  product: string
  quantity: number
  unitCents: number
  totalCents: number
  store: string
  date: string
  terms: string | null
  installments: number | null
  category: string | null
  reference: string
}

function parsePurchaseLines(text: string): PurchaseLine[] {
  const lines: PurchaseLine[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const cells = line.split(';').map(cell => cell.trim())
    if (cells.length < 6) throw new DetailError(400, 'invalid_rows', 'Cada linha usa produto;quantidade;unitario;total;loja;data;condicao;parcelas;categoria;referencia.')
    const [product, quantityText, unitText, totalText, store, date, terms, installmentsText, category, reference] = cells
    if (!product || !store || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new DetailError(400, 'invalid_rows', 'Produto, loja e data YYYY-MM-DD são obrigatórios.')
    }
    const quantity = quantityText ? Number(quantityText.replace(',', '.')) : 1
    const total = Number(totalText.replace(',', '.'))
    const unit = unitText ? Number(unitText.replace(',', '.')) : total
    if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(total) || total <= 0) {
      throw new DetailError(400, 'invalid_rows', 'Quantidade e valor total precisam ser números positivos.')
    }
    const installments = installmentsText ? Number(installmentsText) : null
    lines.push({
      product,
      quantity,
      unitCents: Math.round(unit * 100),
      totalCents: Math.round(total * 100),
      store,
      date,
      terms: terms || null,
      installments: installments != null && Number.isFinite(installments) ? installments : null,
      category: category || null,
      reference: reference || '',
    })
  }
  return lines
}
