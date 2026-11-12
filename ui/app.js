// infgate admin UI. All data goes into the DOM via textContent (see h()), never innerHTML.

const POLL_MS = 5000
const NS = 'http://www.w3.org/2000/svg'
const DASH = '–'

const main = document.getElementById('main')
const statusEl = document.getElementById('status')
const healthEl = document.getElementById('health')
const endpointEl = document.getElementById('endpoint')

const RANGES = {
  '24h': { span: 86_400_000, bucket: 3_600_000, label: '24 hours' },
  '7d': { span: 604_800_000, bucket: 21_600_000, label: '7 days' },
  '30d': { span: 2_592_000_000, bucket: 86_400_000, label: '30 days' },
}

const state = {
  range: '24h',
  selectedCall: null,
  notice: null,
  modelQuery: '',
  hideUnsupported: true,
  showDisabled: true,
  modelSort: { key: '', dir: 1 },
  routeDraft: null,
  calls: { provider: '', session: '', query: '', errorsOnly: false },
}

// --- elements and requests ---

/** Create an element. attrs: class, on* handlers, or attributes; children: nodes, strings, null. */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue
    if (k === 'class') el.className = v
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else el.setAttribute(k, v === true ? '' : String(v))
  }
  for (const c of children.flat()) if (c != null && c !== '') el.append(c instanceof Node ? c : String(c))
  return el
}

/** SVG elements need their own namespace; the fallback keeps simple DOM stubs working. */
function draw(tag, attrs = {}, ...children) {
  const el = document.createElementNS?.(NS, tag) ?? document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, String(v))
  for (const c of children.flat()) if (c != null) el.append(c)
  return el
}

let fetched = []
async function api(path, init) {
  const res = await fetch(path, init)
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${body.error?.message ?? body.error ?? ''}`)
  fetched.push(JSON.stringify(body))
  return body
}
const postJson = (path, body) => api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const post = (path) => postJson(path, {})

// --- formatting ---

const intFmt = new Intl.NumberFormat()
const hourFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
const secFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
const dayFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' })
const isToday = (d) => d.toDateString() === new Date().toDateString()

const fmtInt = (n) => (n == null ? DASH : intFmt.format(Math.round(n)))
const compact = (n, unit) => `${(n / unit).toFixed(1).replace(/\.0$/, '')}${unit === 1e9 ? 'B' : unit === 1e6 ? 'M' : 'k'}`
function fmtNum(n) {
  if (n == null) return DASH
  const abs = Math.abs(n)
  if (abs >= 1e9) return compact(n, 1e9)
  if (abs >= 1e6) return compact(n, 1e6)
  if (abs >= 1e4) return compact(n, 1e3)
  return intFmt.format(Math.round(n))
}
function fmtUsd(n) {
  if (n == null) return DASH
  if (n === 0) return '$0'
  if (Math.abs(n) < 0.01) return `$${n.toFixed(4)}`
  return `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}
const fmtCredits = (n) => (n == null ? DASH : n === 0 ? '0' : n.toFixed(3))
const fmtMs = (n) => (n == null ? DASH : n < 1000 ? `${Math.round(n)} ms` : `${(n / 1000).toFixed(1)} s`)
const fmtTps = (n) => (n == null ? null : `${fmtInt(n)} tok/s`)
const BYTE_UNITS = ['B', 'kB', 'MB', 'GB', 'TB']
/** Decimal units, so the numbers match Finder and `df -H`. */
function fmtBytes(n) {
  if (n == null) return DASH
  let value = n
  let unit = 0
  while (value >= 1000 && unit < BYTE_UNITS.length - 1) {
    value /= 1000
    unit++
  }
  return `${value.toFixed(unit === 0 || value >= 10 ? 0 : 1).replace(/\.0$/, '')} ${BYTE_UNITS[unit]}`
}
const fmtPct = (n, digits = 0) => (n == null ? DASH : `${n.toFixed(digits)}%`)
const fmtMoney = (n, currency = 'USD') => (n == null ? DASH : currency === 'USD' ? fmtUsd(n) : `${n.toFixed(2)} ${currency}`)
const fmtTime = (ts) => (isToday(new Date(ts)) ? secFmt.format(new Date(ts)) : `${dayFmt.format(new Date(ts))}, ${hourFmt.format(new Date(ts))}`)
const fmtBucket = (ts, bucket) => (bucket >= 86_400_000 ? dayFmt.format(new Date(ts)) : hourFmt.format(new Date(ts)))

