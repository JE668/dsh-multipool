/**
 * Intercept layer for the AMD dashboard panel.
 *
 * Every model call DSH makes goes through the `llm/stream` waterfall: the
 * LlmRuntime that the agent loop and every plugin share is one instance per
 * fiber, and its stream() dispatches `llm/stream` before it reaches the
 * adapter. One `ctx.on('llm/stream', ...)` listener therefore sees every call
 * the host makes, with no inject declaration and no rewriting of `ctx.llm`
 * -- a property the host proxies behind `inject`, and one that mutating on a
 * single context would never reach the agent loop's context anyway.
 *
 * The listener is observational. It calls next() to reach the adapter, yields
 * the same chunks back untouched, and writes one MetricsEvent per AMD call.
 * Nothing is refused, delayed, or rerouted by default. The one short-circuit
 * is the opt-in budget gate (step 2, reject-on-budget-exhausted): when it is
 * on and the minute is full, the request is never sent, and the call ends in
 * a synthetic finish chunk shaped exactly like the adapter's own failure.
 *
 * What this file does NOT do:
 * - It does NOT rotate keys on 429.
 * - It does NOT switch accounts on migration kinds.
 * - It does NOT own credentials injection, key-status watching, or
 *   channel/serveOn. apply() does those; this layer only reads the shared
 *   `facts` object and writes back the two halves only it produces:
 *   the events window and the verdict on an account.
 * - It does NOT send a second request upstream. DSH already sends the request
 *   itself; an observer that also fetched would spend every AMD RPM twice,
 *   and the 429 curve it drew would be a curve about itself, not about the
 *   account. The success numbers come from the usage chunk and the failure
 *   numbers from the terminal finish chunk -- both of which the adapter
 *   already produced for this call.
 */

import {
  DEFAULT_AMD_POLICY,
  USAGE_POLL_FLOOR_MS,
  AccountGate,
  classifyAmdRateClass,
  createMetricsStore,
  createSystemClock,
  parseAmdError,
  type AmdVerdict,
  type AdmissionPolicy,
  type MetricsEvent,
  type MetricsStore,
  type ProviderId,
  type RateKind,
  type UsageResult,
  READING_MINUTES,
  READING_ROWS,
  rowsOf,
  trendOf,
  concurrencyOf,
  heatOf,
  accountAfterVerdict,
} from '@dsh-multipool/core'
import type { SourceHooks, SourceFacts } from './source.js'
import type { UsageAttempt } from './usage.js'
import { readAmdUsage, withProviderUsage, diagnoseAmd } from './usage.js'
import { AMD_KEY_REF_NAME } from './channel.js'
import type { KeyStatus } from './credentials.js'
import type { CredentialSeam, KeyState } from './key-store.js'


export interface InterceptOptions {
  readonly facts?: Parameters<typeof import('./source.js').channelSourceFrom>[0]
  readonly nowMs?: () => number
  /**
   * The admission policy the gate runs on. Defaults to DEFAULT_AMD_POLICY, which is
   * the same policy the rail prints when no config is stored. A stored config makes
   * the page's RPM and concurrency overrides authoritative for both the rail and the
   * gate, so the number the user sees and the number the gate enforces are one.
   */
  readonly policy?: AdmissionPolicy
  /**
   * Step 2 gate: when true, a `tryAcquire` that returns `ok: false` refuses the call
   * outright -- the adapter is never reached and the call ends in a synthetic 429
   * finish chunk. Defaults to false -- step 1 is read-only: the gate is consulted and
   * its budget observed, but nothing is refused, nothing is delayed, nothing changes
   * a routing decision.
   */
  readonly rejectOnBudgetExhausted?: boolean
  /**
   * The credential seam, read at request time. apply() owns the single credentials
   * injection in the fiber and hands its getter over here: two injections of one
   * service in one fiber are two claims the host must answer, and the only thing
   * that differs is a bookkeeping line nobody reads. Reading at request time (not
   * caching at construction) means the observer still sees a key that arrives
   * after this line ran. Without a getter the layer injects on its own -- which is
   * how a test that drives createIntercept() directly is expected to run it.
   */
  readonly seam?: () => CredentialSeam | undefined
  /**
   * D6: when an AMD call ends in an exhausted quota, drop one user-role notice
   * into the session that was sending it. Defaults to true; config.global.
   * quotaNotify carries the settings toggle. The notice goes to one session
   * that hit the wall -- not to every session in the app, which is why it rides
   * the agent/request-error waterfall (payload carries its own agent) instead
   * of a broadcast.
   */
  readonly quotaNotify?: boolean
}

