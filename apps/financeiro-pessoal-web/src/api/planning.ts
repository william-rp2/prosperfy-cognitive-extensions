import { apiRequest } from '../lib/api'

const BASE = '/api/finance/v3'

/** Money comes from the API as text with two decimals ("1234.56"). */
export type Money = string | null

export interface AreaRef {
  id: string
  name: string | null
  path: string | null
  kind: string | null
}

export interface CategoryRef {
  id: string
  name: string | null
  path: string | null
}

export interface Area {
  id: string
  name: string
  path: string
  kind: 'personal' | 'company' | 'project' | 'cost_center'
  parentId: string | null
  status: string
  color: string | null
}

export interface MonthOverview {
  month: string
  bank: {
    accounts: Array<{ type: string | null; currency: string; balance: Money; accounts: number }>
    creditCardsOpen: Array<{ currency: string; balance: Money; cards: number }>
    lastSync: string | null
    note: string
  }
  totals: {
    incomeReceived: Money
    incomeExpected: Money
    incomeReceivedAgainstPlan: Money
    incomeNotMoneyYet: Money
    expensesPlanned: Money
    expensesRealized: Money
    expensesPaidAgainstBudget: Money
    netResultRealized: Money
    resultConfirmed: Money
    resultProjected: Money
    surplusDependsOnUnconfirmedIncome: boolean
    reservedForFutureMonths: Money
    managerialAvailable: Money
    managerialAvailableIncludingExpected: Money
    uncoveredByExpected: Money
    uncoveredByReceived: Money
  }
  byCategory: Array<{ category: CategoryRef | null; planned: Money; realized: Money; difference: Money }>
  upcoming: Array<{ id: string; name: string; dueDate: string; remaining: Money; status: string }>
  unfunded: Array<{ id: string; name: string; unfunded: Money; priority: string; dueDate: string | null }>
  alerts: Array<{ level: 'info' | 'warning' | 'critical'; code: string; message: string }>
  goals: Array<{ id: string; name: string; progressPercent: number | null; target: string | null; current: string | null; deadline: string | null }>
}

export interface CoverageLine {
  budgetItemId: string
  name: string
  dueDate: string | null
  priority: string
  status: string
  planned: Money
  realized: Money
  coveredByExpected: Money
  coveredByReceived: Money
  uncoveredByExpected: Money
  uncoveredByReceived: Money
  sources: Array<{ allocationId: string; expectedIncomeId: string; income: string; incomeMonth: string; amount: Money; confirmed: Money; mode: string; percent: string | null }>
}

export interface Coverage {
  month: string
  expenses: CoverageLine[]
  totals: Record<string, Money>
  funds: Record<string, Money>
}

export interface FundsByIncome {
  incomes: Array<{
    id: string
    name: string
    month: string
    status: string
    expected: Money
    received: Money
    committed: Money
    available: Money
    availableConfirmed: Money
    countsAsMoney: boolean
  }>
  totals: Record<string, Money>
}

export interface BusinessOverview {
  area: AreaRef
  month: string
  revenueReceived: Money
  revenueExpected: Money
  operationalCosts: Money
  plannedCosts: Money
  netProfit: Money
  breakEvenRevenue: Money
  revenueGapToBreakEven: Money
  activeClients: number
  averageTicket: Money
  newClientsToBreakEven: number
  futureInstallments: Array<{ month: string; total: Money }>
  contractedInvestment: Money
  history: Array<{ month: string; revenue: Money; costs: Money; netProfit: Money }>
  alerts: MonthOverview['alerts']
}

export interface ReviewItem {
  id: string
  kind: string
  status: string
  confidence: number | null
  details: Record<string, unknown>
  transaction: { transactionId: string; source: string; date: string; description: string | null; merchant: string | null; account: string | null; amount: Money } | null
  createdAt: string
}

function headers(extra: Record<string, string> = {}) {
  return { 'x-finance-origin': 'ui', ...extra }
}

function query(params: Record<string, string | undefined>) {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) if (value) search.set(key, value)
  const text = search.toString()
  return text ? `?${text}` : ''
}

export const planningApi = {
  areas: () => apiRequest<{ areas: Area[] }>(`${BASE}/areas`, { headers: headers() }),
  month: (month: string, areaId?: string) => apiRequest<MonthOverview>(`${BASE}/overview/month${query({ month, areaId })}`, { headers: headers() }),
  coverage: (month: string, areaId?: string) => apiRequest<Coverage>(`${BASE}/funding/coverage${query({ month, areaId })}`, { headers: headers() }),
  funds: (month: string, areaId?: string) => apiRequest<FundsByIncome>(`${BASE}/funding/available${query({ month, areaId })}`, { headers: headers() }),
  business: (areaId: string, month: string) => apiRequest<BusinessOverview>(`${BASE}/overview/business${query({ areaId, month, months: '6' })}`, { headers: headers() }),
  review: (month: string) => apiRequest<{ items: ReviewItem[]; counts: Record<string, number> }>(`${BASE}/review${query({ month, limit: '200' })}`, { headers: headers() }),
  resolveReview: (id: string, body: Record<string, unknown>) =>
    apiRequest(`${BASE}/review/${encodeURIComponent(id)}/resolve`, { method: 'POST', body: JSON.stringify(body), headers: headers({ 'idempotency-key': `ui-review-${id}-${String(body.action)}` }) }),
}

export function cents(value: Money | undefined): number {
  if (!value) return 0
  const negative = value.startsWith('-')
  const [whole, fraction = '0'] = value.replace('-', '').split('.')
  const total = Number(whole) * 100 + Number(fraction.padEnd(2, '0').slice(0, 2))
  return negative ? -total : total
}

export function brl(value: Money | number | undefined): string {
  const amount = typeof value === 'number' ? value / 100 : cents(value) / 100
  return amount.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
}

export function currentMonth(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

export function shiftMonth(month: string, delta: number): string {
  const [year, mon] = month.split('-').map(Number)
  const index = year * 12 + (mon - 1) + delta
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`
}

export const REVIEW_LABELS: Record<string, string> = {
  uncategorized: 'Sem categoria',
  suggestion: 'Sugestão de categoria',
  mixed_merchant: 'Marketplace: classificar à mão',
  duplicate_charge: 'Possível cobrança duplicada',
  fee_or_interest: 'Juros, multa ou tarifa',
  price_change: 'Preço mudou',
  cancelled_service_charge: 'Serviço cancelado cobrando',
  unreconciled_income: 'Entrada sem conciliação',
  unplanned_expense: 'Despesa não prevista',
  amount_divergence: 'Valor diferente do previsto',
}