function fmtAgo(ts) {
  if (!ts) return 'never'
  const s = Math.round((Date.now() - ts) / 1000)
  if (s < 60) return `${Math.max(s, 0)}s ago`
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  if (s < 86400) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86400)}d ago`
}

function fmtUntil(iso) {
  if (!iso) return ''
  const s = Math.round((Date.parse(iso) - Date.now()) / 1000)
  if (s <= 0) return 'resetting'
  if (s < 3600) return `resets in ${Math.ceil(s / 60)}m`
  if (s < 86400) return `resets in ${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`
  return `resets in ${Math.floor(s / 86400)}d ${Math.round((s % 86400) / 3600)}h`
}

/** Change against the previous window of the same length. */
function fmtDelta(now, was, label) {
  if (!was) return now ? 'no earlier data' : 'no change'
  const pct = ((now - was) / was) * 100
  if (Math.abs(pct) < 0.5) return `level with the previous ${label}`
  const size = Math.abs(pct) < 10 ? Math.abs(pct).toFixed(1) : String(Math.round(Math.abs(pct)))
  return `${pct > 0 ? '+' : '−'}${size}% vs the previous ${label}`
}

/** A few words from an upstream error: its type or code when it is JSON, otherwise the message. */
function shortReason(error) {
  let text = error
  try {
    const parsed = JSON.parse(error)
    const body = parsed?.error ?? parsed
    text = body?.type ?? body?.code ?? body?.message ?? error
  } catch {}
  text = String(text)
  return text.length > 24 ? `${text.slice(0, 23)}…` : text
}

// --- shared pieces ---

const led = (kind) => h('span', { class: `led ${kind}`, 'aria-hidden': 'true' })
const mono = (text) => h('span', { class: 'cell-id' }, text)

function pageHead(title, sub, ...actions) {
  const buttons = actions.filter(Boolean)
  return h('header', { class: 'page' },
    h('div', {}, h('h1', {}, title), sub ? h('p', { class: 'sub' }, sub) : null),
    buttons.length ? h('div', { class: 'page-actions' }, ...buttons) : null)
}

function rangeControl() {
  return h('div', { class: 'seg', role: 'group', 'aria-label': 'Time range' },
    Object.keys(RANGES).map((r) => h('button', {
      type: 'button', 'aria-pressed': String(state.range === r), 'data-focus': `range-${r}`,
      onclick: () => { state.range = r; refresh() },
    }, r)))
}

function stat(label, figure, meta) {
  return h('div', { class: 'stat' },
    h('div', { class: 'label' }, label),
    h('div', { class: 'figure' }, figure),
    meta ? h('div', { class: 'meta' }, meta) : null)
}

function panel(title, meta, body, { flush = false, fill = false } = {}) {
  return h('section', { class: `panel${fill ? ' fill' : ''}` },
    title ? h('div', { class: 'panel-head' }, h('h2', {}, title), meta ? h('span', { class: 'meta' }, meta) : null) : null,
    h('div', { class: `panel-body${flush ? ' flush' : ''}` }, body))
}

function empty(title, hint) {
  return h('div', { class: 'empty' }, h('strong', {}, title), hint ?? null)
}

/** cols: [{ label, key?, num?, value(row), class?(row), start? }]. `sort` makes keyed headers toggleable. */
function table(cols, rows, { rowAttrs, foot, sort } = {}) {
  const header = (c) => {
    const active = sort && c.key && sort.key === c.key
    const attrs = {
      scope: 'col',
      class: [c.num ? 'num' : '', c.start ? 'group-start' : ''].join(' ').trim() || null,
      'aria-sort': active ? (sort.dir === 1 ? 'ascending' : 'descending') : null,
    }
    if (!sort || !c.key) return h('th', attrs, c.label)
    return h('th', attrs, h('button', {
      type: 'button', class: 'sort', 'data-focus': `sort-${c.key}`, onclick: () => sort.onSort(c.key),
    }, c.label, h('span', { class: 'sort-mark', 'aria-hidden': 'true' }, active ? (sort.dir === 1 ? '↑' : '↓') : '↕')))
  }
  return h('div', { class: 'scroll' },
    h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, cols.map(header))),
      h('tbody', {}, rows.map((r) =>
        h('tr', rowAttrs?.(r) ?? {}, cols.map((c) => h('td', {
          class: [c.num ? 'num' : '', c.start ? 'group-start' : '', c.class?.(r) ?? ''].join(' ').trim() || null,
        }, c.value(r)))))),
      foot ? h('tfoot', {}, h('tr', {}, cols.map((c, i) => h('td', { class: c.num ? 'num' : null }, foot[i] ?? '')))) : null))
}

// --- chart ---

function niceMax(value) {
  if (!value) return 1
  const magnitude = 10 ** Math.floor(Math.log10(value))
  for (const step of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (value <= magnitude * step) return magnitude * step
  return magnitude * 10
}

/** Tokens per bucket, drawn from the series the server returns. Hover reads one bucket. */
function throughputChart(series, bucketMs, label) {
  const svg = draw('svg', { role: 'img', 'aria-label': label })
  const tip = h('div', { class: 'tip', 'aria-hidden': 'true' })
  const wrap = h('div', { class: 'chart' }, svg, tip)
  const values = series.map((s) => s.input_tokens + s.output_tokens)
  const total = values.reduce((a, b) => a + b, 0)
  const top = niceMax(Math.max(0, ...values))
  const pad = { l: 46, r: 8, t: 14, b: 24 }
  let width = 720
  let height = 240
  let points = []

  function render() {
    const innerW = Math.max(80, width - pad.l - pad.r)
    const innerH = height - pad.t - pad.b
    const xAt = (i) => pad.l + (series.length < 2 ? innerW / 2 : (i / (series.length - 1)) * innerW)
    const yAt = (v) => pad.t + innerH - (top ? (v / top) * innerH : 0)
    points = series.map((s, i) => ({ x: xAt(i), y: yAt(values[i]), i }))
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`)
    const parts = []

    for (const frac of [0, 0.5, 1]) {
      const y = pad.t + innerH * (1 - frac)
      parts.push(draw('line', { class: 'grid', x1: pad.l, x2: width - pad.r, y1: y, y2: y }))
      parts.push(draw('text', { class: 'tick', x: pad.l - 8, y: y + 3.5, 'text-anchor': 'end' }, fmtNum(top * frac)))
    }

    if (total > 0) {
      const line = points.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ')
      parts.push(draw('path', { class: 'area', d: `${line} L${points.at(-1).x.toFixed(1)} ${pad.t + innerH} L${points[0].x.toFixed(1)} ${pad.t + innerH} Z` }))
      parts.push(draw('path', { class: 'line', d: line }))
    } else {
      parts.push(draw('text', { class: 'tick', x: width / 2, y: pad.t + innerH / 2, 'text-anchor': 'middle' }, 'No calls in this period'))
    }

    const stride = Math.max(1, Math.ceil(series.length / Math.max(2, Math.floor(innerW / 78))))
    const marks = []
    for (let i = 0; i < series.length; i += stride) marks.push(i)
    if (marks.at(-1) !== series.length - 1) marks.push(series.length - 1)
    let lastX = -Infinity
    for (const i of marks) {
      const x = xAt(i)
      if (i !== 0 && x - lastX < 64) continue
      const anchor = i === 0 ? 'start' : i === series.length - 1 ? 'end' : 'middle'
      parts.push(draw('text', { class: 'tick', x, y: height - 6, 'text-anchor': anchor }, fmtBucket(series[i].t, bucketMs)))
      lastX = x
    }

    const cursor = draw('line', { class: 'cursor', y1: pad.t, y2: pad.t + innerH, opacity: 0 })
    const dot = draw('circle', { class: 'dot', r: 3, opacity: 0 })
    parts.push(cursor, dot)
    svg.replaceChildren(...parts)
    svg.cursorEl = cursor
    svg.dotEl = dot
  }

  function hide() {
    tip.classList.remove('on')
    if (svg.cursorEl) {
      svg.cursorEl.setAttribute('opacity', '0')
      svg.dotEl.setAttribute('opacity', '0')
    }
  }

  function show(i) {
    const p = points[i]
    if (!p) return
    const slot = series[i]
    svg.cursorEl.setAttribute('x1', p.x)
    svg.cursorEl.setAttribute('x2', p.x)
    svg.cursorEl.setAttribute('opacity', '1')
    svg.dotEl.setAttribute('cx', p.x)
    svg.dotEl.setAttribute('cy', p.y)
    svg.dotEl.setAttribute('opacity', '1')
    tip.replaceChildren(
      h('div', { class: 't' }, fmtBucket(slot.t, bucketMs)),
      h('div', {}, h('b', {}, fmtInt(slot.calls)), ' calls'),
      h('div', {}, h('b', {}, fmtNum(values[i])), ' tokens'),
      h('div', {}, h('b', {}, fmtUsd(slot.cost_usd)), ' spent'))
    tip.style.left = `${Math.min(Math.max(p.x + 12, 0), width - 150)}px`
    tip.style.top = `${Math.max(p.y - 8, 0)}px`
    tip.classList.add('on')
  }

  svg.addEventListener('pointermove', (event) => {
    if (!points.length) return
    const box = svg.getBoundingClientRect?.()
    const x = event.clientX - (box?.left ?? 0)
    let best = 0
    for (let i = 1; i < points.length; i++) if (Math.abs(points[i].x - x) < Math.abs(points[best].x - x)) best = i
    show(best)
  })
  svg.addEventListener('pointerleave', hide)

  render()
  if (globalThis.ResizeObserver) {
    const observer = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect
      if (!box || box.width < 80) return
      const next = { width: Math.round(box.width), height: Math.round(box.height) }
      if (Math.abs(next.width - width) < 3 && Math.abs(next.height - height) < 3) return
      width = next.width
      height = next.height
      render()
      hide()
    })
    observer.observe(wrap)
  }
  return wrap
}

