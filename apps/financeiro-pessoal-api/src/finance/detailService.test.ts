import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { extractCardDetail } from './cardDetail.js'
import { CategoriesRepository } from './categoriesRepository.js'
import { DetailError, DetailService } from './detailService.js'
import { openFinanceDb, type FinanceDb } from './db.js'

let db: FinanceDb
let detail: DetailService
const now = '2026-11-15T12:00:00.000Z'

beforeEach(() => {
  db = openFinanceDb(':memory:')
  detail = new DetailService(db, new CategoriesRepository(db))
  db.prepare(`INSERT INTO financial_items (id, pluggy_item_id, status, created_at, updated_at) VALUES ('i', 'item-1', 'UPDATED', ?, ?)`).run(now, now)
  insertAccount('acc-card', 'CREDIT', 'C6 card')
  insertAccount('acc-bank', 'BANK', 'C6 conta')
  insertAccount('acc-bank-2', 'BANK', 'Nubank conta')
})

afterEach(() => {
  db.close()
})

function insertAccount(id: string, type: string, name: string) {
  db.prepare(
    `INSERT INTO financial_accounts (id, pluggy_account_id, pluggy_item_id, type, name, currency_code, created_at, updated_at)
     VALUES (?, ?, 'item-1', ?, ?, 'BRL', ?, ?)`,
  ).run(id, id, type, name, now, now)
}

