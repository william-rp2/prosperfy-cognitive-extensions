import type { FastifyInstance } from 'fastify'

import type { CategoriesRepository } from '../finance/categoriesRepository.js'
import { DetailError, DetailService } from '../finance/detailService.js'
import type { FinanceDb } from '../finance/db.js'

export function registerDetailRoutes(app: FastifyInstance, db: FinanceDb, categories: CategoriesRepository) {
  const detail = new DetailService(db, categories)

  app.get('/api/finance/detail/categories', async () => detail.listCategories())

  app.get('/api/finance/detail/installments', async request => {
    const query = request.query as Record<string, string | undefined>
    return detail.listInstallments({
      accountId: query.accountId,
      month: query.month,
      limit: query.limit ? Number(query.limit) : undefined,
      onlyInstallments: query.onlyInstallments === '1',
    })
  })

  app.get('/api/finance/detail/commitments', async request => {
    const query = request.query as Record<string, string | undefined>
    return detail.futureCommitments(query.months ? Number(query.months) : 12)
  })

  app.get('/api/finance/detail/suggestions', async request => {
    const query = request.query as Record<string, string | undefined>
    return detail.listSuggestions(query.limit ? Number(query.limit) : 50)
  })

  app.post('/api/finance/detail/approve', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>
    return run(reply, () =>
      detail.approveCategory(text(body.transactionId), text(body.categoryId), text(body.scope || 'personal') as 'personal' | 'business'),
    )
  })

  app.post('/api/finance/detail/merchant-rule', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>
    return run(reply, () =>
      detail.setMerchantRule(text(body.merchant), text(body.categoryId), text(body.scope || 'personal') as 'personal' | 'business'),
    )
  })

  app.post('/api/finance/detail/split', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>
    const parts = Array.isArray(body.parts) ? body.parts : []
    return run(reply, () =>
      detail.setSplit(
        text(body.transactionId),
        parts.map(part => {
          const row = part as Record<string, unknown>
          return { categoryId: text(row.categoryId), percent: Number(row.percent) }
        }),
      ),
    )
  })

  app.post('/api/finance/detail/purchases', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>
    return run(reply, () => detail.importPurchases(text(body.text)))
  })

  app.get('/api/finance/detail/documents', async request => {
    const query = request.query as Record<string, string | undefined>
    return detail.listDocuments(query.status)
  })

  app.post('/api/finance/detail/link-document', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>
    return run(reply, () => detail.linkDocument(text(body.documentId), text(body.transactionId)))
  })

  app.post('/api/finance/detail/confirm-link', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>
    return run(reply, () => detail.confirmLink(text(body.linkId)))
  })
}

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}

async function run(reply: { code: (status: number) => { send: (body: unknown) => unknown } }, action: () => unknown) {
  try {
    return action()
  } catch (error) {
    if (error instanceof DetailError) return reply.code(error.status).send({ error: error.code, message: error.message })
    throw error
  }
}
