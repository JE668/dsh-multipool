import { describe, expect, it } from 'vitest'
import {
  AGNES_PLANS,
  accountRefOf,
  defaultMultipoolConfig,
  mergeMultipoolConfig,
  nextAccountRef,
  policyFromConfig,
  providerIdOfRef,
  validateMultipoolConfig,
  validateProviderKey,
  type SettingsRejection,
} from '../src/settings.js'

describe('mergeMultipoolConfig is total: any stored document answers a complete config', () => {
  it('accepts nothing and answers every default', () => {
    const cfg = mergeMultipoolConfig(undefined)
    const d = defaultMultipoolConfig()
    expect(cfg).toEqual(d)
  })

  it('accepts a wrong-typed document instead of throwing', () => {
    const cfg = mergeMultipoolConfig({
      global: 'nope',
      dashboard: [1, 2],
      dsh: null,
      providers: { amd: { rpmAccount: 'twenty' }, nim: 'x' },
      accounts: 'not-an-array',
    })
    expect(cfg.global).toEqual(defaultMultipoolConfig().global)
    expect(cfg.dashboard).toEqual(defaultMultipoolConfig().dashboard)
    expect(cfg.dsh).toEqual(defaultMultipoolConfig().dsh)
    expect(cfg.providers.amd.rpmAccount).toBe(20)
    expect(cfg.accounts).toEqual([])
  })

  it('keeps a valid hand-edit and drops an unknown key beside it', () => {
    const cfg = mergeMultipoolConfig({
      global: { maxWaitMs: 45_000, bogusField: true },
      dashboard: { autoRefreshMs: 10_000 },
    })
    expect(cfg.global.maxWaitMs).toBe(45_000)
    expect(cfg.global.stickyEnabled).toBe(true)
    expect(cfg.dashboard.autoRefreshMs).toBe(10_000)
    expect(cfg.dashboard.retentionDays).toBe(30)
  })

  it('clamps out-of-range numbers to the documented envelope instead of trusting them', () => {
    const cfg = mergeMultipoolConfig({
      global: { tStickyIdleMs: -5, maxAttempts: 0, jitter: 4, assumedExternalClients: 0.2 },
      dashboard: { autoRefreshMs: 50, retentionDays: 9000, mode: 'sideways' },
      dsh: { port: 999_999 },
    })
    expect(cfg.global.tStickyIdleMs).toBe(0)
    expect(cfg.global.maxAttempts).toBe(1)
    expect(cfg.global.jitter).toBe(1)
    expect(cfg.global.assumedExternalClients).toBe(1)
    expect(cfg.dashboard.autoRefreshMs).toBe(1_000)
    expect(cfg.dashboard.retentionDays).toBe(365)
    expect(cfg.dashboard.mode).toBe('page')
    expect(cfg.dsh.port).toBe(65_535)
  })

  it('accepts the one dashboard mode that is not the default', () => {
    expect(mergeMultipoolConfig({ dashboard: { mode: 'overlay' } }).dashboard.mode).toBe('overlay')
  })
})

describe('mergeMultipoolConfig accounts: the row that survives is one the scheduler can use', () => {
  const good = { ref: 'NIM_API_KEY_1', alias: 'nim-free', provider: 'nim' }

  it('keeps a well-formed row', () => {
    expect(mergeMultipoolConfig({ accounts: [good] })).toEqual({
      ...defaultMultipoolConfig(),
      accounts: [good],
    })
  })

  it('drops rows with an empty ref, alias, or unknown provider', () => {
    const cfg = mergeMultipoolConfig({
      accounts: [
        { ref: '', alias: 'a', provider: 'nim' },
        { ref: 'NIM_API_KEY_2', alias: '', provider: 'nim' },
        { ref: 'NIM_API_KEY_3', alias: 'b', provider: 'openai' },
      ],
    })
    expect(cfg.accounts).toEqual([])
  })

  it('drops a ref that is not a seam name, and a duplicate ref', () => {
    const cfg = mergeMultipoolConfig({
      accounts: [
        { ref: 'has space', alias: 'a', provider: 'nim' },
        { ref: 'NIM_API_KEY_1', alias: 'first', provider: 'nim' },
        { ref: 'NIM_API_KEY_1', alias: 'second', provider: 'nim' },
      ],
    })
    expect(cfg.accounts).toEqual([{ ref: 'NIM_API_KEY_1', alias: 'first', provider: 'nim' }])
  })
})