function insertTx(input: {
  id: string
  accountId: string
  amount: number
  date: string
  type?: string
  description?: string
  merchant?: string
  currency?: string
  accountAmount?: number | null
  raw?: unknown
}) {
  db.prepare(
    `INSERT INTO financial_transactions (
       id, pluggy_transaction_id, pluggy_account_id, description, amount_cents, currency_code,
       amount_in_account_currency_cents, account_currency_code, date, type, merchant_original,
       created_at, updated_at, raw_data
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 'BRL', ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.id,
    input.accountId,
    input.description ?? input.merchant ?? input.id,
    input.amount,
    input.currency ?? 'BRL',
    input.accountAmount ?? null,
    input.date,
    input.type ?? 'DEBIT',
    input.merchant ?? null,
    now,
    now,
    input.raw ? JSON.stringify(input.raw) : null,
  )
}

describe('card metadata', () => {
  it('keeps installment, bill and FX that Pluggy sent and does not invent the original purchase amount', () => {
    insertTx({
      id: 'purchase',
      accountId: 'acc-card',
      amount: 1000,
      currency: 'USD',
      accountAmount: 5500,
      date: '2026-11-15T12:00:00.000Z',
      merchant: 'LOJA X',
      description: 'LOJA X',
      raw: { creditCardMetadata: { installmentNumber: 2, totalInstallments: 10, purchaseDate: '2026-10-15', billId: 'bill-1' } },
    })
    insertTx({
      id: 'iof',
      accountId: 'acc-card',
      amount: 38,
      date: '2026-11-15T12:00:00.000Z',
      description: 'IOF LOJA X',
    })
    const listed = detail.listInstallments({ onlyInstallments: true })
    const purchase = listed.installments.find(row => row.transactionId === 'purchase')
    expect(purchase?.installmentNumber).toBe(2)
    expect(purchase?.totalInstallments).toBe(10)
    expect(purchase?.remainingInstallments).toBe(8)
    expect(purchase?.purchaseDate).toBe('2026-10-15')
    expect(purchase?.purchaseAmount).toBeNull()
    expect(purchase?.billId).toBe('bill-1')
    expect(purchase?.foreignCurrency).toBe('USD')
    expect(purchase?.foreignAmount).toBe(10)
    expect(purchase?.amountBrl).toBe(55)
    expect(purchase?.iofAmount).toBe(0.38)
    expect(purchase?.iof[0].status).toBe('confirmed')
  })

  it('reads an explicit original amount when the payload has one', () => {
    const detailFields = extractCardDetail({
      amountCents: 1000,
      currencyCode: 'BRL',
      accountCurrencyCode: 'BRL',
      description: 'LOJA',
      rawData: { creditCardMetadata: { installmentNumber: 1, totalInstallments: 3, purchaseAmount: 30 } },
    })
    expect(detailFields.purchaseAmountCents).toBe(3000)
    expect(detailFields.remainingInstallments).toBe(2)
  })
})

describe('classification', () => {
  it('keeps ProsperScreen as a business subcategory and only approves a suggestion when asked', () => {
    const categories = detail.listCategories()
    const child = categories.find(category => category.id === 'cat_prosperscreen_equip')
    expect(child?.parentName).toBe('ProsperScreen')
    expect(child?.scope).toBe('business')

    insertTx({ id: 'screen', accountId: 'acc-card', amount: 150000, date: '2026-11-01T12:00:00.000Z', merchant: 'FORNECEDOR TELA', description: 'FORNECEDOR TELA' })
    const rule = detail.setMerchantRule('fornecedor tela', 'cat_prosperscreen_equip', 'business')
    expect(rule.suggestions).toBe(1)
    const override = db.prepare('SELECT category_id FROM financial_category_overrides WHERE pluggy_transaction_id = ?').get('screen')
    expect(override).toBeUndefined()

    const approved = detail.approveCategory('screen', 'cat_prosperscreen_equip', 'business')
    expect(approved.scope).toBe('business')
    expect(approved.category.parentId).toBe('cat_prosperscreen')
    const stored = db.prepare('SELECT category_id FROM financial_category_overrides WHERE pluggy_transaction_id = ?').get('screen') as { category_id: string }
    expect(stored.category_id).toBe('cat_prosperscreen_equip')
  })

  it('splits a transaction only when the percents add up to 100', () => {
    insertTx({ id: 'mixed', accountId: 'acc-card', amount: 10000, date: '2026-11-02T12:00:00.000Z', description: 'MISTO' })
    const split = detail.setSplit('mixed', [
      { categoryId: 'cat_alimentacao', percent: 60 },
      { categoryId: 'cat_prosperscreen_equip', percent: 40 },
    ])
    expect(split.parts.map(part => part.amount)).toEqual([60, 40])
    expect(() => detail.setSplit('mixed', [
      { categoryId: 'cat_alimentacao', percent: 50 },
      { categoryId: 'cat_transporte', percent: 40 },
    ])).toThrow(DetailError)
  })
})

describe('reconciliation', () => {
  it('links an own-account transfer, a bill payment and a refund without creating money movement', () => {
    insertTx({ id: 'out', accountId: 'acc-bank', amount: 5000, date: '2026-11-10T12:00:00.000Z', type: 'DEBIT', description: 'TED ENVIADA' })
    insertTx({ id: 'inn', accountId: 'acc-bank-2', amount: 5000, date: '2026-11-10T15:00:00.000Z', type: 'CREDIT', description: 'TED RECEBIDA' })
    db.prepare(
      `INSERT INTO financial_credit_card_bills (id, pluggy_bill_id, pluggy_account_id, due_date, total_amount_cents, created_at, updated_at)
       VALUES ('b', 'bill-nov', 'acc-card', '2026-11-12T00:00:00.000Z', 8000, ?, ?)`,
    ).run(now, now)
    insertTx({ id: 'pay', accountId: 'acc-bank', amount: 8000, date: '2026-11-12T12:00:00.000Z', type: 'DEBIT', description: 'PAGAMENTO FATURA' })
    insertTx({ id: 'buy', accountId: 'acc-card', amount: 2000, date: '2026-11-01T12:00:00.000Z', merchant: 'LOJA X', description: 'LOJA X' })
    insertTx({ id: 'back', accountId: 'acc-card', amount: 2000, date: '2026-11-05T12:00:00.000Z', type: 'CREDIT', description: 'ESTORNO LOJA X' })

    detail.refresh()
    const links = db.prepare('SELECT link_type, source_transaction_id, target_transaction_id, target_bill_id, status FROM financial_tx_links ORDER BY link_type').all() as Array<Record<string, string>>
    expect(links).toEqual(expect.arrayContaining([
      expect.objectContaining({ link_type: 'own_transfer', source_transaction_id: 'out', target_transaction_id: 'inn', status: 'confirmed' }),
      expect.objectContaining({ link_type: 'bill_payment', source_transaction_id: 'pay', target_bill_id: 'bill-nov', status: 'confirmed' }),
      expect.objectContaining({ link_type: 'refund', source_transaction_id: 'back', target_transaction_id: 'buy', status: 'confirmed' }),
    ]))
  })

  it('imports a spreadsheet as documents and does not post a second expense', () => {
    insertTx({ id: 'buy', accountId: 'acc-card', amount: 150000, date: '2026-11-01T12:00:00.000Z', merchant: 'LOJA X', description: 'LOJA X MONITOR' })
    const before = (db.prepare('SELECT COUNT(*) AS total FROM financial_transactions').get() as { total: number }).total
    const text = 'Monitor;1;1500;1500;Loja X;2026-11-01;cartao 10x;10;cat_prosperscreen_equip;NF-1'
    const imported = detail.importPurchases(text)
    expect(imported.created).toBe(1)
    expect(imported.countedAsExpense).toBe(false)
    expect(imported.transactionsAfter).toBe(before)
    expect(imported.documents[0].match?.status).toBe('suggested')
    const again = detail.importPurchases(text)
    expect(again.duplicates).toBe(1)
    expect(again.transactionsAfter).toBe(before)
    const linked = detail.linkDocument(String(imported.documents[0].id), 'buy')
    expect(linked.countedAsExpense).toBe(false)
    expect(linked.transactionsAfter).toBe(before)
    expect(linked.document.match?.status).toBe('confirmed')
  })
})

describe('future commitments', () => {
  it('projects only the installments Pluggy did not send yet', () => {
    insertTx({
      id: 'equip',
      accountId: 'acc-card',
      amount: 150000,
      date: '2026-11-15T12:00:00.000Z',
      merchant: 'FORNECEDOR TELA',
      description: 'FORNECEDOR TELA',
      raw: { creditCardMetadata: { installmentNumber: 2, totalInstallments: 10, purchaseDate: '2026-10-15' } },
    })
    detail.approveCategory('equip', 'cat_prosperscreen_equip', 'business')
    const future = detail.futureCommitments(12, new Date('2026-11-20T00:00:00.000Z'))
    const lines = future.commitments.filter(line => line.kind === 'installment')
    expect(lines).toHaveLength(8)
    expect(lines[0]).toMatchObject({ month: '2026-12', installmentNumber: 3, totalInstallments: 10, amount: 1500, scope: 'business', category: 'Equipamentos ProsperScreen' })
    expect(lines.at(-1)).toMatchObject({ month: '2027-07', installmentNumber: 10 })
    expect(lines.some(line => line.installmentNumber === 2)).toBe(false)
  })
})
