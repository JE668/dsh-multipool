import { describe, expect, it } from 'vitest'
import { createIntercept } from '../src/intercept.js'
import { AMD_KEY_REF_NAME } from '../src/channel.js'
import type { CredentialSeam } from '../src/key-store.js'
import { NOTHING_READ } from '../src/source.js'
import type { Account, MetricsEvent } from '@dsh-multipool/core'

/**
 * The llm/stream waterfall, exercised the way the host dispatches it: one listener,
 * called with (options, next), and the observable is whatever the listener returns.
 *
 * These tests drive createIntercept() directly rather than apply(), because the
 * handle gives back the two halves the panel reads: the gate and the store. The
 * assertions land where a user would see them -- the chunks the caller receives,
 * the account that cools, and the events the dashboard folds -- and in between
 * the only fact on the wire is "the adapter ran once, or not at all".
 */

const SEAM_KEY = 'rc-' + 'b'.repeat(32)

function makeSeam(): CredentialSeam {
  return {
    resolve: async (ref: string) => (ref === AMD_KEY_REF_NAME ? { value: SEAM_KEY, source: 'file' } : undefined),
    describe: async () => ({ configured: true, source: 'file', writable: true, masked: 'rc-....' }),
    set: async () => undefined,
    unset: async () => undefined,
  }
}

interface Armed {
  listeners: Array<(...args: readonly unknown[]) => unknown>
  all: Array<{ name: string; listener: (...args: readonly unknown[]) => unknown }>
  handle: ReturnType<typeof createIntercept>
  dispose: () => void
}

async function arm(options: Parameters<typeof createIntercept>[1] = {}): Promise<Armed> {
  const listeners: Array<(...args: readonly unknown[]) => unknown> = []
  const all: Array<{ name: string; listener: (...args: readonly unknown[]) => unknown }> = []
  const context = {
    effect: (callback: () => () => void): (() => void) => {
      callback()
      return () => undefined
    },
    inject: (names: string[], callback: (child: { credentials?: CredentialSeam }) => void): (() => void) => {
      for (const name of names) void name
      callback({ credentials: makeSeam() })
      return () => undefined
    },
    on: (name: string, listener: (...args: readonly unknown[]) => unknown): (() => void) => {
      all.push({ name, listener })
      if (name === 'llm/stream') listeners.push(listener)
      const cell = all[all.length - 1]
      if (cell === undefined) return () => undefined
      return () => {
        const idx = all.indexOf(cell)
        if (idx >= 0) all.splice(idx, 1)
        const lidx = listeners.indexOf(listener)
        if (lidx >= 0) listeners.splice(lidx, 1)
      }
    },
  }
  const handle = createIntercept(context, options)
  return {
    listeners,
    all,
    handle,
    dispose: () => {
      handle.disposer()
      expect(listeners).toHaveLength(0)
      expect(all).toHaveLength(0)
    },
  }
}

function amdOptions(): Record<string, unknown> {
  return { provider: 'amd', model: 'kimi-k2-0711', messages: [] }
}

async function run(armed: Armed, options: Record<string, unknown>, next: () => AsyncIterable<unknown>): Promise<unknown[]> {
  expect(armed.listeners).toHaveLength(1)
  const listener = armed.listeners[0]
  if (listener === undefined) throw new Error('the waterfall registered no listener')
  const seen: unknown[] = []
  for await (const chunk of listener(options, next) as AsyncIterable<unknown>) seen.push(chunk)
  return seen
}

function eventsOf(armed: Armed): readonly MetricsEvent[] {
  return armed.handle.store.events()
}

const AMD_ACCOUNT: Account = {
  providerId: 'amd',
  accountAlias: AMD_KEY_REF_NAME,
  keyIdMasked: 'rc-bb...',
  enabled: true,
  limits: {},
  status: 'available',
}