describe('validateMultipoolConfig runs the C-01 gate with the published bounds', () => {
  /** Build a config from a partial document; the config is immutable, so tests patch by rebuilding. */
  const patched = (document: unknown) => mergeMultipoolConfig(document)

  it('is clean on the defaults', () => {
    expect(validateMultipoolConfig(defaultMultipoolConfig())).toEqual([])
  })

  it('refuses rpmAccount 21 against the account limit of 20', () => {
    const r = validateMultipoolConfig(patched({ providers: { amd: { rpmAccount: 21 } } }))
    expect(r).toHaveLength(1)
    const first = r[0]
    if (first === undefined) throw new Error('expected one rejection')
    expect(first.field).toBe('providers.amd.rpmAccount')
    expect(first.message).toContain('20')
    expect(first.bound).toBe(20)
    expect(first.citation?.doc).toContain('02-CONSTRAINTS')
  })

  it('refuses concurrency 9 against the per-key limit of 8', () => {
    const r = validateMultipoolConfig(patched({ providers: { amd: { concurrency: 9 } } }))
    expect(r).toHaveLength(1)
    const first = r[0]
    if (first === undefined) throw new Error('expected one rejection')
    expect(first.field).toBe('providers.amd.concurrency')
    expect(first.bound).toBe(8)
  })

  it('refuses a SenseNova budget above the adapter hard cap of 30', () => {
    const r = validateMultipoolConfig(patched({ providers: { sensenova: { initialRpmBudget: 31 } } }))
    expect(r).toHaveLength(1)
    const first = r[0]
    if (first === undefined) throw new Error('expected one rejection')
    expect(first.field).toBe('providers.sensenova.initialRpmBudget')
  })

  it('collects every problem at once, not the first one', () => {
    const r = validateMultipoolConfig(
      patched({
        providers: {
          amd: { rpmAccount: 25, concurrency: 9 },
          sensenova: { initialRpmBudget: 40 },
        },
      }),
    )
    expect(r.map((x) => x.field).sort()).toEqual([
      'providers.amd.concurrency',
      'providers.amd.rpmAccount',
      'providers.sensenova.initialRpmBudget',
    ])
  })

  it('flags two accounts of one provider that share an alias', () => {
    const r = validateMultipoolConfig(
      patched({
        accounts: [
          { ref: 'AMD_API_KEY', alias: 'home', provider: 'amd' },
          { ref: 'AMD_API_KEY_1', alias: 'home', provider: 'amd' },
        ],
      }),
    )
    expect(r).toHaveLength(1)
    const first = r[0]
    if (first === undefined) throw new Error('expected one rejection')
    expect(first.reason).toBe('duplicate alias')
  })
})

describe('validateProviderKey: the grammar is per provider, and only AMD and Google refuse', () => {
  it('amd: rc- passes, sk- and non-rc- are C-02 refusals', () => {
    expect(validateProviderKey('amd', 'rc-' + 'b'.repeat(32)).ok).toBe(true)
    const sk = validateProviderKey('amd', 'sk-' + 'b'.repeat(32))
    expect(sk.ok).toBe(false)
    if (sk.ok) throw new Error('unreachable')
    expect(sk.rejection.rule).toBe('C-02')
    expect(validateProviderKey('amd', 'AIza' + 'b'.repeat(35)).ok).toBe(false)
  })

  it('google: AIza plus exactly 35 base64url characters, no dash', () => {
    expect(validateProviderKey('google', 'AIza' + 'A'.repeat(35)).ok).toBe(true)
    expect(validateProviderKey('google', 'AIza-' + 'A'.repeat(35)).ok).toBe(false)
    expect(validateProviderKey('google', 'AIza' + 'A'.repeat(34)).ok).toBe(false)
    expect(validateProviderKey('google', 'AIza' + 'A'.repeat(36)).ok).toBe(false)
    expect(validateProviderKey('google', 'AIza' + 'A'.repeat(32) + '+/').ok).toBe(false)
  })

  it('nim: no grammar is published, so cpk- warns and nothing refuses', () => {
    const cpk = validateProviderKey('nim', 'cpk-' + 'b'.repeat(20))
    expect(cpk.ok).toBe(true)
    if (cpk.ok) expect(cpk.warning).toContain('cpk-')
    expect(validateProviderKey('nim', 'sk-' + 'b'.repeat(20)).ok).toBe(true)
  })

  it('sensenova and agnes: non-empty is the whole check', () => {
    expect(validateProviderKey('sensenova', 'sn-abc').ok).toBe(true)
    expect(validateProviderKey('agnes', 'ag-abc').ok).toBe(true)
    expect(validateProviderKey('agnes', '   ').ok).toBe(false)
  })
})