// --- overview ---

function capacityRows(providers) {
  const windows = providers.flatMap((p) =>
    (p.account?.windows ?? []).filter((w) => w.limit != null).map((w) => ({ provider: p.id, ...w })))
  if (windows.length === 0) return empty('No metered quotas', 'Providers with a spend limit show their windows here')
  return h('div', { class: 'rank' }, windows
    .sort((a, b) => b.usedPercent - a.usedPercent)
    .slice(0, 4)
    .map((w) => {
      const pct = Math.round(w.usedPercent)
      const figures = w.unit === 'USD' ? `${fmtMoney(w.used)} / ${fmtMoney(w.limit)}` : `${fmtInt(Math.round(w.used))} / ${fmtInt(w.limit)}${w.unit ? ` ${w.unit.toLowerCase()}` : ''}`
      return h('div', { class: `cap-row${w.exhausted ? ' full' : pct >= 80 ? ' high' : ''}` },
        h('div', { class: 'name' }, h('b', {}, w.provider), ` · ${w.label}`),
        h('div', { class: 'pct' }, fmtPct(pct)),
        h('div', { class: 'track' }, h('i', { style: `width:${Math.min(100, Math.max(pct, 2))}%` })),
        h('div', { class: 'note' }, [figures, w.exhausted ? 'limit reached' : '', fmtUntil(w.resetsAt)].filter(Boolean).join(' · ')))
    }))
}

async function overview() {
  const range = RANGES[state.range]
  // Align the window to bucket edges: the labels land on clean times and an idle poll keeps the same signature.
  const until = Math.ceil((Date.now() + 1) / range.bucket) * range.bucket
  const since = until - range.span
  const [o, { providers }, { calls: recent }] = await Promise.all([
    api(`/api/overview?since=${since}&until=${until}&bucket=${range.bucket}`),
    api('/api/providers'),
    api('/api/calls?limit=8'),
  ])
  const t = o.totals
  const prev = o.previous
  const tokens = t.input_tokens + t.output_tokens
  const breadth = o.modelCount ? ` across ${o.modelCount} ${o.modelCount === 1 ? 'model' : 'models'}` : ''
  const failures = t.errors ? `${fmtInt(t.errors)} failed` : 'none failed'
  const chartSummary = `Tokens per hour over the last ${range.label}: ${fmtNum(tokens)} tokens in ${fmtInt(t.calls)} calls`

  const models = o.models.length === 0
    ? empty('No calls in this period', 'Point a client at the endpoint to fill this in')
    : h('div', { class: 'rank' }, o.models.map((m) => {
      const peak = Math.max(...o.models.map((x) => x.calls))
      return h('div', { class: 'rank-row' },
        h('div', { class: 'name' }, h('span', {}, `${m.provider}/`), m.model),
        h('div', { class: 'figure' }, fmtInt(m.calls)),
        h('div', { class: 'bar' }, h('i', { style: `width:${(m.calls / peak) * 100}%` })),
        h('div', { class: 'note' }, [
          `${fmtNum((m.input_tokens ?? 0) + (m.output_tokens ?? 0))} tokens`,
          fmtUsd(m.cost_usd),
          fmtTps(m.output_tps),
        ].filter(Boolean).join(' · ')))
    }))

  const recentTable = recent.length === 0
    ? empty('No calls yet', 'Every request through the gateway is recorded here')
    : table([
      { label: 'Time', value: (c) => mono(fmtTime(c.ts)) },
      { label: 'Model', value: (c) => h('div', {}, h('div', { class: 'cell-id' }, c.model), h('div', { class: 'cell-meta' }, c.provider)) },
      { label: 'Status', num: true, value: (c) => String(c.status) },
      { label: 'Tokens', num: true, value: (c) => fmtNum((c.input_tokens ?? 0) + (c.output_tokens ?? 0)) },
      { label: 'Cost', num: true, value: (c) => fmtUsd(c.cost_usd) },
      { label: 'Took', num: true, value: (c) => fmtMs(c.total_ms) },
    ], recent)

  return [
    pageHead('Overview',
      `Last ${range.label} · ${fmtInt(t.calls)} calls${breadth}`,
      rangeControl()),
    h('section', { class: 'stats' },
      stat('Calls', fmtInt(t.calls), `${fmtDelta(t.calls, prev.calls, range.label)} · ${failures}`),
      stat('Tokens', fmtNum(tokens), `${fmtNum(t.input_tokens)} in · ${fmtNum(t.output_tokens)} out`),
      stat('Spend', fmtUsd(t.cost_usd), fmtDelta(t.cost_usd, prev.cost_usd, range.label)),
      stat('Median latency', fmtMs(t.p50_ms), t.p50_ms == null ? 'no calls yet' : `p95 ${fmtMs(t.p95_ms)} · first token ${fmtMs(t.p50_ttft_ms)}`)),
    h('div', { class: 'dash' },
      panel('Tokens per hour', `peak ${fmtNum(Math.max(0, ...o.series.map((b) => b.input_tokens + b.output_tokens)))}`,
        throughputChart(o.series, o.bucket, chartSummary), { fill: true }),
      h('div', { class: 'stack' },
        panel('Top models', 'by calls', models),
        panel('Capacity', 'closest to a limit', capacityRows(providers)))),
    panel('Recent calls', null, recentTable, { flush: true }),
  ]
}

// --- usage ---

