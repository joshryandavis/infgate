import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Accounts } from './accounts.ts'
import { Blobs } from './blobs.ts'
import { Catalog, type CatalogEntry } from './catalog.ts'
import { loadConfig, paths as resolvePaths, type Config, type Paths } from './config.ts'
import { openDb } from './db.ts'
import { handleChat, sendError, type GatewayDeps } from './gateway.ts'
import { providerTypes } from './providers/index.ts'
import type { Provider, ProviderConfig } from './providers/types.ts'
import { Recorder, decodeCall } from './record.ts'
import { Routes, routeStatus, validRouteId, type Route } from './routes.ts'
import { storageReport } from './storage.ts'
import type { DatabaseSync } from 'node:sqlite'

export const VERSION = '0.1.0'
const UI_DIR = fileURLToPath(new URL('../ui/', import.meta.url))
const UI_FILES: Record<string, string> = {
  '/': 'index.html',
  '/app.js': 'app.js',
  '/style.css': 'style.css',
}
const MIME: Record<string, string> = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css' }
const MAX_BODY_BYTES = 64 * 1024 * 1024

export interface StartOptions {
  paths?: Paths
  config?: Config
  /** Provider factories by type; tests inject mocks. */
  types?: typeof providerTypes
}

export interface RunningServer {
  url: string
  close(): Promise<void>
}

