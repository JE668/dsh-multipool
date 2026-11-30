import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { PROVIDER_BASE_URLS } from '@dsh-multipool/core'

const drawerPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'client.js')

/**
 * Loads the drawer the way the page does -- and, unlike the parity loader, hands it a
 * createElement that keeps the children: this file's assertions walk the rendered tree, so a
 * stub that dropped kids would let every "the page says X" test pass by being silent.
 *
 * A child whose type is a function is a component, and the stub renders it on the spot, the way
 * the smoke harness renders each registered component: without that, a block the body composes
 * (a provider row, the port line) would sit in the tree as an unexpanded element and the walk
 * below would see its name but not what it says. Plain tags stay plain elements, kids included.
 *
 * The useState setter is a no-op on purpose: the component under test is driven from outside
 * (fixture config, recording props), never from an internal flip. That is the contract this
 * file asserts -- SettingsBody renders what it is given, and nothing it decides itself.
 */
function loadDrawer(): Record<string, any> {
  const source = readFileSync(drawerPath, 'utf8')
  let captured: any = null

  const reactStub = {
    createElement(type: unknown, props: unknown, ...kids: unknown[]) {
      const element = { type, props: props === null ? {} : props, kids }
      if (typeof type === 'function') {
        return (type as (p: unknown) => unknown)(element.props)
      }
      return element
    },
    useState(init: unknown) {
      const first = typeof init === 'function' ? (init as () => unknown)() : init
      return [first, () => undefined]
    },
    useEffect() {
      return undefined
    },
  }

  const moduleLoader = {
    load(spec: unknown) {
      captured = spec
    },
  }

  // eslint-disable-next-line no-new-func
  const run = new Function('window', 'require', source + String.fromCharCode(10) + 'return 0')
  run({ __ModuleLoader__: moduleLoader }, (name: string) => {
    if (name !== 'react') {
      throw new Error('the drawer required "' + name + '", which the page does not serve')
    }
    return reactStub
  })

  if (captured === null) throw new Error('client.js did not register a module')
  return captured.factory((name: string) => {
    if (name !== 'react') throw new Error('the drawer required "' + name + '", which the page does not serve')
    return reactStub
  })
}

const drawer = loadDrawer()

/**
 * Every piece of text the tree holds, wherever it sits: strings in place, elements recursed,
 * and arrays recursed too -- createElement spreads a mapped block into one array child, and a
 * walker that only knows about `kids` drops exactly the blocks the provider list builds.
 */
function walkText(node: unknown, out: string[] = []): string[] {
  if (typeof node === 'string') {
    out.push(node)
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) walkText(child, out)
    return out
  }
  if (node !== null && typeof node === 'object' && 'kids' in node) {
    for (const child of (node as { kids: unknown[] }).kids) walkText(child, out)
  }
  return out
}

function allText(node: unknown): string {
  return walkText(node).join('\n')
}

/**
 * The full default document, hand-spelled the way packages/core/src/settings.ts ships it
 * (defaultMultipoolConfig): the fixture is the test's, not a copy the test could drift from.
 */
function defaultConfig(): Record<string, any> {
  return {
    global: {
      stickyEnabled: true,
      tStickyIdleMs: 30 * 60000,
      migrationBias: { amd: 3.0 },
      maxWaitMs: 60000,
      maxAttempts: 3,
      jitter: 0.15,
      assumedExternalClients: 1.5,
      crossProviderFailover: false,
      quotaNotify: true,
      rejectOnBudgetExhausted: false,
    },
    dashboard: { mode: 'page', autoRefreshMs: 30000, retentionDays: 30 },
    dsh: { port: 18888 },
    providers: {
      amd: { rpmAccount: 20, rpmKey: 30, concurrency: 6, quotaCheckIntervalMin: 5, sharedWindow: true },
      nim: { rpmLimit: 40, concurrency: 6, trustRateHeaders: true },
      sensenova: {
        initialRpmBudget: 3,
        slowdownCooldownMult: 2,
        pool5hCredits: 120000,
        poolWeekCredits: 1200000,
        flashPool5hCredits: 60000,
        flashPoolWeekCredits: 600000,
      },
      agnes: { plan: 'free', rpmLimit: 20, creditsQueryEnabled: false },
      google: {},
    },
    accounts: [],
  }
}

/** Recording props: the body is pure display, so every action it may take is a recorded call. */
const RECORDING_PROPS = {
  busy: false,
  said: null,
  saidKind: 'ok',
  blockErrors: null,
  patch: () => undefined,
  saveAll: () => undefined,
  saveKey: () => Promise.resolve({ ok: true }),
  forgetKey: () => Promise.resolve({ ok: true }),
  addAccount: () => Promise.resolve({ ok: true }),
  removeAccount: () => Promise.resolve({ ok: true }),
}

describe('the settings page draws the four blocks docs/05 section 5 asks for', () => {
  it('exports the provider rows and the two components a test may drive', () => {
    expect(Array.isArray(drawer.PROVIDER_ROWS)).toBe(true)
    expect(drawer.PROVIDER_ROWS).toHaveLength(5)
    expect(typeof drawer.SettingsBody).toBe('function')
    expect(typeof drawer.SettingsAccountRow).toBe('function')
  })

  it('holds the five base URLs to the core copy, character for character', () => {
    const ids = ['amd', 'nim', 'sensenova', 'agnes', 'google']
    ;(drawer.PROVIDER_ROWS as any[]).forEach((row, i) => {
      expect(row.id).toBe(ids[i])
      expect(row.baseUrl).toBe(PROVIDER_BASE_URLS[ids[i] as keyof typeof PROVIDER_BASE_URLS])
    })
  })

  it('with the full default document, the page says every provider, every URL, the port and the save-all', () => {
    const text = allText(drawer.SettingsBody({ config: defaultConfig(), ...RECORDING_PROPS, open: true }))
    for (const name of ['AMD Radeon Cloud', 'NVIDIA NIM', 'SenseNova', 'Agnes AI', 'Google']) {
      expect(text, 'missing ' + name).toContain(name)
    }
    for (const row of drawer.PROVIDER_ROWS as any[]) {
      expect(text, 'missing ' + row.baseUrl).toContain(row.baseUrl)
    }
    expect(text).toContain('18888')
    expect(text).toContain('保存全部')
  })

  it('a document with two accounts prints each row, alias and reference together', () => {
    const config = defaultConfig()
    config.accounts = [
      { ref: 'AMD_API_KEY', alias: 'A1', provider: 'amd' },
      { ref: 'NIM_API_KEY', alias: 'N1', provider: 'nim' },
    ]
    const text = allText(drawer.SettingsBody({ config, ...RECORDING_PROPS, open: true }))
    expect(text).toContain('A1')
    expect(text).toContain('AMD_API_KEY')
    expect(text).toContain('N1')
    expect(text).toContain('NIM_API_KEY')
  })

  it('with no open prop the page opens the AMD block only, and the port stays hidden', () => {
    const text = allText(drawer.SettingsBody({ config: defaultConfig(), ...RECORDING_PROPS }))
    expect(text).toContain('https://developer.amd.com.cn/radeon/api/v1')
    expect(text).not.toContain('18888')
  })
})