async function usage() {
  const range = RANGES[state.range]
  const s = await api(`/api/stats?since=${Date.now() - range.span}`)
  const t = s.totals
  const body = s.rows.length === 0
    ? empty('No calls in this period', 'Nothing has gone through the gateway yet')
    : table([
      { label: 'Provider', value: (r) => mono(r.provider) },
      { label: 'Model', value: (r) => mono(r.model) },
      { label: 'Calls', num: true, value: (r) => fmtInt(r.calls) },
      { label: 'Errors', num: true, value: (r) => fmtInt(r.errors) },
      { label: 'Input', num: true, start: true, value: (r) => fmtNum(r.input_tokens) },
      { label: 'Output', num: true, value: (r) => fmtNum(r.output_tokens) },
      { label: 'Cached', num: true, value: (r) => fmtNum(r.cache_read_tokens) },
      { label: 'Reasoning', num: true, value: (r) => fmtNum(r.reasoning_tokens) },
      { label: 'Cost', num: true, start: true, value: (r) => fmtUsd(r.cost_usd) },
      { label: 'Credits', num: true, value: (r) => fmtCredits(r.credits) },
      { label: 'p50', num: true, start: true, value: (r) => fmtMs(r.p50_ms) },
      { label: 'p95', num: true, value: (r) => fmtMs(r.p95_ms) },
      { label: 'First token', num: true, value: (r) => fmtMs(r.p50_ttft_ms) },
      { label: 'Tok/s', num: true, value: (r) => fmtInt(r.output_tps) },
    ], s.rows, {
      foot: ['Total', '', fmtInt(t.calls), fmtInt(t.errors), fmtNum(t.input_tokens), fmtNum(t.output_tokens), '', '', fmtUsd(t.cost_usd), fmtCredits(t.credits)],
    })

  return [
    pageHead('Usage', `Per model, last ${range.label}`, rangeControl()),
    panel('By model', 'tok/s counts streamed output after the first token', body, { flush: true }),
  ]
}

// --- calls ---

const detailEl = h('aside', { class: 'drawer', 'aria-label': 'Call detail' })

/** Put the persistent drawer beside the log, keeping its scroll position across re-renders. */
function attachDrawer() {
  const split = main.querySelector('.split')
  if (!split) return
  split.classList.toggle('open', Boolean(state.selectedCall))
  if (!state.selectedCall) return
  const top = detailEl.scrollTop
  if (detailEl.parentElement !== split) split.append(detailEl)
  detailEl.scrollTop = top
}

async function showCall(id) {
  state.selectedCall = id
  detailEl.replaceChildren(h('p', { class: 'muted' }, 'Loading…'))
  attachDrawer()
  markSelected()
  try {
    const r = await api(`/api/calls/${encodeURIComponent(id)}`)
    if (state.selectedCall !== id) return
    const session = r.sessionId ? await api(`/api/calls?session=${encodeURIComponent(r.sessionId)}&limit=200`) : null
    if (state.selectedCall !== id) return
    const section = (title, value, open = false) =>
      h('details', { open }, h('summary', {}, title), h('pre', {}, value === undefined ? '(none)' : JSON.stringify(value, null, 2)))
    const fact = (label, value) => h('div', {}, h('dt', {}, label), h('dd', {}, value))
    const sessionPanel = session && session.calls.length > 0 ? h('div', { class: 'session' },
      h('div', { class: 'session-head' },
        h('span', { class: 'label' }, 'Session'),
        h('span', { class: 'id' }, r.sessionId),
        h('span', { class: 'meta' }, `${session.calls.length >= 200 ? 'newest 200 calls' : `${fmtInt(session.calls.length)} call${session.calls.length === 1 ? '' : 's'}`} · ${fmtUsd(session.calls.reduce((total, c) => total + (c.cost_usd ?? 0), 0))}`)),
      h('div', { class: 'session-calls' }, session.calls.map((c) => h('button', {
        type: 'button', class: `session-call${c.id === r.id ? ' current' : ''}`,
        'aria-current': c.id === r.id ? 'true' : null,
        title: c.error ? String(c.error) : `${c.provider}/${c.model}`,
        onclick: () => showCall(c.id),
      },
      h('span', {}, fmtTime(c.ts)),
      h('span', { class: 'model' }, `${c.provider}/${c.model}`),
      h('span', { class: c.status >= 400 || c.status === 0 ? 'bad' : null }, String(c.status)),
      h('span', { class: 'num' }, fmtUsd(c.cost_usd)))))) : null
    detailEl.replaceChildren(...[
      h('div', { class: 'drawer-head' },
        h('h2', {}, `${r.provider}/${r.model}`),
        h('button', { type: 'button', class: 'btn quiet small', onclick: closeCall }, 'Close')),
      h('p', { class: 'meta' }, `${r.id} · ${fmtTime(r.ts)}`),
      h('dl', { class: 'facts' },
        fact('Status', String(r.status)),
        fact('Stream', r.stream ? 'yes' : 'no'),
        fact('Input tokens', `${fmtInt(r.usage?.input)}${r.usage?.estimated ? ' (estimated)' : ''}`),
        fact('Output tokens', fmtInt(r.usage?.output)),
        fact('Cost', fmtUsd(r.costUsd)),
        fact('Took', fmtMs(r.timing?.totalMs)),
        fact('First token', fmtMs(r.timing?.ttftMs))),
      sessionPanel,
      r.error ? section('Error', r.error, true) : null,
      section('Request', r.request),
      section('Upstream', r.upstream),
      section('Response', r.response),
      section('Usage and timing', { usage: r.usage, costUsd: r.costUsd, timing: r.timing, upstreamRequestId: r.upstreamRequestId, client: r.client }, true),
    ].filter(Boolean))
  } catch (err) {
    if (state.selectedCall === id) detailEl.replaceChildren(h('p', { class: 'muted' }, err.message))
  }
}

function closeCall() {
  state.selectedCall = null
  detailEl.replaceChildren()
  attachDrawer()
  markSelected()
}

function markSelected() {
  for (const tr of document.querySelectorAll('tr[data-id]')) {
    const selected = tr.dataset.id === state.selectedCall
    tr.classList.toggle('selected', selected)
    tr.querySelector('button')?.setAttribute('aria-expanded', String(selected))
  }
}