export async function startServer(options: StartOptions = {}): Promise<RunningServer> {
  const p = options.paths ?? resolvePaths()
  const config = options.config ?? loadConfig(p)
  const types = options.types ?? providerTypes
  const db = openDb(p.db)

  const configured = new Map<string, { provider: Provider; config: ProviderConfig }>()
  for (const [id, providerConfig] of Object.entries(config.providers)) {
    const factory = types[providerConfig.type]
    if (!factory) throw new Error(`config: providers.${id} has unknown type "${providerConfig.type}"`)
    configured.set(id, { provider: factory(id, providerConfig), config: providerConfig })
  }
  const providers = new Map([...configured].map(([id, entry]) => [id, entry.provider]))
  const catalog = new Catalog(db, configured)
  const routes = new Routes(db)
  const accounts = new Accounts(providers)
  const blobs = new Blobs(p.blobs, db)
  const deps: GatewayDeps = { providers, catalog, routes, recorder: new Recorder(db, p.calls, blobs) }
  const started = Date.now()
  const allowedHosts = new Set([`127.0.0.1:${config.port}`, `localhost:${config.port}`, `[::1]:${config.port}`])

  const server = createServer((req, res) => {
    res.setHeader('x-frame-options', 'DENY')
    res.setHeader('content-security-policy', "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'")
    route(req, res).catch(error => {
      // Detail goes to the log: it can name paths outside the data directory.
      console.error(error)
      sendError(res, 500, 'internal error', 'server_error')
    })
  })

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // No auth by design: only same-machine clients, and no browser cross-site or DNS-rebinding access.
    if (!allowedHosts.has(req.headers.host ?? '')) return sendError(res, 403, 'forbidden host')
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname

    if (req.method === 'POST') {
      if (!(req.headers['content-type'] ?? '').startsWith('application/json')) {
        return sendError(res, 415, 'content-type must be application/json')
      }
      const body = await readJson(req)
      if (body === undefined) return sendError(res, 400, 'invalid JSON body')
      if (path === '/v1/chat/completions') return handleChat(deps, req, res, body as never)
      if (path === '/api/catalog/refresh') {
        const provider = url.searchParams.get('provider')
        if (provider && !providers.has(provider)) return sendError(res, 404, `unknown provider "${provider}"`)
        const results = provider ? [await catalog.refresh(provider)] : await catalog.refreshAll()
        return json(res, { ok: results.every(r => !r.error), results })
      }
      if (path === '/api/catalog/disabled') {
        const { provider, model, disabled } = (body ?? {}) as { provider?: unknown; model?: unknown; disabled?: unknown }
        if (typeof provider !== 'string' || typeof model !== 'string' || typeof disabled !== 'boolean') {
          return sendError(res, 400, '`provider`, `model` and boolean `disabled` are required')
        }
        if (!catalog.get(provider, model)) return sendError(res, 404, `unknown model "${provider}/${model}"`)
        catalog.setDisabled(provider, model, disabled)
        return json(res, { ok: true, provider, model, disabled })
      }
      if (path === '/api/providers/disabled') {
        const { provider, disabled } = (body ?? {}) as { provider?: unknown; disabled?: unknown }
        if (typeof provider !== 'string' || typeof disabled !== 'boolean') {
          return sendError(res, 400, '`provider` and boolean `disabled` are required')
        }
        if (!providers.has(provider)) return sendError(res, 404, `unknown provider "${provider}"`)
        catalog.setProviderDisabled(provider, disabled)
        return json(res, { ok: true, provider, disabled })
      }
      if (path === '/api/routes') {
        const { id, provider, model } = (body ?? {}) as { id?: unknown; provider?: unknown; model?: unknown }
        if (typeof id !== 'string' || !validRouteId(id)) {
          return sendError(res, 400, '`id` must be 1-100 letters, digits, dots, dashes or underscores, starting with a letter or digit')
        }
        if (typeof provider !== 'string' || !providers.has(provider)) return sendError(res, 400, `unknown provider "${String(provider)}"`)
        if (id === provider) return sendError(res, 400, `route id "${id}" is also a provider id`)
        if (typeof model !== 'string' || model.length === 0 || model.trim() !== model) {
          return sendError(res, 400, '`model` must be a provider model id without surrounding whitespace')
        }
        const route = routes.set(id, provider, model)
        catalog.touch()
        return json(res, { ok: true, route })
      }
      if (path === '/api/accounts/refresh') {
        await Promise.all([...providers.keys()].map(id => accounts.refresh(id)))
        return json(res, { ok: true })
      }
      return sendError(res, 404, 'not found')
    }
    if (req.method === 'DELETE') {
      if (!path.startsWith('/api/routes/')) return sendError(res, 404, 'not found')
      const id = decodeURIComponent(path.slice('/api/routes/'.length))
      if (!routes.delete(id)) return sendError(res, 404, `unknown route "${id}"`)
      catalog.touch()
      return json(res, { ok: true })
    }
    if (req.method !== 'GET') return sendError(res, 405, 'method not allowed')

    if (path === '/health') return json(res, { ok: true, version: VERSION, uptimeMs: Date.now() - started, providers: [...providers.keys()] })
    if (path === '/v1/models') {
      const etag = `"${catalog.version}-${started}"`
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { etag })
        return void res.end()
      }
      res.setHeader('etag', etag)
      const direct = catalog.list().filter(m => m.supported && !m.disabled && !m.providerDisabled).map(publicModel)
      const routed = routes.list().flatMap(route => {
        const status = routeStatus(route, providers, catalog)
        return status.served ? [publicRoute(route, status.target)] : []
      })
      return json(res, { object: 'list', data: [...direct, ...routed] })
    }
    if (path.startsWith('/v1/models/')) {
      const id = decodeURIComponent(path.slice('/v1/models/'.length))
      const routed = routes.get(id)
      if (routed) {
        const status = routeStatus(routed, providers, catalog)
        return status.served
          ? json(res, publicRoute(routed, status.target))
          : sendError(res, 404, `model "${id}" is not served: ${status.reason}`, 'invalid_request_error', 'model_not_found')
      }
      const at = id.indexOf('/')
      const entry = at > 0 ? catalog.get(id.slice(0, at), id.slice(at + 1)) : undefined
      const served = entry?.supported && !catalog.isDisabled(entry.provider, entry.id) && !catalog.isProviderDisabled(entry.provider)
      return served ? json(res, publicModel(entry)) : sendError(res, 404, `model "${id}" not found`, 'invalid_request_error', 'model_not_found')
    }
    if (path === '/api/stats') return json(res, stats(db, Number(url.searchParams.get('since') ?? Date.now() - 86_400_000)))
    if (path === '/api/overview') {
      const since = Number(url.searchParams.get('since') ?? Date.now() - 86_400_000)
      const until = Number(url.searchParams.get('until') ?? Date.now())
      const bucket = clampInt(url.searchParams.get('bucket'), 3_600_000, 60_000, 86_400_000)
      return json(res, overview(db, since, until, bucket))
    }
    if (path === '/api/calls') return json(res, { calls: listCalls(db, url.searchParams) })
    if (path === '/api/storage') return json(res, storageReport(p, db))
    if (path.startsWith('/api/calls/')) {
      const record = await readCall(db, p.calls, blobs, decodeURIComponent(path.slice('/api/calls/'.length)))
      return record ? json(res, record) : sendError(res, 404, 'call not found')
    }
    if (path === '/api/providers') return json(res, { providers: await providerStatus(db, configured, catalog, accounts) })
    if (path === '/api/routes') return json(res, { routes: routes.list().map(route => routeView(route, providers, catalog)) })
    if (path === '/api/catalog') return json(res, { models: catalog.list(url.searchParams.get('provider') ?? undefined) })
    if (path === '/api/catalog/events') {
      const limit = clampInt(url.searchParams.get('limit'), 100, 1, 1000)
      return json(res, { events: db.prepare('SELECT ts, provider, model_id, kind FROM catalog_events ORDER BY ts DESC LIMIT ?').all(limit) })
    }
    const file = UI_FILES[path]
    if (file) {
      res.writeHead(200, { 'content-type': MIME[file.split('.').pop() ?? ''] ?? 'application/octet-stream' })
      return void res.end(await readFile(join(UI_DIR, file)))
    }
    sendError(res, 404, 'not found')
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.host, resolve)
  })
  catalog.start(config.catalog.refreshIntervalMs)
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : config.port
  if (port !== config.port) allowedHosts.add(`127.0.0.1:${port}`).add(`localhost:${port}`)

  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>(resolve => {
        catalog.stop()
        server.closeAllConnections()
        server.close(() => {
          db.close()
          resolve()
        })
      }),
  }
}

