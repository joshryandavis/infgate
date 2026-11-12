// Renders the UI tabs under Node with a tiny DOM stub, catching runtime errors that `node --check` misses.
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

class FakeNode {
  children: unknown[] = []
  attrs: Record<string, string> = {}
  className = ''
  checked = false
  disabled = false
  dataset = {}
  classList = { add() {}, remove() {}, toggle() {} }
  listeners: Record<string, (event?: unknown) => void> = {}
  readonly tag: string
  constructor(tag: string) {
    this.tag = tag
  }
  append(...c: unknown[]) { this.children.push(...c) }
  replaceChildren(...c: unknown[]) { this.children = c }
  setAttribute(k: string, v: string) { this.attrs[k] = v }
  removeAttribute() {}
  addEventListener(type: string, fn: (event?: unknown) => void) { this.listeners[type] = fn }
  click() { this.listeners.click?.() }
  querySelector() { return null }
  querySelectorAll() { return [] }
  get textContent(): string {
    return this.children.map(c => (c instanceof FakeNode ? c.textContent : String(c))).join(' ')
  }
  set textContent(value: string) {
    this.children = [value]
  }
}

/** Every node in a rendered tree, for asserting on controls that carry no text. */
function nodes(root: FakeNode): FakeNode[] {
  return [root, ...root.children.flatMap(c => (c instanceof FakeNode ? nodes(c) : []))]
}

const providers = [
  {
    id: 'go', type: 'opencode-go', models: 1, unsupported: 0, lastRefresh: 1, lastError: null, lastErrorAt: null, accountError: null,
    account: {
      billing: 'subscription', plan: 'OpenCode Go', balances: [], fetchedAt: new Date().toISOString(),
      windows: [{ id: 'weekly', label: 'Weekly', usedPercent: 100, exhausted: true, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }],
      overage: { note: 'n/a' },
    },
  },
  {
    id: 'ds', type: 'deepseek', models: 1, unsupported: 0, lastRefresh: 1, lastError: null, lastErrorAt: null, accountError: 'HTTP 401',
    account: { billing: 'usage', balances: [{ label: 'Balance', amount: 7.2, currency: 'USD' }], windows: [], fetchedAt: new Date().toISOString() },
  },
  { id: 'x', type: 'openai', models: 0, unsupported: 0, disabled: true, lastRefresh: null, lastError: 'down', lastErrorAt: 1, account: null, accountError: null },
]

const responses: Record<string, unknown> = {
  '/api/overview': {
    since: 0, until: 3_600_000, bucket: 3_600_000,
    totals: { calls: 1, errors: 0, input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cost_usd: 0.5, credits: 0, p50_ms: 900, p95_ms: 1200, p50_ttft_ms: 300 },
    previous: { calls: 0, errors: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cost_usd: 0, credits: 0 },
    series: [
      { t: 0, calls: 1, input_tokens: 10, output_tokens: 5, cost_usd: 0.5 },
      { t: 3_600_000, calls: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0 },
    ],
    modelCount: 1,
    models: [{ provider: 'go', model: 'm', calls: 1, errors: 0, input_tokens: 10, output_tokens: 5, cost_usd: 0.5, output_tps: 148.2 }],
  },
  '/api/providers': { providers },
  '/api/stats': { since: 0, rows: [{ provider: 'go', model: 'm', calls: 1, errors: 0, input_tokens: 1, output_tokens: 1, cost_usd: 0, output_tps: 148.2 }], totals: { calls: 1, errors: 0 } },
  '/api/calls': { calls: [{ id: 'c', ts: 1, provider: 'go', model: 'm', status: 200, session_id: 'sess-abc12345' }] },
  '/api/calls/c': { id: 'c', ts: 1, provider: 'go', model: 'm', status: 200, sessionId: 'sess-abc12345', timing: { totalMs: 1 } },
  '/api/catalog': { models: [
    { provider: 'go', id: 'm', name: 'Model M', input: ['text'], supported: true, protocol: 'chat-completions' },
    { provider: 'go', id: 'n', name: 'Model N', input: ['text'], supported: true, protocol: 'chat-completions', disabled: true },
    { provider: 'go', id: 'u', name: 'Model U', input: ['text'], supported: false, protocol: 'messages' },
    { provider: 'off', id: 'z', name: 'Model Z', input: ['text'], supported: true, protocol: 'chat-completions', providerDisabled: true },
  ] },
  '/api/catalog/events': { events: [] },
  '/api/storage': {
    data: '/Users/me/.local/share/infgate', totalBytes: 5e9, records: 2391, bytesPerCall: 2.1e6, bytesPerDay: 4.9e9,
    blobs: { files: 13143, bytes: 41e6 },
    files: [{ name: 'calls/2026-11-08.jsonl', bytes: 4.3e9 }, { name: 'blobs/', bytes: 41e6 }, { name: 'infgate.db', bytes: 954368 }],
    days: [{ day: '2026-11-09', calls: 474, bytes: 6.7e8 }, { day: '2026-11-08', calls: 1917, bytes: 4.3e9 }],
    volume: { freeBytes: 3.6e11, totalBytes: 2e12, daysLeft: 73 },
  },
  '/api/routes': { routes: [
    { id: 'fast', provider: 'go', model: 'm', served: true },
    { id: 'slow', provider: 'x', model: 'z', served: false, reason: 'provider "x" is disabled' },
  ] },
}