async function callsPage() {
  const [{ calls: list }, { providers }] = await Promise.all([
    api('/api/calls?limit=200'),
    api('/api/providers'),
  ])
  const filter = state.calls
  const query = filter.query.trim().toLowerCase()
  const visible = list.filter((c) =>
    (!filter.provider || c.provider === filter.provider) &&
    (!filter.session || (filter.session === 'none' ? !c.session_id : c.session_id === filter.session)) &&
    (!filter.errorsOnly || c.status >= 400 || c.status === 0) &&
    (!query || `${c.provider}/${c.model} ${c.session_id ?? ''} ${c.error ?? ''}`.toLowerCase().includes(query)))

  const sessionIds = [...new Set(list.map((c) => c.session_id).filter(Boolean))]
  const hasUntagged = list.some((c) => !c.session_id)
  const providerSelect = h('select', {
    'aria-label': 'Filter by provider', 'data-focus': 'call-provider',
    onchange: (e) => { filter.provider = e.currentTarget.value; refresh() },
  },
  h('option', { value: '' }, 'All providers'),
  providers.map((p) => h('option', { value: p.id, selected: filter.provider === p.id }, p.id)))

  const sessionSelect = sessionIds.length === 0 && !hasUntagged ? null : h('select', {
    'aria-label': 'Filter by session', 'data-focus': 'call-session',
    onchange: (e) => { filter.session = e.currentTarget.value; refresh() },
  },
  h('option', { value: '' }, 'All sessions'),
  sessionIds.map((id) => h('option', { value: id, selected: filter.session === id, title: id }, id.slice(0, 8))),
  hasUntagged ? h('option', { value: 'none', selected: filter.session === 'none' }, 'No session') : null)

  const body = visible.length === 0
    ? empty(list.length ? 'No calls match these filters' : 'No calls yet', list.length ? 'Clear a filter to see more' : 'Every request through the gateway is recorded here')
    : table([
      { label: 'Time', value: (c) => h('button', {
        type: 'button', class: 'btn quiet small mono', 'data-focus': `call-${c.id}`,
        'aria-expanded': String(state.selectedCall === c.id), onclick: () => showCall(c.id),
      }, fmtTime(c.ts)) },
      { label: 'Model', value: (c) => h('div', { class: 'cell-id' }, h('span', { class: 'muted' }, `${c.provider}/`), c.model) },
      { label: 'Session', value: (c) => (c.session_id
        ? h('button', {
            type: 'button', class: 'btn quiet small mono', title: c.session_id,
            'data-focus': `call-session-${c.id}`,
            onclick: () => { filter.session = c.session_id; refresh() },
          }, c.session_id.slice(0, 8))
        : h('span', { class: 'muted' }, DASH)) },
      { label: 'Status', num: true, value: (c) => (c.error
        ? h('div', { title: c.error }, h('div', { class: 'error-text' }, String(c.status)), h('div', { class: 'cell-meta error-text' }, shortReason(c.error)))
        : String(c.status)) },
      { label: 'In', num: true, start: true, value: (c) => `${c.usage_estimated ? '~' : ''}${fmtNum(c.input_tokens)}` },
      { label: 'Out', num: true, value: (c) => fmtNum(c.output_tokens) },
      { label: 'Cost', num: true, value: (c) => fmtUsd(c.cost_usd) },
      { label: 'First token', num: true, start: true, value: (c) => fmtMs(c.ttft_ms) },
      { label: 'Took', num: true, value: (c) => fmtMs(c.total_ms) },
    ], visible, {
      rowAttrs: (c) => ({
        'data-id': c.id,
        class: c.status >= 400 || c.status === 0 ? 'bad' : null,
        onclick: (e) => { if (!e.target.closest('button')) showCall(c.id) },
      }),
    })

  return [
    pageHead('Calls',
      `${fmtInt(visible.length)} of ${fmtInt(list.length)} loaded calls · newest first`,
      h('div', { class: 'toolbar' },
        providerSelect,
        sessionSelect,
        h('input', {
          type: 'search', value: filter.query, placeholder: 'Filter model, session or error', 'aria-label': 'Filter calls',
          'data-focus': 'call-filter',
          oninput: (e) => { filter.query = e.currentTarget.value; refresh() },
        }),
        h('label', { class: 'check' },
          h('input', {
            type: 'checkbox', checked: filter.errorsOnly, 'data-focus': 'call-errors',
            onchange: (e) => { filter.errorsOnly = e.currentTarget.checked; refresh() },
          }), 'Errors only'))),
    h('div', { class: `split${state.selectedCall ? ' open' : ''}` },
      h('div', {}, panel(null, null, body, { flush: true }))),
  ]
}

// --- models ---

async function refreshCatalog(provider, button) {
  button.disabled = true
  try {
    const { results } = await post(`/api/catalog/refresh?provider=${encodeURIComponent(provider)}`)
    const count = (v) => (Array.isArray(v) ? v.length : v ?? 0)
    state.notice = results.map((r) => r.error ? `${r.provider}: ${r.error}` : `${r.provider}: +${count(r.added)} −${count(r.removed)} ~${count(r.changed)}`).join('; ')
  } catch (err) {
    state.notice = err.message
  }
  await refresh()
}

const MODEL_SORT = {
  id: (m) => m.id,
  name: (m) => m.name ?? '',
  context: (m) => m.contextWindow ?? null,
  input: (m) => m.pricing?.input ?? null,
  output: (m) => m.pricing?.output ?? null,
  protocol: (m) => m.protocol,
}

/** Compare one column; missing values sort last whatever the direction. */
function compareModels(key, dir) {
  const value = MODEL_SORT[key]
  return (a, b) => {
    const x = value(a)
    const y = value(b)
    if (x == null || y == null) return x == null ? (y == null ? 0 : 1) : -1
    const order = typeof x === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { sensitivity: 'base' })
    return order * dir
  }
}

/** Tick box that adds or removes a model from /v1/models and the gateway. */
function modelToggle(m) {
  const box = h('input', {
    type: 'checkbox', 'aria-label': `Serve ${m.provider}/${m.id}`, 'data-focus': `toggle-${m.provider}/${m.id}`,
    ...(m.providerDisabled ? { title: 'Enable the provider on the Providers page first' } : {}),
  })
  box.checked = !m.disabled && !m.providerDisabled
  box.disabled = m.providerDisabled
  box.addEventListener('change', async () => {
    box.disabled = true
    try {
      await postJson('/api/catalog/disabled', { provider: m.provider, model: m.id, disabled: !box.checked })
      state.notice = `${box.checked ? 'Serving' : 'Stopped serving'} ${m.provider}/${m.id}`
      await refresh()
    } catch (err) {
      box.checked = !box.checked
      box.disabled = false
      state.notice = err.message
    }
  })
  return box
}

function modelMeta(m) {
  const bits = [
    (m.input ?? []).join(', ') || null,
    m.reasoning ? `reasoning ${m.reasoning.efforts.join(', ')}` : null,
  ].filter(Boolean)
  return bits.join(' · ')
}

