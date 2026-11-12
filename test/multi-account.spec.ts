import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { parseConfig, paths } from '../src/config.ts'
import { startServer, type RunningServer } from '../src/server.ts'

let upstream: Server | undefined
let gateway: RunningServer | undefined
let home: string | undefined

afterEach(async () => {
  await gateway?.close()
  upstream?.closeAllConnections()
  upstream?.close()
  if (home) rmSync(home, { recursive: true, force: true })
})

it('runs two accounts of one provider type side by side, each with its own key', async () => {
  const seen: IncomingHttpHeaders[] = []
  upstream = createServer((req, res) => {
    seen.push(req.headers)
    res.setHeader('content-type', 'application/json')
    if (req.url === '/models') return res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }))
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }))
  })
  await new Promise<void>(resolve => upstream!.listen(0, '127.0.0.1', resolve))
  const baseURL = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`

  const config = parseConfig(`
port = 0
[providers.deepseek]
apiKey = "key-main"
baseURL = "${baseURL}"
[providers.deepseek-2]
type = "deepseek"
apiKey = "key-second"
baseURL = "${baseURL}"
`)
  expect(config.providers['deepseek-2']?.type).toBe('deepseek')

  home = mkdtempSync(join(tmpdir(), 'infgate-'))
  gateway = await startServer({ paths: paths({ INFGATE_HOME: home }), config })
  const post = (path: string, body: unknown) =>
    fetch(gateway!.url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  await post('/api/catalog/refresh', {})

  const models = (await (await fetch(gateway.url + '/v1/models')).json()) as { data: Array<{ id: string }> }
  expect(models.data.map(m => m.id).sort()).toEqual(['deepseek-2/deepseek-flash', 'deepseek/deepseek-flash'])

  seen.length = 0
  for (const model of ['deepseek/deepseek-flash', 'deepseek-2/deepseek-flash']) {
    expect((await post('/v1/chat/completions', { model, messages: [{ role: 'user', content: 'hi' }] })).status).toBe(200)
  }
  expect(seen.map(h => h.authorization)).toEqual(['Bearer key-main', 'Bearer key-second'])

  const stats = (await (await fetch(`${gateway.url}/api/stats?since=0`)).json()) as { rows: Array<{ provider: string }> }
  expect(stats.rows.map(r => r.provider).sort()).toEqual(['deepseek', 'deepseek-2'])
})