describe('account refs: the first account keeps the historical seam name', () => {
  it('index 0 is the bare name, the rest append the 1-based index', () => {
    expect(accountRefOf('amd', 0)).toBe('AMD_API_KEY')
    expect(accountRefOf('amd', 1)).toBe('AMD_API_KEY_1')
    expect(accountRefOf('nim', 3)).toBe('NIM_API_KEY_3')
  })

  it('the next ref skips every index a stored account already claims', () => {
    expect(nextAccountRef('amd', [{ ref: 'AMD_API_KEY_1', alias: 'b', provider: 'amd' }])).toBe('AMD_API_KEY_2')
    expect(
      nextAccountRef('amd', [
        { ref: 'AMD_API_KEY_1', alias: 'b', provider: 'amd' },
        { ref: 'AMD_API_KEY_2', alias: 'c', provider: 'amd' },
      ]),
    ).toBe('AMD_API_KEY_3')
  })

  it('never hands out the main reference: a first amd account is AMD_API_KEY_1', () => {
    // The legacy save command writes AMD_API_KEY, the main key. An add-account that
    // allocated index 0 would give a second account the reference the main key
    // already answers to, and the pool would read one seam value under two names.
    expect(nextAccountRef('amd', [])).toBe('AMD_API_KEY_1')
    expect(nextAccountRef('nim', [])).toBe('NIM_API_KEY')
  })

  it('an account of another provider does not take the slot', () => {
    expect(nextAccountRef('nim', [{ ref: 'NIM_API_KEY', alias: 'a', provider: 'nim' }])).toBe('NIM_API_KEY_1')
    expect(nextAccountRef('nim', [{ ref: 'AMD_API_KEY', alias: 'a', provider: 'amd' }])).toBe('NIM_API_KEY')
  })
})

describe('policyFromConfig: the config is the policy, the margin is not', () => {
  it('carries the AMD overrides and the global numbers, keeps the 0.85 factor', () => {
    const c = mergeMultipoolConfig({
      providers: { amd: { rpmAccount: 15, rpmKey: 25 } },
      global: { assumedExternalClients: 2, maxWaitMs: 30_000, migrationBias: { amd: 2.0 }, tStickyIdleMs: 20 * 60_000 },
    })
    const p = policyFromConfig(c)
    expect(p.rpmAccount).toBe(15)
    expect(p.rpmKey).toBe(25)
    expect(p.assumedExternalClients).toBe(2)
    expect(p.maxWaitMs).toBe(30_000)
    expect(p.migrationBias).toBe(2.0)
    expect(p.tStickyIdleMs).toBe(20 * 60_000)
    expect(p.conservativeFactor).toBe(0.85)
  })

  it('falls back to the AMD bias of 3.0 when the config names none', () => {
    expect(policyFromConfig(defaultMultipoolConfig()).migrationBias).toBe(3.0)
  })
})

describe('the Agnes plan list is the closed set the form offers', () => {
  it('has exactly the five documented tiers, free first', () => {
    expect(AGNES_PLANS).toEqual(['free', 'lite', 'plus', 'pro', 'max'])
    expect(mergeMultipoolConfig({ providers: { agnes: { plan: 'Free' } } }).providers.agnes.plan).toBe('free')
  })
})

describe('a rejection carries its dot path so the form can point at the field', () => {
  it('uses the path a form can look up without a second data structure', () => {
    const r: SettingsRejection = {
      field: 'providers.amd.rpmAccount',
      reason: 'above the account limit',
      message: 'rpm 21 is above the account limit of 20 per minute',
      bound: 20,
    }
    expect(r.field.split('.')).toEqual(['providers', 'amd', 'rpmAccount'])
  })
})

describe('providerIdOfRef: the reference prefix is the provider', () => {
  it('answers each of the five providers for its own prefixes', () => {
    expect(providerIdOfRef('AMD_API_KEY')).toBe('amd')
    expect(providerIdOfRef('AMD_API_KEY_3')).toBe('amd')
    expect(providerIdOfRef('NIM_API_KEY')).toBe('nim')
    expect(providerIdOfRef('SENSENOVA_API_KEY_1')).toBe('sensenova')
    expect(providerIdOfRef('AGNES_API_KEY')).toBe('agnes')
    expect(providerIdOfRef('GOOGLE_API_KEY_2')).toBe('google')
  })

  it('is undefined for a reference no stored account could name', () => {
    expect(providerIdOfRef('DEEPSEEK_API_KEY')).toBeUndefined()
    expect(providerIdOfRef('AMD')).toBeUndefined()
    expect(providerIdOfRef('')).toBeUndefined()
  })
})