function modelSections(models, rerender) {
  const query = state.modelQuery.trim().toLowerCase()
  const off = (m) => m.disabled || m.providerDisabled
  const visible = models.filter((m) => (state.showDisabled || !off(m)) && (!state.hideUnsupported || m.supported) &&
    (!query || `${m.provider}/${m.id} ${m.name ?? ''}`.toLowerCase().includes(query)))
  if (visible.length === 0) return [empty(models.length ? 'No models match this filter' : 'Catalogue is empty', models.length ? 'Try a different search or show disabled models' : 'Refresh a provider on the Providers page')]
  const compare = state.modelSort.key ? compareModels(state.modelSort.key, state.modelSort.dir) : null
  const sort = {
    key: state.modelSort.key,
    dir: state.modelSort.dir,
    onSort: (key) => {
      state.modelSort = { key, dir: state.modelSort.key === key ? -state.modelSort.dir : 1 }
      rerender()
    },
  }
  return [...Map.groupBy(visible, (m) => m.provider)].map(([provider, list]) => {
    const rows = compare ? [...list].sort(compare) : list
    const served = list.filter((m) => m.supported && !off(m)).length
    const disabled = list.filter((m) => m.disabled).length
    const unsupported = list.filter((m) => !m.supported).length
    const counts = list[0]?.providerDisabled
      ? `provider off · 0 served of ${list.length} listed`
      : `${served} served of ${list.length} listed${disabled ? ` · ${disabled} disabled` : ''}${unsupported ? ` · ${unsupported} unsupported` : ''}`
    return h('section', { class: 'group' },
      h('div', { class: 'group-head' },
        h('h2', {}, provider),
        h('span', { class: 'meta' }, counts),
        h('button', { type: 'button', class: 'btn small quiet', 'data-focus': `refresh-${provider}`, onclick: (e) => refreshCatalog(provider, e.currentTarget) }, 'Refresh')),
      panel(null, null, table([
        { label: 'Served', value: (m) => m.supported ? modelToggle(m) : h('span', { class: 'muted' }, DASH) },
        { label: 'Model', key: 'id', value: (m) => h('div', {},
          h('div', { class: 'cell-id' }, m.name ?? m.id),
          m.name && m.name !== m.id ? h('div', { class: 'cell-meta' }, m.id) : null) },
        { label: 'Context', key: 'context', num: true, value: (m) => h('div', {},
          h('div', {}, fmtNum(m.contextWindow)),
          m.maxOutput ? h('div', { class: 'cell-meta' }, `max ${fmtNum(m.maxOutput)}`) : null) },
        { label: '$/M in', key: 'input', num: true, start: true, value: (m) => fmtUsd(m.pricing?.input).replace('$', '') },
        { label: '$/M out', key: 'output', num: true, value: (m) => fmtUsd(m.pricing?.output).replace('$', '') },
        { label: 'Protocol', key: 'protocol', value: (m) => m.supported
          ? h('span', { class: 'pill' }, m.protocol)
          : h('span', { class: 'pill bad' }, `${m.protocol} · unsupported`) },
        { label: 'Capabilities', value: (m) => h('span', { class: 'cell-meta' }, modelMeta(m)) },
      ], rows, {
        sort,
        rowAttrs: (m) => ({ class: [m.supported ? null : 'off', off(m) ? 'off' : null].filter(Boolean).join(' ') || null }),
      }), { flush: true }))
  })
}

async function models() {
  const [{ models: list }, { events }] = await Promise.all([api('/api/catalog'), api('/api/catalog/events?limit=50')])
  const served = list.filter((m) => m.supported && !m.disabled && !m.providerDisabled).length
  const sectionsEl = h('div', {})
  const render = () => {
    const focusKey = document.activeElement?.dataset?.focus
    sectionsEl.replaceChildren(...modelSections(list, render))
    if (focusKey) sectionsEl.querySelector(`[data-focus="${CSS.escape(focusKey)}"]`)?.focus()
  }
  render()
  const filter = h('input', {
    type: 'search', value: state.modelQuery, placeholder: 'Filter id, name or provider', 'aria-label': 'Filter models',
    'data-focus': 'model-filter',
    oninput: (e) => { state.modelQuery = e.currentTarget.value; render() },
  })
  const hideUnsupported = h('input', {
    type: 'checkbox', checked: state.hideUnsupported, 'data-focus': 'hide-unsupported',
    onchange: (e) => { state.hideUnsupported = e.currentTarget.checked; render() },
  })
  const showDisabled = h('input', {
    type: 'checkbox', checked: state.showDisabled, 'data-focus': 'show-disabled',
    onchange: (e) => { state.showDisabled = e.currentTarget.checked; render() },
  })
  return [
    pageHead('Models',
      `${fmtInt(served)} served of ${fmtInt(list.length)} listed across ${new Set(list.map((m) => m.provider)).size} providers`,
      h('div', { class: 'toolbar' }, filter,
        h('label', { class: 'check' }, hideUnsupported, 'Hide unsupported'),
        h('label', { class: 'check' }, showDisabled, 'Show disabled'))),
    sectionsEl,
    panel('Catalogue changes', 'last 50', events.length === 0
      ? empty('No catalogue changes yet', 'Refreshes that add, remove or change a model land here')
      : table([
        { label: 'Time', value: (e) => mono(fmtTime(e.ts)) },
        { label: 'Provider', value: (e) => mono(e.provider) },
        { label: 'Model', value: (e) => mono(e.model_id) },
        { label: 'Kind', value: (e) => e.kind },
      ], events), { flush: true }),
  ]
}

// --- routes ---

/** Form for a custom model id and its provider/model target. The draft outlives re-renders. */
function routeForm(providers, models) {
  const draft = state.routeDraft
  const providerOptions = providers.map((p) => h('option', {
    value: p.id, selected: p.id === draft.provider,
  }, p.disabled ? `${p.id} (off)` : p.id))
  // A route can outlive the provider it names; keep showing it instead of silently selecting another.
  if (!providers.some((p) => p.id === draft.provider)) {
    providerOptions.unshift(h('option', { value: draft.provider, selected: true }, `${draft.provider} (missing)`))
  }
  const id = h('input', {
    type: 'text', value: draft.id, placeholder: 'e.g. fast', 'aria-label': 'Route model id',
    'data-focus': 'route-id', ...(draft.editing ? { readonly: true } : {}),
    oninput: (e) => { draft.id = e.currentTarget.value },
  })
  const provider = h('select', {
    'aria-label': 'Target provider', 'data-focus': 'route-provider',
    onchange: (e) => { draft.provider = e.currentTarget.value; draft.model = ''; refresh() },
  }, providerOptions)
  const model = h('input', {
    type: 'text', value: draft.model, list: 'route-models', placeholder: 'target model id',
    'aria-label': 'Target model', 'data-focus': 'route-model',
    oninput: (e) => { draft.model = e.currentTarget.value },
  })
  const suggestions = h('datalist', { id: 'route-models' },
    models.filter((m) => m.provider === draft.provider && m.supported)
      .map((m) => h('option', { value: m.id }, m.name ?? m.id)))
  return h('form', {
    class: 'route-form',
    onsubmit: async (e) => {
      e.preventDefault()
      try {
        await postJson('/api/routes', { id: draft.id.trim(), provider: draft.provider, model: draft.model.trim() })
        state.notice = `Saved route ${draft.id.trim()}`
        state.routeDraft = null
      } catch (err) {
        state.notice = err.message
        setStatus(err.message, true)
        return
      }
      await refresh()
    },
  },
  h('label', {}, h('span', {}, 'Model id'), id),
  h('label', {}, h('span', {}, 'Provider'), provider),
  h('label', {}, h('span', {}, 'Model'), model),
  h('div', { class: 'actions' },
    h('button', { type: 'submit', class: 'btn primary', 'data-focus': 'route-save' }, draft.editing ? 'Save route' : 'Add route'),
    h('button', { type: 'button', class: 'btn quiet', 'data-focus': 'route-cancel', onclick: () => { state.routeDraft = null; refresh() } }, 'Cancel')),
  suggestions)
}