describe('the llm/stream observer records AMD calls without sending a second request', () => {
  it('passes the usage and the finish through, and files one answered event', async () => {
    const armed = await arm()
    const seen = await run(
      armed,
      amdOptions(),
      () => (async function* () {
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 3, cacheReadTokens: 5 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })(),
    )
    // Every chunk the adapter produced reached the caller, in order, untouched:
    // the observer copies nothing forward, it only reads what it is handed.
    expect(seen).toHaveLength(2)
    expect((seen[0] as { type: string }).type).toBe('usage')
    expect((seen[1] as { type: string }).type).toBe('finish')

    const events = eventsOf(armed)
    expect(events).toHaveLength(1)
    const event = events[0]
    expect(event).toBeDefined()
    if (event === undefined) return
    // 200 is the only answer the stop finish chunk is worth.
    expect(event.status).toBe(200)
    expect(event.rateKind).toBeUndefined()
    // The billed input is all three halves of the usage chunk: dropping the cache
    // read would under-report the spend by exactly the hit rate.
    expect(event.promptTokens).toBe(15)
    expect(event.completionTokens).toBe(3)
    expect(event.cacheReadTokens).toBe(5)
    expect(event.providerId).toBe('amd')
    expect(event.accountAlias).toBe(AMD_KEY_REF_NAME)
    // The mask rides out; the key never does.
    expect(event.keyIdMasked).toBe(SEAM_KEY.slice(0, 4) + '...' + SEAM_KEY.slice(-4))
    expect(JSON.stringify(events)).not.toContain(SEAM_KEY)
    armed.dispose()
  })

  it('reads a 429 off the terminal finish chunk, classifies the limiter, and cools the account', async () => {
    // The body is what the pi-ai adapter leaves in the failure message: a leading
    // HTTP status, then the body. The limiter is read from the body, not from the
    // status -- which is why the test body carries the code, not the number.
    const body = '{"detail":{"error":{"code":"ip_rate_limit_exceeded","message":"the IP is rate limited for 60 seconds"}}}'
    // The observer reassigns `accounts` on the very object it was handed, so the
    // test keeps that reference and reads the cooled account off it afterwards.
    const facts = { ...NOTHING_READ, accounts: [AMD_ACCOUNT] }
    const armed = await arm({ facts })
    const seen = await run(
      armed,
      amdOptions(),
      () => (async function* () {
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              message: '429 ' + body,
              code: 'ip_rate_limit_exceeded',
              status: 429,
              providerRetryAfterMs: 60_000,
            },
          },
        }
      })(),
    )
    expect(seen).toHaveLength(1)

    // The limiter is the whole egress IP, so the account that sent the call is the
    // one that cools, and the reason says which kind of cooling it is in.
    const account = facts.accounts?.[0]
    expect(account?.status).toBe('rate_limited')
    expect(account?.cooldownReason).toBe('rpm_ip')

    const events = eventsOf(armed)
    expect(events).toHaveLength(1)
    const event = events[0]
    expect(event).toBeDefined()
    if (event === undefined) return
    expect(event.status).toBe(429)
    expect(event.rateKind).toBe('rpm_ip')
    armed.dispose()
  })

  it('refuses the call before the adapter when the minute is full and the opt-in is on', async () => {
    // Eleven admits are what the shipped policy allows (min(20,30) * 0.85 / 1.5),
    // so eleven successful acquires fill the minute and the twelfth is refused
    // before the adapter exists. The refusal is a finish chunk of the adapter's
    // own shape, and the event keeps the 429 curve honest: a refusal that only
    // ever existed in this process still shows up in it.
    let nextCalled = 0
    const armed = await arm({ facts: { ...NOTHING_READ, rejectOnBudgetExhausted: true } })
    for (let i = 0; i < 11; i += 1) armed.handle.gate.tryAcquire('chat')
    const seen = await run(
      armed,
      amdOptions(),
      () => {
        nextCalled += 1
        return (async function* () {
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    )
    expect(nextCalled).toBe(0)
    expect(seen).toHaveLength(1)
    const finish = seen[0] as { type: string; reason: { kind: string; failure: { status: number; message: string } } }
    expect(finish.type).toBe('finish')
    expect(finish.reason.kind).toBe('error')
    expect(finish.reason.failure.status).toBe(429)
    expect(finish.reason.failure.message).toBe('AMD account RPM budget exhausted for this minute')

    const events = eventsOf(armed)
    expect(events).toHaveLength(1)
    const event = events[0]
    expect(event).toBeDefined()
    if (event === undefined) return
    expect(event.status).toBe(429)
    expect(event.rateKind).toBe('rpm_key')
    armed.dispose()
  })

  it('lets the request through when the budget is full and the opt-in is off', async () => {
    // Step 1 is read-only: the gate is consulted and its fullness seen, and that is
    // all it is allowed to do. A full minute is a fact the dashboard may print, not
    // a reason to hold a request that was asked to be sent.
    const armed = await arm({})
    for (let i = 0; i < 11; i += 1) armed.handle.gate.tryAcquire('chat')
    const seen = await run(
      armed,
      amdOptions(),
      () => (async function* () {
        yield { type: 'finish', reason: { kind: 'stop' } }
      })(),
    )
    expect(seen).toHaveLength(1)
    expect((seen[0] as { type: string }).type).toBe('finish')
    armed.dispose()
  })

  it('passes every other provider through the exact iterable the adapter would serve', async () => {
    const armed = await arm()
    const marker = { type: 'text', text: 'not amd' }
    const seen = await run(armed, { provider: 'senseNova', model: 'whatever', messages: [] }, () => (async function* () {
      yield marker
    })())
    // Same object, not a copy: an identity check downstream still sees the stream
    // the adapter handed over, and nothing was recorded about a call this plugin
    // does not own.
    expect(seen).toHaveLength(1)
    expect(seen[0]).toBe(marker)
    expect(eventsOf(armed)).toHaveLength(0)
    armed.dispose()
  })
})

describe('the quota notice lands in the session that hit the wall', () => {
  const quotaBody =
    '429 {"detail":{"error":{"message":"Daily usage limit exceeded for this API key","code":"daily_quota_exceeded"}}}'

  function quotaListener(armed: Armed): (...args: readonly unknown[]) => unknown {
    const hit = armed.all.find(entry => entry.name === 'agent/request-error')
    expect(hit?.listener).toBeDefined()
    return hit?.listener ?? (() => undefined)
  }

  function agentOf(agentId: string, status: 'idle' | 'running'): {
    calls: unknown[]
    agent: Record<string, unknown>
  } {
    const calls: unknown[] = []
    return {
      calls,
      agent: {
        id: agentId,
        status,
        followup: (message: unknown) => {
          calls.push(['followup', message])
        },
        inject: (message: unknown) => {
          calls.push(['inject', message])
        },
      },
    }
  }

  function payload(agent: Record<string, unknown>, provider = 'amd', message = quotaBody): Record<string, unknown> {
    return {
      turn: 1,
      step: 1,
      provider,
      agent,
      failure: { message, code: 'daily_quota_exceeded', status: 429 },
    }
  }

  function chain(armed: Armed, agent: Record<string, unknown>, provider = 'amd', message = quotaBody): { nextCalled: number; result: unknown } {
    let nextCalled = 0
    const result = quotaListener(armed)(payload(agent, provider, message), () => {
      nextCalled += 1
      return 'chain-result'
    })
    return { nextCalled, result }
  }

  it('delivers one user-role notice to an idle session when the daily quota is exhausted', async () => {
    const armed = await arm()
    const { calls, agent } = agentOf('agent-1', 'idle')
    const result = quotaListener(armed)(payload(agent), () => 'chain-result')
    expect(result).toBe('chain-result')
    expect(calls).toHaveLength(1)
    const [channel, message] = calls[0] as [string, { id: string; role: string; content: Array<{ type: string; text: string }>; source: { kind: string } }]
    expect(channel).toBe('followup')
    expect(message.id).toMatch(/^dsh-multipool-notice-/)
    expect(message.role).toBe('user')
    expect(message.source.kind).toBe('user')
    expect(message.content[0]?.type).toBe('text')
    // The sentence says what the failure said: the quota is gone, and when it
    // comes back. It does not say which account, or that anything was switched.
    expect(message.content[0]?.text).toContain('dsh-multipool:')
    expect(message.content[0]?.text).not.toContain('switched')
    armed.dispose()
  })

  it('queues the notice for a running session at its next step, not as a wake', async () => {
    const armed = await arm()
    const { calls, agent } = agentOf('agent-2', 'running')
    quotaListener(armed)(payload(agent), () => 'chain-result')
    expect(calls).toHaveLength(1)
    expect((calls[0] as readonly unknown[] | undefined)?.[0]).toBe('inject')
    armed.dispose()
  })

  it('speaks once per session per ten minutes, no matter how many 429s arrive', async () => {
    const armed = await arm()
    const { calls, agent } = agentOf('agent-3', 'idle')
    const listener = quotaListener(armed)
    listener(payload(agent), () => undefined)
    listener(payload(agent), () => undefined)
    listener(payload(agent), () => undefined)
    expect(calls).toHaveLength(1)
    armed.dispose()
  })

  it('stays silent on the minute-level limiters, but still runs the retry chain behind it', async () => {
    const armed = await arm()
    const { calls, agent } = agentOf('agent-4', 'idle')
    const ip = '429 {"detail":{"error":{"message":"the IP is rate limited for 60 seconds","code":"ip_rate_limit_exceeded"}}}'
    const out = chain(armed, agent, 'amd', ip)
    expect(calls).toHaveLength(0)
    // A listener that returns next() is a passenger. The dsh-llm-retry policy
    // downstream of this plugin must still get its say on a minute-level 429.
    expect(out.nextCalled).toBe(1)
    expect(out.result).toBe('chain-result')
    armed.dispose()
  })

  it('delivers the notice AND runs the chain: observation and veto are separate powers', async () => {
    const armed = await arm()
    const { calls, agent } = agentOf('agent-4b', 'idle')
    const out = chain(armed, agent)
    expect(calls).toHaveLength(1)
    expect(out.nextCalled).toBe(1)
    expect(out.result).toBe('chain-result')
    armed.dispose()
  })

  it('stays silent for providers this plugin does not own', async () => {
    const armed = await arm()
    const { calls, agent } = agentOf('agent-5', 'idle')
    quotaListener(armed)(payload(agent, 'senseNova'), () => 'chain-result')
    expect(calls).toHaveLength(0)
    armed.dispose()
  })

  it('obeys the toggle: quotaNotify false is no notice, and the chain still runs', async () => {
    const armed = await arm({ quotaNotify: false })
    const { calls, agent } = agentOf('agent-6', 'idle')
    const out = chain(armed, agent)
    expect(calls).toHaveLength(0)
    // The toggle mutes this plugin. It must not reach through and mute the
    // retry policy that registered behind it -- returning undefined without
    // next() would have done exactly that, and is the bug this assertion guards.
    expect(out.nextCalled).toBe(1)
    expect(out.result).toBe('chain-result')
    armed.dispose()
  })
})
