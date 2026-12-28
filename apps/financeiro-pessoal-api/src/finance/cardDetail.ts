import { toCents } from './types.js'

export interface CardDetail {
  installmentNumber: number | null
  totalInstallments: number | null
  remainingInstallments: number | null
  purchaseDate: string | null
  purchaseAmountCents: number | null
  billId: string | null
  foreignCurrency: string | null
  foreignAmountCents: number | null
  brlAmountCents: number | null
  isIof: boolean
}

export interface CardDetailInput {
  amountCents: number
  currencyCode?: string | null
  accountCurrencyCode?: string | null
  amountInAccountCurrencyCents?: number | null
  description?: string | null
  rawData: unknown
}

export function fold(value: string | null | undefined): string {
  return (value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim()
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function positiveInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return parsed > 0 ? parsed : null
  }
  return null
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function moneyCents(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return toCents(value)
}

function currency(value: unknown): string | null {
  const raw = text(value)
  return raw ? raw.toUpperCase() : null
}

export function isIofText(description: string | null | undefined): boolean {
  const upper = fold(description)
  return /\bIOF\b/.test(upper) || upper.includes('IMPOSTO SOBRE OPERACOES FINANCEIRAS')
}

/** Reads only fields the origin actually sent. Remaining installments are total minus current. */
export function extractCardDetail(input: CardDetailInput): CardDetail {
  const raw = asRecord(input.rawData)
  const meta = asRecord(raw?.creditCardMetadata) ?? {}
  const installmentNumber = positiveInt(meta.installmentNumber)
  const totalInstallments = positiveInt(meta.totalInstallments)
  const remaining =
    installmentNumber != null && totalInstallments != null && totalInstallments >= installmentNumber
      ? totalInstallments - installmentNumber
      : null

  const purchaseAmountCents =
    moneyCents(meta.purchaseAmount) ?? moneyCents(meta.originalAmount) ?? moneyCents(meta.totalAmount)

  const txCurrency = currency(input.currencyCode) ?? currency(raw?.currencyCode)
  const accountCurrency = currency(input.accountCurrencyCode) ?? 'BRL'
  const explicitForeign = currency(meta.foreignCurrency) ?? currency(meta.originalCurrency)
  const explicitForeignCents =
    moneyCents(meta.foreignAmount) ?? moneyCents(meta.amountInOriginalCurrency)

  let foreignCurrency: string | null = null
  let foreignAmountCents: number | null = null
  if (explicitForeign && explicitForeign !== accountCurrency) {
    foreignCurrency = explicitForeign
    foreignAmountCents = explicitForeignCents
  } else if (txCurrency && txCurrency !== accountCurrency) {
    foreignCurrency = txCurrency
    foreignAmountCents = Math.abs(input.amountCents)
  }

  let brlAmountCents: number | null = null
  if (accountCurrency === 'BRL' && input.amountInAccountCurrencyCents != null && foreignCurrency) {
    brlAmountCents = Math.abs(input.amountInAccountCurrencyCents)
  } else if ((txCurrency ?? accountCurrency) === 'BRL' && !foreignCurrency) {
    brlAmountCents = Math.abs(input.amountCents)
  }

  const fee = fold(text(meta.feeType) ?? text(meta.feeTypeAdditionalInfo))
  const isIof = isIofText(input.description) || fee.includes('IOF')

  return {
    installmentNumber,
    totalInstallments,
    remainingInstallments: remaining,
    purchaseDate: text(meta.purchaseDate),
    purchaseAmountCents,
    billId: text(meta.billId),
    foreignCurrency,
    foreignAmountCents,
    brlAmountCents,
    isIof,
  }
}