function json(res: ServerResponse, value: unknown): void {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) return undefined
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return undefined
  }
}

function publicModel(m: CatalogEntry): Record<string, unknown> {
  return {
    id: `${m.provider}/${m.id}`,
    object: 'model',
    created: Math.floor(m.firstSeen / 1000),
    owned_by: m.provider,
    name: m.name,
    ...(m.contextWindow ? { context_length: m.contextWindow } : {}),
    ...(m.maxOutput ? { max_output_tokens: m.maxOutput } : {}),
    input_modalities: m.input,
    ...(m.reasoning ? { reasoning_efforts: m.reasoning.efforts } : {}),
    ...(m.pricing ? { pricing: m.pricing } : {}),
  }
}

/** A route borrows its target's metadata but keeps the custom id, and names both so pickers stay legible. */
function publicRoute(route: Route, target: CatalogEntry | undefined): Record<string, unknown> {
  const targetName = target?.name ?? `${route.provider}/${route.model}`
  if (target) return { ...publicModel(target), id: route.id, name: `${route.id} · ${targetName}` }
  return {
    id: route.id,
    object: 'model',
    created: Math.floor(route.createdAt / 1000),
    owned_by: route.provider,
    name: `${route.id} · ${targetName}`,
    input_modalities: ['text'],
  }
}

function routeView(route: Route, providers: Map<string, Provider>, catalog: Catalog): Record<string, unknown> {
  const status = routeStatus(route, providers, catalog)
  return {
    id: route.id,
    provider: route.provider,
    model: route.model,
    served: status.served,
    ...(status.reason ? { reason: status.reason } : {}),
  }
}

function clampInt(value: string | null, fallback: number, min: number, max: number): number {
  const n = value === null ? fallback : Number.parseInt(value, 10)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}

const CALL_COLUMNS = `id, ts, provider, model, session_id, stream, status, error, input_tokens, output_tokens, cache_read_tokens,
  reasoning_tokens, usage_estimated, cost_usd, credits, ttft_ms, total_ms`

function listCalls(db: DatabaseSync, params: URLSearchParams): unknown[] {
  const where: string[] = []
  const args: Array<string | number> = []
  for (const [param, column] of [['provider', 'provider'], ['model', 'model'], ['session', 'session_id']] as const) {
    const value = params.get(param)
    if (value) {
      where.push(`${column} = ?`)
      args.push(value)
    }
  }
  const before = params.get('before')
  if (before) {
    where.push('ts < ?')
    args.push(Number(before))
  }
  const limit = clampInt(params.get('limit'), 100, 1, 1000)
  const sql = `SELECT ${CALL_COLUMNS} FROM calls ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ts DESC LIMIT ?`
  return db.prepare(sql).all(...args, limit)
}