export interface InterceptHandle {
  readonly disposer: () => void
  readonly gate: AccountGate
  readonly store: MetricsStore
  readonly hooks: SourceHooks
}

export interface InterceptContext {
  readonly effect: (callback: () => () => void) => () => void
  readonly inject?: (names: string[], callback: (child: { credentials?: CredentialSeam }) => void) => () => void
  /**
   * The host's event registration (ctx.on). It is one generic registration, shared with
   * the credentials watch -- so it is typed the way that seam types it, not the way one
   * consumer wants. The llm/stream waterfall is registered here, which is what makes the
   * observer live in the same fiber as the agent loop: the listener is removed with the
   * fiber, and no context ever sees a rewritten `llm.stream`.
   */
  readonly on?: (name: string, listener: (...args: readonly unknown[]) => void) => unknown
}

export interface InterceptStreamOptions {
  readonly provider: string
  readonly model: string
  readonly messages: unknown[]
  readonly signal?: AbortSignal
}

export function createIntercept(
  ctx: InterceptContext,
  options: InterceptOptions = {},
): InterceptHandle {
  const nowMs = options.nowMs ?? (() => createSystemClock().now())

  // 1) Admission gate - the same policy the rail prints. apply() derives it from the
  //    stored config, so a user-raised RPM override moves both halves together.
  const gate = new AccountGate(createSystemClock(), options.policy ?? DEFAULT_AMD_POLICY)

  // 2) Metrics store - 30 day window, rollups forever
  const store = createMetricsStore(createSystemClock())

  // 3) Seam wiring - only to name the account a recorded call belongs to. apply()
  //    owns credentials injection, key-status watching, and the write offer, and it
  //    hands its seam over here as a getter. Two injections of one service in one
  //    fiber are two claims the host must answer, and the only thing that differs
  //    is a bookkeeping line nobody reads. Read at request time (never cached at
  //    construction) so a key that arrives after this line still gets its name on
  //    the next recorded call. A caller without a getter injects on its own.
  const seamOf = options.seam
  let seam: CredentialSeam | undefined
  const currentSeam = (): CredentialSeam | undefined => (seamOf === undefined ? seam : seamOf())

  const keyDisposer = seamOf === undefined
    ? injectSeam(ctx, (s) => {
        seam = s
      })
    : () => undefined

  // 4) Facts object shared with apply() (not copied) so both read/write the same object
  const facts = (options.facts ?? {}) as {
    accounts: import('@dsh-multipool/core').Account[] | undefined
    events: MetricsEvent[] | undefined
    usage: Readonly<Partial<Record<ProviderId, UsageResult | null>>> | undefined
    activeSessions: number | undefined
    queued: number | undefined
    keyLayer: string | undefined
    reading?: 'unread' | 'read' | 'empty'
    /** Step 2 gate toggle: the settings section flips this; absent means off. */
    rejectOnBudgetExhausted?: boolean
  }

  // One write per call, from one place: the store keeps the history, and
  // facts.events is the window the panel folds. The two must age together, or
  // the trend line lies about the table beneath it.
  function record(event: MetricsEvent): void {
    store.append(event)
    store.prune(nowMs())
    facts.events = Array.from(store.events())
  }

  // A-19: apply the verdict to the account that produced the call. accountAfterVerdict
  // maps each RateClass to a distinct cooldownReason and, when the upstream said how
  // long, a coolUntil of now + Retry-After and nothing else.
  function coolAccount(rateKind: RateKind, retryAfterMs: number | null, keyFrame: KeyFrame | null): void {
    const accounts = facts.accounts
    if (accounts === undefined) return
    const alias = keyFrame === null ? 'unknown' : keyFrame.accountAlias
    const idx = accounts.findIndex((a) => a.accountAlias === alias)
    const target = idx >= 0 ? accounts[idx] : undefined
    if (target === undefined) return
    const verdict: Pick<AmdVerdict, 'rateClass' | 'retryAfterMs'> = { rateClass: rateKind, retryAfterMs }
    facts.accounts = [
      ...accounts.slice(0, idx),
      accountAfterVerdict(target, verdict as AmdVerdict, nowMs()),
      ...accounts.slice(idx + 1),
    ]
  }

  // The waterfall's value is the adapter's AsyncIterable<StreamChunk>, but the host
  // types the listener's payload as unknown. This is the one guard the reads go
  // through: a non-null object, cast once, and the rest of the file indexes a
  // record. No `any`, no double bridge -- the assertion is the guard.
  function asChunkLike(value: unknown): Record<string, unknown> | undefined {
    if (typeof value !== 'object' || value === null) return undefined
    return value as Record<string, unknown>
  }

  function asNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
  }

  // The shared seam types the registration return as `unknown` (it may also be
  // `true`, the "still registered" answer). Narrow to a disposer with one guard and
  // one direct assertion -- the same shape the chunk reads use, and not a double
  // bridge -- so the drop list stays a list of functions.
  function asDisposer(value: unknown): (() => void) | undefined {
    return typeof value === 'function' ? (value as () => void) : undefined
  }

  // The upstream body out of a flattened adapter error. The pi-ai adapter hands
  // the failure as one string that starts with the HTTP status; the body, when
  // the adapter kept one, follows the first `{`. With no brace there was no
  // body, and the parser says "unparsable" -- the one sentence that does not
  // invent a limiter.
  function failureBody(message: string): string {
    const first = message.indexOf('{')
    return first >= 0 ? message.slice(first) : message
  }

  function classifyUpstreamFailure(
    status: number,
    message: string,
    retryAfterMs: number | null,
  ): RateKind | null {
    const body = failureBody(message)
    return classifyAmdRateClass({ status, headers: {}, body }, parseAmdError(body), retryAfterMs)
  }

  function newRequestId(): string {
    return crypto.randomUUID?.() ?? Math.random().toString(36).slice(2)
  }

  // One AMD call, observed. The non-AMD half is decided by the caller, which
  // passes its own stream through and stays out of this generator entirely.
  async function* observeAmd(
    options: InterceptStreamOptions,
    next: () => AsyncIterable<unknown>,
  ): AsyncGenerator<unknown, void, unknown> {
    const keyFrame = await getKeyFromSeam(currentSeam())
    const reservation = gate.tryAcquire('chat')

    if (!reservation.ok && (facts.rejectOnBudgetExhausted ?? false)) {
      // Step 2 (opt-in): the minute is full, so the request never leaves. The
      // synthetic finish chunk is the shape the adapter itself would have
      // yielded, and the event keeps the panel's 429 curve honest -- a refusal
      // that only ever existed in this process must still show up in it.
      const now = nowMs()
      record({
        ts: now,
        providerId: 'amd',
        accountAlias: keyFrame === null ? 'unknown' : keyFrame.accountAlias,
        keyIdMasked: keyFrame === null ? '' : keyFrame.keyIdMasked,
        modelId: options.model,
        requestId: newRequestId(),
        status: 429,
        latencyMs: 0,
        attempt: 1,
        rateKind: 'rpm_key',
        queueWaitMs: 0,
        concurrencyAtSend: 1,
      })
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            message: 'AMD account RPM budget exhausted for this minute',
            code: 'RATE_LIMIT',
            status: 429,
            providerRetryAfterMs: reservation.waitMs,
          },
        },
      }
      return
    }

    const startMs = nowMs()
    let status = 0
    let rateKind: RateKind | null = null
    let retryAfterMs: number | null = null
    let promptTokens: number | undefined
    let completionTokens: number | undefined
    let cacheReadTokens: number | undefined
    let threw = false

    try {
      for await (const raw of next()) {
        yield raw
        const chunk = asChunkLike(raw)
        if (chunk === undefined) continue
        if (chunk.type === 'usage') {
          const usage = asChunkLike(chunk.usage)
          if (usage === undefined) continue
          const input = asNumber(usage.inputTokens)
          const output = asNumber(usage.outputTokens)
          if (input === undefined || output === undefined) continue
          const readBack = asNumber(usage.cacheReadTokens)
          const wroteBack = asNumber(usage.cacheWriteTokens)
          // The billed input is all three halves: the upstream counts cache reads and
          // writes against the same window, and a number that dropped them would
          // under-report the spend by exactly the hit rate.
          promptTokens = input + (readBack ?? 0) + (wroteBack ?? 0)
          completionTokens = output
          cacheReadTokens = readBack
        } else if (chunk.type === 'finish') {
          const reason = asChunkLike(chunk.reason)
          if (reason === undefined) continue
          if (reason.kind === 'error' || reason.kind === 'aborted') {
            const failure = asChunkLike(reason.failure)
            const message = typeof failure?.message === 'string' ? failure.message : ''
            status = asNumber(failure?.status) ?? 0
            retryAfterMs = asNumber(failure?.providerRetryAfterMs) ?? null
            rateKind = classifyUpstreamFailure(status, message, retryAfterMs)
            if (rateKind !== null) coolAccount(rateKind, retryAfterMs, keyFrame)
          } else {
            // stop / tool-calls / max-tokens: the adapter counted the call as answered.
            status = 200
          }
        }
      }
    } catch (error) {
      // The adapter's own failures arrive as a terminal finish chunk, so a throw that
      // reaches here is a consumer or middleware failure, not an AMD answer. Record
      // the call with the status it is worth -- 0, which neither the error counter
      // nor the 429 curve claims -- and let it keep propagating: the agent loop owns
      // the retry policy.
      threw = true
      throw error
    }

    record({
      ts: startMs,
      providerId: 'amd',
      accountAlias: keyFrame === null ? 'unknown' : keyFrame.accountAlias,
      keyIdMasked: keyFrame === null ? '' : keyFrame.keyIdMasked,
      modelId: options.model,
      requestId: newRequestId(),
      status: threw ? 0 : status,
      latencyMs: nowMs() - startMs,
      attempt: 1,
      ...(promptTokens === undefined ? {} : { promptTokens }),
      ...(completionTokens === undefined ? {} : { completionTokens }),
      ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
      ...(rateKind === null ? {} : { rateKind }),
      queueWaitMs: 0,
      concurrencyAtSend: 1,
    })
  }

  // 5) lastAttemptMs shared with apply()'s usage hook so polls inside the minute are carried,
  //    not refused.
  let lastAttemptMs: number | undefined

  // 6) Hooks that the channel uses - now they do real work
  const hooks: SourceHooks = {
    readFromSeam: () => readSeamNow(currentSeam(), facts, undefined),
    testUsage: (providerId: ProviderId) =>
      askUsage(providerId, currentSeam(), nowMs, () => lastAttemptMs, stamp => { lastAttemptMs = stamp }, facts, () => readSeamNow(currentSeam(), facts, undefined)),
    readUsage: (providerId: ProviderId) =>
      askUsage(providerId, currentSeam(), nowMs, () => lastAttemptMs, stamp => { lastAttemptMs = stamp }, facts, () => readSeamNow(currentSeam(), facts, undefined)),
    readDashboard: () => {
      const events = facts.events ?? []
      const now = nowMs()
      return {
        trend: trendOf(events, now, READING_MINUTES),
        rows: rowsOf(events, READING_ROWS),
        concurrency: concurrencyOf(events, now, READING_MINUTES),
        heat: heatOf(events, now, READING_MINUTES),
      }
    },
    diagnose: (providerId: ProviderId) =>
      diagnoseAmd({
        providerId,
        seam: currentSeam(),
        reference: AMD_KEY_REF_NAME,
        nowMs: nowMs(),
        lastAttemptMs,
      }),
  }

  // 7) Key-status watcher is owned by apply(); this layer only tears down the seam watcher
  const drops: Array<() => void> = [keyDisposer]

  // 8) The observer itself: registered on the llm/stream waterfall, removed with
  //    the fiber. Non-AMD calls pass through the exact iterable the adapter would
  //    have served -- same object, so a consumer that checks identity still sees the
  //    untouched stream.
  //
  // The registration returns a disposer, but the shared seam types it as `unknown`
  // (the credentials watch accepts `true` too). Narrow once here, the way that watch
  // does, and the drop list stays a list of functions.
  const on = ctx.on
  if (typeof on === 'function') {
    // The shared seam hands the listener an unknown[]; the waterfall always sends the
    // (options, next) pair. Narrow once, here, and let observeAmd see its own types. A
    // payload that is neither is not a request we can answer -- failing loudly beats
    // yielding an empty stream, which the caller would read as "the model said nothing".
    const listener = (...args: readonly unknown[]): AsyncIterable<unknown> => {
      const frame = asChunkLike(args[0])
      const next = typeof args[1] === 'function' ? (args[1] as () => AsyncIterable<unknown>) : undefined
      if (frame === undefined || next === undefined) {
        throw new TypeError('the llm/stream waterfall sent no (options, next) pair')
      }
      if (typeof frame.provider !== 'string' || frame.provider !== 'amd') return next()
      const model = typeof frame.model === 'string' ? frame.model : 'unknown'
      return observeAmd(
        {
          provider: frame.provider,
          model,
          messages: Array.isArray(frame.messages) ? frame.messages : [],
        },
        next,
      )
    }
    const forget = asDisposer(on('llm/stream', listener))
    if (forget !== undefined) drops.push(forget)

    // The quota-notice listener (D6): one more waterfall on the same seam, so it
    // is removed with the fiber too. Pure observation -- next() is always called
    // and its result returned untouched, because this plugin has no standing to
    // veto the loop's own retry policy. Only the two rate classes that burn
    // money speak up; a minute-level 429 is a fact the dashboard prints, not a
    // message to shove between a user and their model.
    const quotaNotify = options.quotaNotify !== false
    const lastNotified = new Map<string, number>()
    const isDailyQuota = (failure: Record<string, unknown>): boolean => {
      const status = asNumber(failure['status']) ?? 0
      const kind = classifyUpstreamFailure(
        status,
        typeof failure['message'] === 'string' ? failure['message'] : '',
        asNumber(failure['providerRetryAfterMs']) ?? null,
      )
      return kind === 'daily_quota'
    }
    const quotaListener = (...args: readonly unknown[]): unknown => {
      const next = typeof args[1] === 'function' ? (args[1] as () => unknown) : undefined
      if (next === undefined) {
        // The listener runs, but the waterfall handed it nothing to hand back.
        // There is no chain to veto and nothing to observe: fail loudly.
        throw new TypeError('the agent/request-error waterfall sent no next()')
      }
      const payload = asChunkLike(args[0])
      const agent = asChunkLike(payload?.['agent'])
      const failure = asChunkLike(payload?.['failure'])
      if (
        !quotaNotify ||
        agent === undefined ||
        failure === undefined ||
        payload?.['provider'] !== 'amd' ||
        !isDailyQuota(failure)
      ) {
        // Every path that does not deliver a notice still runs the chain: this
        // listener is an observer, and a waterfall that drops next() has vetoed
        // the loop's own retry policy for reasons that are not ours to give.
        return next()
      }
      const status = agent['status']
      const followup = typeof agent['followup'] === 'function' ? (agent['followup'] as (m: unknown) => void) : undefined
      const inject = typeof agent['inject'] === 'function' ? (agent['inject'] as (m: unknown) => void) : undefined
      if (status === undefined || (followup === undefined && inject === undefined)) return next()
      // One notice per session per ten minutes, kept in memory: the alternative
      // is a file the host never asked for, and the thing the notice is for (a
      // fresh quota) resets the memory anyway.
      const key = typeof agent['id'] === 'string' ? agent['id'] : 'unknown'
      const now = nowMs()
      const last = lastNotified.get(key) ?? 0
      if (now - last < 10 * 60_000) return next()
      lastNotified.set(key, now)
      // The sentence asserts only what the failure said. Which account, whether
      // a switch happened, how much the switch cost: none of that was in the
      // error, and the cross-provider failover is off by default, so none of it
      // may be printed either.
      const text =
        'dsh-multipool: The AMD daily quota has been used up (resets at 00:00 Beijing time), and requests are being rejected. You can check usage in the dashboard.'
      // The host builds its ids with a compiled-time brand; at runtime that is
      // an identity function, so a plain uuid string is the same object the
      // host's own createUserMessage would have produced.
      const message = {
        id: 'dsh-multipool-notice-' + newRequestId(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      }
      // followup wakes an idle driver (the notice gets read); inject queues for
      // the running one's next step boundary (the official dsh-tool-jobs
      // posture). A notice delivered to a dead agent is worse than no notice.
      if (status === 'running') {
        if (inject !== undefined) inject(message)
      } else if (followup !== undefined) {
        followup(message)
      }
      return next()
    }
    const forgetQuota = asDisposer(on('agent/request-error', quotaListener))
    if (forgetQuota !== undefined) drops.push(forgetQuota)
    drops.push(() => {
      lastNotified.clear()
    })
  }

  return {
    disposer: () => {
      for (const drop of drops.reverse()) drop()
    },
    gate,
    store,
    hooks,
  }
}

