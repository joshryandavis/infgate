import { describe, expect, it } from 'vitest'
import { mapDeepseekBalance } from '../src/providers/deepseek.ts'
import { mapOpencodeConsole, mapOpencodeGoUsage } from '../src/providers/opencode.ts'
import { mapOpenrouterAccount } from '../src/providers/openrouter.ts'

const now = new Date('2026-11-08T22:00:00Z')

describe('account mapping', () => {
  it('DeepSeek: prepaid balance, pay as you go', () => {
    const raw = { is_available: true, balance_infos: [{ currency: 'USD', total_balance: '7.22', granted_balance: '0.00', topped_up_balance: '7.22' }] }
    expect(mapDeepseekBalance(raw, now)).toMatchObject({
      billing: 'usage',
      balances: [{ label: 'Balance', amount: 7.22, currency: 'USD' }],
      windows: [],
    })
  })

  it('OpenRouter: remaining credits plus a key spend limit window', () => {
    const credits = { data: { total_credits: 40, total_usage: 39.620888201 } }
    const key = { data: { limit: 10, limit_remaining: 7.5, limit_reset: 'monthly', usage: 2.5 } }
    const account = mapOpenrouterAccount(credits, key, now)
    expect(account.balances).toEqual([{ label: 'Credits', amount: 0.379112, currency: 'USD' }])
    expect(account.windows).toEqual([
      { id: 'key-limit', label: 'Key limit (monthly)', usedPercent: 25, used: 2.5, limit: 10, unit: 'USD', exhausted: false },
    ])
    expect(mapOpenrouterAccount(credits, { data: { limit: null } }, now).windows).toEqual([])
  })

  it('OpenCode Go: three subscription windows, rate-limited ones exhausted', () => {
    const raw = {
      usage: {
        rolling: { status: 'ok', percent: 0, resetsAt: '2026-11-09T02:52:49.923Z' },
        weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-11-09T00:00:00.000Z' },
        monthly: { status: 'ok', percent: 79, resetsAt: '2026-11-30T21:17:20.000Z' },
      },
    }
    const account = mapOpencodeGoUsage(raw, now)
    expect(account.billing).toBe('subscription')
    expect(account.windows.map(w => [w.id, w.usedPercent, w.exhausted])).toEqual([
      ['rolling', 0, false],
      ['weekly', 100, true],
      ['monthly', 79, false],
    ])
    expect(account.overage?.enabled).toBeUndefined()
  })
})

describe('OpenCode console', () => {
  // Captured from /console/api/go/status and /console/api/billing/status (ids removed).
  const go = {
    product: 'go-plus',
    useBalance: true,
    cancelAtPeriodEnd: true,
    access: {
      endsAt: '2026-11-30T21:17:20.000Z',
      meters: {
        fiveHour: { startsAt: null, resetsAt: null, limitMicroCents: '4800000000', usedMicroCents: '0' },
        week: { resetsAt: '2026-11-09T00:00:00.000Z', limitMicroCents: '12000000000', usedMicroCents: '12000000000' },
        month: { resetsAt: null, limitMicroCents: '24000000000', usedMicroCents: '18992658886' },
      },
    },
  }
  const billing = { billingMode: 'prepaid', mode: 'pay-as-you-go', balanceMicroCents: '606508844' }

  it('maps Go meters in dollars, the Zen balance and the use-balance setting', () => {
    const account = mapOpencodeConsole(go, billing, now)
    expect(account).toMatchObject({
      billing: 'subscription',
      plan: 'OpenCode Go+ (ends 2026-11-30)',
      balances: [{ label: 'Zen balance', amount: 6.06508844, currency: 'USD' }],
      overage: { enabled: true, currency: 'USD' },
    })
    expect(account.windows.map(w => [w.id, Math.round(w.usedPercent), w.used, w.limit, w.exhausted, w.resetsAt ?? null])).toEqual([
      ['rolling', 0, 0, 48, false, null],
      ['weekly', 100, 120, 120, true, '2026-11-09T00:00:00.000Z'],
      ['monthly', 79, 189.92658886, 240, false, '2026-11-30T21:17:20.000Z'],
    ])
  })

  it('is pay as you go with only the balance when there is no Go subscription', () => {
    expect(mapOpencodeConsole(null, billing, now)).toMatchObject({ billing: 'usage', windows: [], balances: [{ amount: 6.06508844 }] })
    expect(mapOpencodeConsole({ access: null }, billing, now).overage).toBeUndefined()
  })
})