function routeTable(list) {
  return table([
    { label: 'Status', value: (r) => h('span', { class: 'actions' },
      led(r.served ? 'on' : 'off'),
      h('span', { class: r.served ? null : 'error-text' }, r.served ? 'served' : 'not served'),
      r.served || !r.reason ? null : h('span', { class: 'cell-meta' }, `· ${r.reason}`)) },
    { label: 'Model id', value: (r) => mono(r.id) },
    { label: 'Target', value: (r) => h('span', { class: 'cell-id' }, h('span', { class: 'muted' }, `${r.provider}/`), r.model) },
    { label: '', num: true, value: (r) => h('span', { class: 'actions' },
      h('button', {
        type: 'button', class: 'btn small quiet', 'aria-label': `Edit route ${r.id}`, 'data-focus': `route-edit-${r.id}`,
        onclick: () => { state.routeDraft = { id: r.id, provider: r.provider, model: r.model, editing: true }; refresh() },
      }, 'Edit'),
      h('button', {
        type: 'button', class: 'btn small quiet danger', 'aria-label': `Delete route ${r.id}`, 'data-focus': `route-delete-${r.id}`,
        onclick: async () => {
          if (globalThis.confirm && !globalThis.confirm(`Delete route "${r.id}"?`)) return
          try {
            await api(`/api/routes/${encodeURIComponent(r.id)}`, { method: 'DELETE' })
            state.notice = `Deleted route ${r.id}`
            if (state.routeDraft?.id === r.id) state.routeDraft = null
            await refresh()
          } catch (err) {
            state.notice = err.message
            setStatus(err.message, true)
          }
        },
      }, 'Delete')) },
  ], list)
}

async function routes() {
  const draft = state.routeDraft
  const [{ routes: list }, { providers }, targets] = await Promise.all([
    api('/api/routes'),
    api('/api/providers'),
    draft ? api(`/api/catalog?provider=${encodeURIComponent(draft.provider)}`) : Promise.resolve({ models: [] }),
  ])
  const body = list.length > 0
    ? panel(null, null, routeTable(list), { flush: true })
    : draft ? null : panel(null, null, empty('No routes yet', 'A route gives one provider model a shorter id that clients can ask for'), { flush: true })
  return [
    pageHead('Routes',
      'Custom model ids that forward to one provider model',
      h('button', {
        type: 'button', class: 'btn primary', disabled: providers.length === 0, 'data-focus': 'route-new',
        onclick: () => {
          state.routeDraft = { id: '', provider: providers[0]?.id ?? '', model: '', editing: false }
          refresh()
        },
      }, 'New route')),
    draft ? routeForm(providers, targets.models) : null,
    providers.length === 0 ? panel(null, null, empty('No providers configured', 'Add a provider before creating a route'), { flush: true }) : body,
  ]
}

// --- providers ---

/** Tick box that turns a whole provider off: its models vanish from /v1/models and the gateway. */
function providerToggle(p) {
  const box = h('input', { type: 'checkbox', 'aria-label': `Serve provider ${p.id}`, 'data-focus': `provider-${p.id}` })
  box.checked = !p.disabled
  box.addEventListener('change', async () => {
    box.disabled = true
    try {
      await postJson('/api/providers/disabled', { provider: p.id, disabled: !box.checked })
      state.notice = `${box.checked ? 'Serving' : 'Stopped serving'} provider ${p.id}`
      await refresh()
    } catch (err) {
      box.checked = !box.checked
      box.disabled = false
      state.notice = err.message
    }
  })
  return box
}

function windowRow(w) {
  const pct = Math.round(w.usedPercent)
  const figures = w.limit == null ? ''
    : w.unit === 'USD' ? `${fmtMoney(w.used)} / ${fmtMoney(w.limit)}`
    : `${fmtInt(Math.round(w.used))} / ${fmtInt(w.limit)}${w.unit ? ` ${w.unit.toLowerCase()}` : ''}`
  const note = [figures, w.exhausted ? 'limit reached' : '', fmtUntil(w.resetsAt)].filter(Boolean).join(' · ')
  return h('div', { class: `cap-row${w.exhausted ? ' full' : pct >= 80 ? ' high' : ''}` },
    h('div', { class: 'name' }, w.label),
    h('div', { class: 'pct' }, fmtPct(pct)),
    h('div', { class: 'track' }, h('i', { style: `width:${Math.min(100, Math.max(pct, 2))}%` })),
    note ? h('div', { class: 'note' }, note) : null)
}

function providerRow(p) {
  const a = p.account
  const serving = !p.disabled
  const kind = a ? (a.billing === 'subscription' ? a.plan ?? 'Subscription' : 'Pay as you go') : p.type
  const models = `${fmtInt(p.models)} ${p.models === 1 ? 'model' : 'models'}${p.unsupported ? ` · ${fmtInt(p.unsupported)} unsupported` : ''}`
  const overage = a?.overage

  return h('section', { class: `prov${p.disabled ? ' off' : ''}` },
    h('div', { class: 'prov-head' },
      led(!serving ? 'off' : p.accountError || p.lastError ? 'warn' : 'on'),
      h('span', { class: 'id' }, p.id),
      h('span', { class: 'kind' }, kind),
      h('span', { class: 'serve' },
        a?.manageUrl ? h('a', { href: a.manageUrl, target: '_blank', rel: 'noreferrer' }, 'Manage') : null,
        h('label', { class: 'check' }, providerToggle(p), 'Serve'))),
    a?.balances?.length
      ? h('div', { class: 'balances' }, a.balances.map((b) =>
        h('span', { class: 'balance' }, h('span', { class: 'label' }, b.label), h('span', { class: 'amount' }, fmtMoney(b.amount, b.currency)))))
      : null,
    a?.windows?.length ? h('div', { class: 'windows' }, a.windows.map(windowRow)) : null,
    overage ? h('p', { class: 'note' }, `Overage ${overage.enabled === undefined ? 'unknown' : overage.enabled ? 'on' : 'off'}${overage.used ? ` · ${fmtMoney(overage.used, overage.currency)} used` : ''}${overage.note ? ` · ${overage.note}` : ''}`) : null,
    !a && p.accountError ? h('p', { class: 'note error-text' }, p.accountError) : null,
    a && p.accountError ? h('p', { class: 'note error-text' }, `Last balance refresh failed: ${p.accountError}`) : null,
    p.lastError ? h('p', { class: 'note error-text' }, `Catalog refresh failed ${fmtAgo(p.lastErrorAt)}: ${p.lastError}`) : null,
    h('div', { class: 'foot' },
      h('span', {}, models),
      h('span', {}, a ? `updated ${fmtAgo(Date.parse(a.fetchedAt))}` : `refreshed ${fmtAgo(p.lastRefresh)}`),
      h('button', {
        type: 'button', class: 'btn small quiet', 'data-focus': `refresh-${p.id}`,
        onclick: (e) => refreshCatalog(p.id, e.currentTarget),
      }, 'Refresh models')))
}