interface KeyFrame {
  readonly accountAlias: string
  readonly keyIdMasked: string
}

// Helper: inject seam from credentials service
function injectSeam(
  ctx: InterceptContext,
  onSeam: (seam: CredentialSeam | undefined) => void,
): () => void {
  const inject = ctx.inject
  if (typeof inject !== 'function') {
    onSeam(undefined)
    return () => undefined
  }
  try {
    return inject.call(ctx, ['credentials'], (child) => {
      onSeam(child.credentials)
    })
  } catch {
    onSeam(undefined)
    return () => undefined
  }
}

// Helper: the account a seam-held key belongs to, masked the way the rail prints it.
// The observer needs the alias and the mask for the event; it never needs the value,
// because DSH is the one who sends the request, and the secret has no business in
// this file at all.
async function getKeyFromSeam(seam: CredentialSeam | undefined): Promise<KeyFrame | null> {
  if (seam === undefined) return null
  const stored = await seam.resolve(AMD_KEY_REF_NAME)
  if (stored === undefined) return null
  const masked = stored.value.slice(0, 4) + '...' + stored.value.slice(-4)
  return { accountAlias: AMD_KEY_REF_NAME, keyIdMasked: masked }
}

// Helper: read seam now. Updates only the layer: facts.accounts belongs to the
// pool watch (watchPoolInto), and a usage ask that rebuilt the single-key pool
// here would race it on every poll.
async function readSeamNow(
  seam: CredentialSeam | undefined,
  facts: SourceFacts,
  onRead?: (status: KeyStatus) => void,
): Promise<boolean> {
  if (seam === undefined) return false
  const { readKeyStatus, AMD_KEY_REF } = await import('./credentials.js')
  const status = await readKeyStatus({ credentials: seam }, AMD_KEY_REF)
  if (status.kind !== 'read') return false
  if (accountFromStatus(status.state) === undefined && status.state.kind !== 'absent') return false
  facts.keyLayer = status.state.kind === 'configured' ? status.state.layer : undefined
  if (status.state.kind !== 'configured') return false
  if (onRead !== undefined) onRead(status)
  return true
}