it('renders every tab without throwing', async () => {
  Object.assign(globalThis, {
    Node: FakeNode,
    document: { createElement: (t: string) => new FakeNode(t), getElementById: () => new FakeNode('div'), querySelector: () => null, querySelectorAll: () => [], activeElement: null },
    location: { hash: '#none' },
    addEventListener: () => {},
    fetch: async (path: string) => ({ ok: true, json: async () => responses[path.split('?')[0]!] }),
  })
  const source = readFileSync(new URL('../ui/app.js', import.meta.url), 'utf8').replace(/\nroute\(\)\s*$/, '\nexport { TABS, showCall, detailEl }\n')
  const { TABS, showCall, detailEl } = await import(`data:text/javascript,${encodeURIComponent(source)}`)
  for (const [name, tab] of Object.entries(TABS as Record<string, () => Promise<unknown>>)) {
    const text = [await tab()].flat().filter(Boolean).map(n => (n as FakeNode).textContent).join(' ')
    expect(text, name).not.toBe('')
  }
  const overview = [await TABS.overview()].flat().filter(Boolean).map((n: FakeNode) => n.textContent).join(' ').replace(/\s+/g, ' ')
  expect(overview).toContain('Median latency')
  expect(overview).toContain('Top models')
  expect(overview).toContain('Capacity')
  expect(overview).toContain('148 tok/s')
  const usage = [await TABS.usage()].flat().filter(Boolean).map(n => (n as FakeNode).textContent).join(' ').replace(/\s+/g, ' ')
  expect(usage).toContain('Tok/s')
  expect(usage).toContain('148')
  const accounts = [await TABS.providers()].flat().filter(Boolean).map((n: FakeNode) => n.textContent).join(' ').replace(/\s+/g, ' ')
  expect(accounts).toContain('limit reached')
  expect(accounts).toContain('Overage unknown')
  expect(accounts).toContain('$7.20')
  const models = [await TABS.models()].flat().filter(Boolean).map((n: FakeNode) => n.textContent).join(' ').replace(/\s+/g, ' ')
  expect(models).toContain('1 served of 2 listed · 1 disabled')
  expect(models).toContain('provider off · 0 served of 1 listed')

  const routes = [await TABS.routes()].flat().filter(Boolean).map((n: FakeNode) => n.textContent).join(' ').replace(/\s+/g, ' ')
  expect(routes).toContain('fast')
  expect(routes).toContain('served')
  expect(routes).toContain('provider "x" is disabled')
  expect(routes).toContain('New route')

  const calls = [await TABS.calls()].flat().filter(Boolean).map((n: FakeNode) => n.textContent).join(' ').replace(/\s+/g, ' ')
  expect(calls).toContain('Session')
  expect(calls).toContain('sess-abc')
  const callControls = ([await TABS.calls()].flat().filter(Boolean) as FakeNode[]).flatMap(nodes)
  expect(callControls.find(n => n.attrs['data-focus'] === 'call-session')?.tag).toBe('select')

  await showCall('c')
  const drawer = (detailEl as FakeNode).textContent
  expect(drawer).toContain('Session')
  expect(drawer).toContain('sess-abc12345')
  expect(drawer).toContain('go/m')

  const storage = [await TABS.storage()].flat().filter(Boolean).map((n: FakeNode) => n.textContent).join(' ').replace(/\s+/g, ' ')
  expect(storage).toContain('5 GB on disk')
  expect(storage).toContain('calls/2026-11-08.jsonl')
  expect(storage).toContain('73 days')
  expect(storage).toContain('~/.local/share/infgate')
  expect(storage).toContain('13,143 blobs')
  const routeControls = ([await TABS.routes()].flat().filter(Boolean) as FakeNode[]).flatMap(nodes)
  expect(routeControls.find(n => n.attrs['data-focus'] === 'route-new')?.tag).toBe('button')
  expect(routeControls.find(n => n.attrs['data-focus'] === 'route-edit-fast')?.tag).toBe('button')

  const controls = ([await TABS.models()].flat().filter(Boolean) as FakeNode[]).flatMap(nodes)
  const toggle = (label: string) => controls.find(n => n.tag === 'input' && n.attrs['aria-label'] === label)
  expect(toggle('Serve go/m')?.checked).toBe(true)
  expect(toggle('Serve go/n')?.checked).toBe(false)
  expect(toggle('Serve off/z')?.disabled).toBe(true)
  expect(controls.filter(n => n.className === 'sort')).not.toHaveLength(0)

  const providerNodes = ([await TABS.providers()].flat().filter(Boolean) as FakeNode[]).flatMap(nodes)
  const providerToggle = (id: string) => providerNodes.find(n => n.attrs['aria-label'] === `Serve provider ${id}`)
  expect(providerToggle('go')?.checked).toBe(true)
  expect(providerToggle('x')?.checked).toBe(false)

  const rendered = [await TABS.models()].flat().filter(Boolean) as FakeNode[]
  const text = () => rendered.map(n => n.textContent).join(' ')
  const control = (focus: string) => rendered.flatMap(nodes).find(n => n.attrs['data-focus'] === focus)
  expect(text()).not.toContain('Model U')
  control('hide-unsupported')!.listeners.change?.({ currentTarget: { checked: false } })
  expect(text()).toContain('Model U')
  control('hide-unsupported')!.listeners.change?.({ currentTarget: { checked: true } })
  control('sort-id')?.click()
  control('sort-id')?.click()
  expect(text().indexOf('Model N')).toBeLessThan(text().indexOf('Model M'))
  control('model-filter')!.listeners.input?.({ currentTarget: { value: 'Model M' } })
  expect(text()).toContain('1 served of 1 listed')
})