async function providers() {
  const { providers: list } = await api('/api/providers')
  if (list.length === 0) {
    return [pageHead('Providers', 'No providers configured'),
      panel(null, null, empty('No providers configured', 'Add one under [providers.<id>] in config.toml, then restart the gateway'), { flush: true })]
  }
  const serving = list.filter((p) => !p.disabled).length
  return [
    pageHead('Providers',
      `${serving} of ${list.length} serving · ${fmtInt(list.reduce((n, p) => n + p.models, 0))} models in the catalogue`,
      h('button', {
        type: 'button', class: 'btn', 'data-focus': 'refresh-balances',
        onclick: async (e) => {
          const button = e.currentTarget
          button.disabled = true
          try {
            await post('/api/accounts/refresh')
            state.notice = 'Balances refreshed'
          } catch (err) {
            state.notice = err.message
          }
          await refresh()
        },
      }, 'Refresh balances')),
    h('div', { class: 'providers' }, list.map(providerRow)),
  ]
}

// --- storage ---

const dayLabel = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
const utcDay = () => new Date().toISOString().slice(0, 10)
const shortPath = (path) => path.replace(/^\/(?:Users|home)\/[^/]+/, '~')

async function storage() {
  const s = await api('/api/storage')
  const today = s.days.find((d) => d.day === utcDay())
  const share = (bytes) => (s.totalBytes ? (bytes / s.totalBytes) * 100 : 0)

  const files = s.files.length === 0
    ? empty('Nothing on disk yet', 'Call records appear here after the first request')
    : h('div', { class: 'rank' }, s.files.map((f) => {
      const pct = share(f.bytes)
      return h('div', { class: 'rank-row' },
        h('div', { class: 'name' }, f.name),
        h('div', { class: 'figure' }, fmtBytes(f.bytes)),
        h('div', { class: 'bar' }, h('i', { style: `width:${Math.max(pct, 0.5)}%` })),
        h('div', { class: 'note' }, `${pct < 1 ? pct.toFixed(2) : pct.toFixed(1)}% of ${fmtBytes(s.totalBytes)}`))
    }))

  const days = s.days.length === 0
    ? empty('No records yet', 'Each UTC day gets one JSONL file once calls arrive')
    : table([
      { label: 'Day', value: (d) => mono(d.day === utcDay() ? 'today' : dayLabel.format(new Date(`${d.day}T00:00:00Z`))) },
      { label: 'Calls', num: true, value: (d) => fmtInt(d.calls) },
      { label: 'Written', num: true, start: true, value: (d) => fmtBytes(d.bytes) },
      { label: 'Per call', num: true, value: (d) => fmtBytes(d.bytes / d.calls) },
      { label: 'vs prev', num: true, value: (d) => {
        // Today is half-written, so comparing it with a whole day would only ever look like a fall.
        const before = s.days[s.days.indexOf(d) + 1]
        if (d.day === utcDay() || !before?.bytes) return DASH
        const pct = ((d.bytes - before.bytes) / before.bytes) * 100
        return `${pct >= 0 ? '+' : '−'}${Math.abs(pct) < 10 ? Math.abs(pct).toFixed(1) : Math.round(Math.abs(pct))}%`
      } },
    ], s.days)

  const runway = s.volume.daysLeft == null
    ? 'no growth yet'
    : `≈ ${fmtInt(s.volume.daysLeft)} days at ${fmtBytes(s.bytesPerDay)}/day`

  return [
    pageHead('Storage', `${fmtBytes(s.totalBytes)} on disk · ${fmtInt(s.records)} call records`),
    h('section', { class: 'stats' },
      stat('On disk', fmtBytes(s.totalBytes), `across ${fmtInt(s.files.length)} files`),
      stat('Today', fmtBytes(today?.bytes ?? 0), `${fmtInt(today?.calls ?? 0)} calls · UTC day`),
      stat('Per call', fmtBytes(s.bytesPerCall), s.records ? `across ${fmtInt(s.records)} records` : 'no records yet'),
      stat('Free space', fmtBytes(s.volume.freeBytes), `${runway} · ${fmtBytes(s.volume.totalBytes)} volume`)),
    h('div', { class: 'dash' },
      panel('Written per day', `last ${fmtInt(s.days.length)} days · UTC`, days, { flush: true }),
      panel('On disk', `${shortPath(s.data)} · ${fmtInt(s.blobs.files)} blobs`, files)),
  ]
}

// --- routing and polling ---

const TABS = { overview, usage, calls: callsPage, models, routes, providers, storage }
const currentTab = () => (location.hash.slice(1) in TABS ? location.hash.slice(1) : 'overview')

function setStatus(text, error = false) {
  statusEl.textContent = text
  statusEl.classList.toggle('failed', error)
  healthEl.className = error ? 'led bad' : 'led on'
}

let pollTimer = null
let renderSeq = 0
let lastSig = null

async function refresh(fromPoll = false) {
  clearTimeout(pollTimer)
  const tab = currentTab()
  // Never rebuild a route form under the cursor; the next poll picks it up once focus leaves.
  if (fromPoll && tab === 'routes' && state.routeDraft && document.activeElement?.closest?.('.route-form')) {
    pollTimer = setTimeout(() => refresh(true), POLL_MS)
    return
  }
  const seq = ++renderSeq
  fetched = []
  try {
    const content = await TABS[tab]()
    if (seq !== renderSeq) return
    // A poll that changed nothing leaves the DOM alone, so focus, scroll and hover survive.
    const sig = `${tab}|${fetched.join('|')}`
    if (fromPoll && sig === lastSig) {
      setStatus(`live · ${new Date().toLocaleTimeString()}`)
    } else {
      lastSig = sig
      const focusKey = document.activeElement?.dataset?.focus
      main.replaceChildren(...[content].flat().filter(Boolean))
      if (focusKey) main.querySelector(`[data-focus="${CSS.escape(focusKey)}"]`)?.focus()
      if (tab === 'calls') {
        attachDrawer()
        markSelected()
      }
      setStatus(state.notice ?? `live · ${new Date().toLocaleTimeString()}`)
    }
  } catch (err) {
    if (seq !== renderSeq) return
    setStatus(err.message, true)
  }
  if (seq === renderSeq) pollTimer = setTimeout(() => refresh(true), POLL_MS)
}

function route() {
  const tab = currentTab()
  for (const a of document.querySelectorAll('.nav a')) {
    if (a.getAttribute('href') === `#${tab}`) a.setAttribute('aria-current', 'page')
    else a.removeAttribute('aria-current')
  }
  document.title = `infgate · ${tab[0].toUpperCase()}${tab.slice(1)}`
  state.notice = null
  lastSig = null
  main.replaceChildren()
  refresh()
}

endpointEl.textContent = `${location.origin}/v1`
endpointEl.addEventListener('click', async () => {
  const url = endpointEl.textContent
  try {
    await navigator.clipboard.writeText(url)
    endpointEl.textContent = 'copied'
    setTimeout(() => { endpointEl.textContent = url }, 1200)
  } catch {
    endpointEl.textContent = url
  }
})

addEventListener('hashchange', route)
route()