// Helper: convert KeyState to Account[]
function accountFromStatus(state: KeyState): import('@dsh-multipool/core').Account[] | undefined {
  if (state.kind !== 'configured') return undefined
  return [{
    providerId: 'amd',
    accountAlias: 'AMD_API_KEY',
    keyIdMasked: 'AMD_API_KEY',
    enabled: true,
    limits: { rpmAccount: { value: 20, source: 'assume', ref: 'docs/02' }, dailyQuota: undefined, planTier: undefined },
    status: 'available',
    coolUntil: undefined,
    cooldownReason: undefined,
    lastSeenAt: undefined,
  }]
}

// Helper: ask usage
async function askUsage(
  providerId: ProviderId,
  seam: CredentialSeam | undefined,
  nowMs: () => number,
  lastAttemptMs: () => number | undefined,
  stamp: (atMs: number) => void,
  facts: SourceFacts,
  readFromSeam: () => Promise<boolean>,
): Promise<UsageAttempt> {
  const stale = lastAttemptMs()
  const insideFloor = stale !== undefined && nowMs() - stale < USAGE_POLL_FLOOR_MS
  let layer = facts?.keyLayer
  if (!insideFloor && seam !== undefined) {
    await readFromSeam()
    layer = facts?.keyLayer
  }
  const attempt = await readAmdUsage({
    providerId,
    seam,
    reference: 'AMD_API_KEY',
    nowMs: nowMs(),
    ...(lastAttemptMs() === undefined ? {} : { lastAttemptMs: lastAttemptMs() as number }),
    ...(facts?.usage?.[providerId] === undefined ? {} : { previous: facts?.usage?.[providerId] as UsageResult }),
    ...(layer === undefined ? {} : { layer }),
  })
  if (!attempt.tooSoon) stamp(attempt.atMs)
  if (facts !== undefined && attempt.usage !== null) {
    facts.usage = withProviderUsage(facts.usage, providerId, attempt.usage)
  }
  return attempt
}