async function readCall(db: DatabaseSync, dir: string, blobs: Blobs, id: string): Promise<unknown> {
  const row = db.prepare('SELECT file, byte_offset, byte_length FROM calls WHERE id = ?').get(id) as
    | { file: string; byte_offset: number; byte_length: number }
    | undefined
  if (!row) return undefined
  const { open } = await import('node:fs/promises')
  const handle = await open(join(dir, row.file))
  try {
    const buffer = Buffer.alloc(row.byte_length)
    await handle.read(buffer, 0, row.byte_length, row.byte_offset)
    return decodeCall(JSON.parse(buffer.toString('utf8')), blobs)
  } finally {
    await handle.close()
  }
}

function percentile(sorted: number[], q: number): number | null {
  if (!sorted.length) return null
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? null
}

type CallRow = Record<string, number | string | null>

/** Group rows by provider and model in one pass. */
function groupByModel(rows: CallRow[]): Map<string, CallRow[]> {
  const groups = new Map<string, CallRow[]>()
  for (const row of rows) {
    const key = `${row.provider}\u0000${row.model}`
    const list = groups.get(key)
    if (list) list.push(row)
    else groups.set(key, [row])
  }
  return groups
}

/**
 * Output tokens per second of generation: streamed calls only, and only the time after the first
 * byte. A buffered reply arrives in one piece, so its first byte is also its last.
 */
function generationRate(rows: CallRow[]): number | null {
  let tokens = 0
  let ms = 0
  for (const row of rows) {
    const output = Number(row.output_tokens ?? 0)
    const ttft = row.ttft_ms == null ? undefined : Number(row.ttft_ms)
    const total = Number(row.total_ms)
    if (Number(row.status) !== 200 || Number(row.stream) !== 1 || row.error != null) continue
    if (!output || ttft === undefined || total <= ttft) continue
    tokens += output
    ms += total - ttft
  }
  return ms > 0 ? (tokens / ms) * 1000 : null
}

function stats(db: DatabaseSync, since: number): unknown {
  const rows = db
    .prepare(`SELECT provider, model, stream, status, error, input_tokens, output_tokens, cache_read_tokens,
      reasoning_tokens, cost_usd, credits, ttft_ms, total_ms FROM calls WHERE ts >= ?`)
    .all(since) as CallRow[]
  const groups = groupByModel(rows)
  const sum = (list: typeof rows, key: string) => list.reduce((total, r) => total + Number(r[key] ?? 0), 0)
  const out = [...groups.values()].map(list => {
    const totals = list.map(r => Number(r.total_ms)).sort((a, b) => a - b)
    const ttfts = list.flatMap(r => (r.ttft_ms === null ? [] : [Number(r.ttft_ms)])).sort((a, b) => a - b)
    return {
      provider: list[0]?.provider,
      model: list[0]?.model,
      calls: list.length,
      output_tps: generationRate(list),
      errors: list.filter(r => Number(r.status) >= 400 || Number(r.status) === 0).length,
      input_tokens: sum(list, 'input_tokens'),
      output_tokens: sum(list, 'output_tokens'),
      cache_read_tokens: sum(list, 'cache_read_tokens'),
      reasoning_tokens: sum(list, 'reasoning_tokens'),
      cost_usd: sum(list, 'cost_usd'),
      credits: sum(list, 'credits'),
      p50_ms: percentile(totals, 0.5),
      p95_ms: percentile(totals, 0.95),
      p50_ttft_ms: percentile(ttfts, 0.5),
    }
  })
  out.sort((a, b) => b.calls - a.calls)
  return {
    since,
    rows: out,
    totals: {
      calls: rows.length,
      errors: out.reduce((t, r) => t + r.errors, 0),
      input_tokens: sum(rows, 'input_tokens'),
      output_tokens: sum(rows, 'output_tokens'),
      output_tps: generationRate(rows),
      cost_usd: sum(rows, 'cost_usd'),
      credits: sum(rows, 'credits'),
    },
  }
}

interface WindowTotals {
  calls: number
  errors: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cost_usd: number
  credits: number
}

/** Totals for one window, so the dashboard can compare with the one before it. */
function windowTotals(db: DatabaseSync, from: number, to: number): WindowTotals {
  const row = db
    .prepare(`SELECT COUNT(*) AS calls, SUM(status >= 400 OR status = 0) AS errors,
      SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
      SUM(cache_read_tokens) AS cache_read_tokens, SUM(cost_usd) AS cost_usd, SUM(credits) AS credits
      FROM calls WHERE ts >= ? AND ts < ?`)
    .get(from, to) as Record<string, number | null>
  const at = (key: string) => Number(row[key] ?? 0)
  return {
    calls: at('calls'),
    errors: at('errors'),
    input_tokens: at('input_tokens'),
    output_tokens: at('output_tokens'),
    cache_read_tokens: at('cache_read_tokens'),
    cost_usd: at('cost_usd'),
    credits: at('credits'),
  }
}

/** Everything the overview needs in one request: totals, previous window, a bucketed series and top models. */
function overview(db: DatabaseSync, since: number, until: number, bucketMs: number): unknown {
  const totals = windowTotals(db, since, until)
  const previous = windowTotals(db, since - (until - since), since)

  const durations = db
    .prepare(`SELECT provider, model, stream, status, error, output_tokens, total_ms, ttft_ms
      FROM calls WHERE ts >= ? AND ts < ?`)
    .all(since, until) as CallRow[]
  const totalsMs = durations.map(r => Number(r.total_ms)).sort((a, b) => a - b)
  const ttfts = durations.flatMap(r => (r.ttft_ms === null ? [] : [Number(r.ttft_ms)])).sort((a, b) => a - b)
  const rates = groupByModel(durations)

  const slots = Math.min(500, Math.max(1, Math.ceil((until - since) / bucketMs)))
  const series = Array.from({ length: slots }, (_, i) => ({ t: since + i * bucketMs, calls: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0 }))
  const buckets = db
    .prepare(`SELECT CAST((ts - ?) / ? AS INTEGER) AS i, COUNT(*) AS calls,
      SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(cost_usd) AS cost_usd
      FROM calls WHERE ts >= ? AND ts < ? GROUP BY i`)
    .all(since, bucketMs, since, until) as Array<Record<string, number>>
  for (const bucket of buckets) {
    const slot = series[Number(bucket.i)]
    if (!slot) continue
    slot.calls += Number(bucket.calls)
    slot.input_tokens += Number(bucket.input_tokens ?? 0)
    slot.output_tokens += Number(bucket.output_tokens ?? 0)
    slot.cost_usd += Number(bucket.cost_usd ?? 0)
  }

  const models = db
    .prepare(`SELECT provider, model, COUNT(*) AS calls, SUM(status >= 400 OR status = 0) AS errors,
      SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(cost_usd) AS cost_usd
      FROM calls WHERE ts >= ? AND ts < ? GROUP BY provider, model ORDER BY calls DESC LIMIT 6`)
    .all(since, until) as CallRow[]
  const modelCount = db
    .prepare('SELECT COUNT(*) AS n FROM (SELECT DISTINCT provider, model FROM calls WHERE ts >= ? AND ts < ?)')
    .get(since, until) as { n: number }

  return {
    since,
    until,
    bucket: bucketMs,
    totals: {
      ...totals,
      p50_ms: percentile(totalsMs, 0.5),
      p95_ms: percentile(totalsMs, 0.95),
      p50_ttft_ms: percentile(ttfts, 0.5),
      output_tps: generationRate(durations),
    },
    previous,
    series,
    modelCount: Number(modelCount.n),
    models: models.map(m => ({ ...m, output_tps: generationRate(rates.get(`${m.provider}\u0000${m.model}`) ?? []) })),
  }
}

async function providerStatus(
  db: DatabaseSync,
  configured: Map<string, { provider: Provider; config: ProviderConfig }>,
  catalog: Catalog,
  accounts: Accounts,
): Promise<unknown[]> {
  const state = db.prepare('SELECT last_refresh, last_error, last_error_at FROM provider_state WHERE provider = ?')
  return Promise.all(
    [...configured].map(async ([id, { config }]) => {
      const row = state.get(id) as { last_refresh: number | null; last_error: string | null; last_error_at: number | null } | undefined
      const models = catalog.list(id)
      const snapshot = await accounts.get(id)
      return {
        id,
        type: config.type,
        disabled: catalog.isProviderDisabled(id),
        lastRefresh: row?.last_refresh ?? null,
        lastError: row?.last_error ?? null,
        lastErrorAt: row?.last_error_at ?? null,
        models: models.filter(m => m.supported).length,
        unsupported: models.filter(m => !m.supported).length,
        account: snapshot?.account ?? null,
        accountError: snapshot?.error ?? null,
      }
    }),
  )
}
