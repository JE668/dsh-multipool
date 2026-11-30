import { describe, expect, it } from 'vitest'

import { ENDPOINT_COMMAND, ENDPOINT_CONFIG, ENDPOINT_SNAPSHOT, CHANNEL } from '../src/channel.js'
import { apply, poolAccounts } from '../src/index.js'

/** The rail's second line, in its shipped form, for one assertion below. */
const RPM_LINE_MARKER = '\u5168\u5c40 RPM '

/** What the page does: one POST through the prefix route, and whatever came back. */
class FakeServer {
  readonly routes = new Map<string, { readonly kind: string; readonly path: string; readonly handler: (req: unknown, res: unknown) => Promise<void> }>()

  register(route: { readonly kind: string; readonly path: string; readonly handler: unknown }): () => void {
    this.routes.set(route.path, route as { readonly kind: string; readonly path: string; readonly handler: (req: unknown, res: unknown) => Promise<void> })
    return () => {
      this.routes.delete(route.path)
    }
  }

  async ask(endpoint: string, payload: unknown): Promise<unknown> {
    const route = this.routes.get(CHANNEL)
    if (route === undefined) throw new Error('route not claimed')
    const body = payload === undefined ? '' : JSON.stringify(payload)
    const req = {
      method: 'POST',
      url: CHANNEL + '/' + endpoint,
      [Symbol.asyncIterator]: async function* () {
        if (body !== '') yield Buffer.from(body)
      },
    }
    let status: number | undefined
    let written: string | undefined
    const res = {
      writeHead(next: number): void {
        status = next
      },
      end(done?: string): void {
        written = done
      },
    }
    await route.handler(req, res)
    if (status !== 200) throw new Error('route answered ' + String(status))
    return written === undefined ? undefined : JSON.parse(written)
  }
}

class FakeSeam {
  /** What set() has been asked to store, by reference. */
  writes: Record<string, string> = {}
  /** Every reference unset() was asked to clear, in order. */
  cleared: string[] = []
  describe = async () => ({ configured: false, writable: true })
  resolve = async () => undefined
  set = async (ref: string, value: string) => {
    this.writes[ref] = value
  }
  unset = async (ref: string) => {
    this.cleared.push(ref)
  }
}

/**
 * A config editor that records what it was asked to write, instead of touching a
 * profile. The `change` it is given is run against an empty current row, which is
 * the shape the assertion cares about: the four blocks the plugin owns.
 */
class RecordingEditor {
  calls: Array<{ readonly entryId: string; readonly next: Record<string, unknown> }> = []
  /** When set, edit() rejects with this message instead of writing. */
  failure: string | undefined

  async edit(entry: { options: { id: string; config?: unknown } }, change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
    if (this.failure !== undefined) throw new Error(this.failure)
    const next = change({}, {})
    this.calls.push({ entryId: entry.options.id, next })
  }
}

function contextOf(withEditor: { editor?: RecordingEditor; entry?: boolean }) {
  const effects: Array<() => () => void> = []
  const seam = new FakeSeam()
  const server = new FakeServer()
  const context: Record<string, unknown> = {
    effect(callback: () => () => void): () => void {
      effects.push(callback)
      return () => undefined
    },
    inject: (names: string[], callback: (child: { credentials?: FakeSeam; webServer?: FakeServer }) => void): (() => void) => {
      callback({ credentials: seam, webServer: server })
      return () => undefined
    },
  }
  if (withEditor.editor !== undefined) {
    const editor = withEditor.editor
    context.get = (name: string) => (name === 'configEditor' ? editor : undefined)
  }
  if (withEditor.entry === true) {
    context.fiber = { entry: { options: { id: 'dsh-multipool', config: {} } } }
  }
  return { context: context as Parameters<typeof apply>[0], effects, server, seam }
}

async function arm(context: Parameters<typeof apply>[0], options: Parameters<typeof apply>[1], effects: Array<() => () => void>) {
  apply(context, options)
  const disposers = effects.map(effect => effect())
  await new Promise(resolve => setTimeout(resolve, 0))
  return disposers
}

describe('the settings document is read back and saved through the config editor', () => {
  it('answers ENDPOINT_CONFIG with the merged default on a fresh install', async () => {
    const { context, effects, server } = contextOf({})
    const disposers = await arm(context, { server }, effects)
    const answered = (await server.ask(ENDPOINT_CONFIG, undefined)) as { ok: boolean; value: Record<string, unknown> }
    expect(answered.ok).toBe(true)
    const config = answered.value as {
      global: { rejectOnBudgetExhausted: boolean }
      dashboard: { mode: string }
      dsh: { port: number }
      providers: { amd: { rpmAccount: number } }
    }
    expect(config.global.rejectOnBudgetExhausted).toBe(false)
    expect(config.dashboard.mode).toBe('page')
    expect(config.dsh.port).toBe(18888)
    expect(config.providers.amd.rpmAccount).toBe(20)
    for (const dispose of disposers) dispose()
  })

  it('reads the stored config, so the rail number and the read-back agree on one value', async () => {
    const { context, effects, server } = contextOf({})
    // In real DSH the loader passes the profile row's config here; in a test it is the
    // options object. A variable (not a fresh literal) carries the config blocks without
    // tripping the excess-property check, which is the same shape the loader hands over.
    const options = {
      server,
      global: { rejectOnBudgetExhausted: true },
      providers: { amd: { rpmAccount: 15 } },
    }
    const disposers = await arm(context, options, effects)
    const answered = (await server.ask(ENDPOINT_CONFIG, undefined)) as { ok: boolean; value: { global: { rejectOnBudgetExhausted: boolean }; providers: { amd: { rpmAccount: number } } } }
    expect(answered.value.global.rejectOnBudgetExhausted).toBe(true)
    expect(answered.value.providers.amd.rpmAccount).toBe(15)
    // The same document moved the rail: floor(15 * 0.85 / 1.5) = 8, and the rail is
    // what a user would read off the icon to check the save took effect.
    const snapshot = (await server.ask(ENDPOINT_SNAPSHOT, undefined)) as { value: { view: { lines: { rpm: string } } } }
    expect(snapshot.value.view.lines.rpm).toContain(RPM_LINE_MARKER + '8')
    for (const dispose of disposers) dispose()
  })

  it('refuses save-config without a config editor, in the dsh-doc sentence', async () => {
    const { context, effects, server } = contextOf({})
    const disposers = await arm(context, { server }, effects)
    const answered = (await server.ask(ENDPOINT_COMMAND, { request: { name: 'save-config', document: {} } })) as {
      ok: boolean
      value: { ok: boolean; reason?: string; message?: string | null }
    }
    expect(answered.ok).toBe(true)
    expect(answered.value.ok).toBe(false)
    expect(answered.value.reason).toBe('no config editor')
    expect(answered.value.message).toBe('Configuration cannot be saved in this profile')
    for (const dispose of disposers) dispose()
  })

  it('saves the five blocks through the editor and echoes the merged config', async () => {
    const editor = new RecordingEditor()
    const { context, effects, server } = contextOf({ editor, entry: true })
    const disposers = await arm(context, { server }, effects)
    const answered = (await server.ask(ENDPOINT_COMMAND, {
      request: { name: 'save-config', document: { dashboard: { mode: 'overlay' } } },
    })) as { ok: boolean; value: { ok: boolean; value?: { dashboard: { mode: string } } } }
    expect(answered.value.ok).toBe(true)
    expect(answered.value.value?.dashboard.mode).toBe('overlay')
    expect(editor.calls).toHaveLength(1)
    const call = editor.calls[0]
    if (call === undefined) throw new Error('expected one editor call')
    expect(call.entryId).toBe('dsh-multipool')
    expect(call.next).toHaveProperty('global')
    expect(call.next).toHaveProperty('dashboard')
    expect(call.next).toHaveProperty('dsh')
    expect(call.next).toHaveProperty('providers')
    expect(call.next).toHaveProperty('accounts')
    // The document's one block was merged over the default, not copied raw: the
    // other blocks are the defaults a fresh install answers.
    expect((call.next.dashboard as { mode: string }).mode).toBe('overlay')
    expect((call.next.dsh as { port: number }).port).toBe(18888)
    for (const dispose of disposers) dispose()
  })

  it('rejects a document that crosses a bound, before the editor is asked', async () => {
    const editor = new RecordingEditor()
    const { context, effects, server } = contextOf({ editor, entry: true })
    const disposers = await arm(context, { server }, effects)
    const answered = (await server.ask(ENDPOINT_COMMAND, {
      request: { name: 'save-config', document: { providers: { amd: { rpmAccount: 21 } } } },
    })) as { ok: boolean; value: { ok: boolean; reason?: string; message?: string | null } }
    expect(answered.value.ok).toBe(false)
    expect(answered.value.reason).toBe('rejected')
    expect(answered.value.message).toContain('20')
    expect(editor.calls).toHaveLength(0)
    for (const dispose of disposers) dispose()
  })

  it('reports the editor\'s own failure, and leaves the profile as it was', async () => {
    const editor = new RecordingEditor()
    editor.failure = 'Configuration entry is no longer available'
    const { context, effects, server } = contextOf({ editor, entry: true })
    const disposers = await arm(context, { server }, effects)
    const answered = (await server.ask(ENDPOINT_COMMAND, {
      request: { name: 'save-config', document: {} },
    })) as { ok: boolean; value: { ok: boolean; reason?: string; message?: string | null } }
    expect(answered.value.ok).toBe(false)
    expect(answered.value.reason).toBe('write failed')
    expect(answered.value.message).toBe('Configuration entry is no longer available')
    expect(editor.calls).toHaveLength(0)
    for (const dispose of disposers) dispose()
  })

  it('refuses a save-config with no document as malformed, not as a write', async () => {
    const editor = new RecordingEditor()
    const { context, effects, server } = contextOf({ editor, entry: true })
    const disposers = await arm(context, { server }, effects)
    const answered = (await server.ask(ENDPOINT_COMMAND, { request: { name: 'save-config' } })) as {
      ok: boolean
      value: { ok: boolean; reason?: string }
    }
    expect(answered.value.ok).toBe(false)
    expect(answered.value.reason).toBe('malformed command')
    expect(editor.calls).toHaveLength(0)
    for (const dispose of disposers) dispose()
  })
})

describe('the four multi-account commands reach the seam and the config row, not past them', () => {
  it('save-key stores a checked key under its reference', async () => {
    const { context, effects, server, seam } = contextOf({})
    const disposers = await arm(context, { server }, effects)
    const answered = (await server.ask(ENDPOINT_COMMAND, {
      request: { name: 'save-key', ref: 'AMD_API_KEY_1', key: 'rc-' + 'a'.repeat(32) },
    })) as { ok: boolean; value: { ok: boolean; value?: { ref: string } } }
    expect(answered.ok).toBe(true)
    expect(answered.value.ok).toBe(true)
    expect(answered.value.value?.ref).toBe('AMD_API_KEY_1')
    expect(seam.writes['AMD_API_KEY_1']).toBe('rc-' + 'a'.repeat(32))
    for (const dispose of disposers) dispose()
  })

  it('save-key refuses a non-rc- string for an amd reference, before the seam', async () => {
    const { context, effects, server, seam } = contextOf({})
    const disposers = await arm(context, { server }, effects)
    const answered = (await server.ask(ENDPOINT_COMMAND, {
      request: { name: 'save-key', ref: 'AMD_API_KEY_1', key: 'sk-' + 'b'.repeat(32) },
    })) as { ok: boolean; value: { ok: boolean; reason?: string } }
    expect(answered.value.ok).toBe(false)
    expect(answered.value.reason).toBe('instance service key prefix sk-')
    expect(seam.writes).toEqual({})
    for (const dispose of disposers) dispose()
  })

  it('save-key keeps the NIM cpk- note as a warning, and still saves', async () => {
    const { context, effects, server, seam } = contextOf({})
    const disposers = await arm(context, { server }, effects)
    const answered = (await server.ask(ENDPOINT_COMMAND, {
      request: { name: 'save-key', ref: 'NIM_API_KEY', key: 'cpk-' + 'c'.repeat(20) },
    })) as { ok: boolean; value: { ok: boolean; message?: string | null } }
    expect(answered.value.ok).toBe(true)
    expect(answered.value.message).toContain('cpk-')
    expect(seam.writes['NIM_API_KEY']).toBe('cpk-' + 'c'.repeat(20))
    for (const dispose of disposers) dispose()
  })

  it('save-key refuses a reference no provider names', async () => {
    const { context, effects, server, seam } = contextOf({})
    const disposers = await arm(context, { server }, effects)
    const answered = (await server.ask(ENDPOINT_COMMAND, {
      request: { name: 'save-key', ref: 'DEEPSEEK_API_KEY', key: 'rc-' + 'd'.repeat(32) },
    })) as { ok: boolean; value: { ok: boolean; reason?: string } }
    expect(answered.value.ok).toBe(false)
    expect(answered.value.reason).toBe('unknown reference')
    expect(seam.writes).toEqual({})
    for (const dispose of disposers) dispose()
  })

  it('forget-key clears the reference and says nothing was refused', async () => {
    const { context, effects, server, seam } = contextOf({})
    const disposers = await arm(context, { server }, effects)
    const answered = (await server.ask(ENDPOINT_COMMAND, {
      request: { name: 'forget-key', ref: 'NIM_API_KEY' },
    })) as { ok: boolean; value: { ok: boolean; value?: { ref: string } } }
    expect(answered.value.ok).toBe(true)
    expect(answered.value.value?.ref).toBe('NIM_API_KEY')
    expect(seam.cleared).toEqual(['NIM_API_KEY'])
    for (const dispose of disposers) dispose()
  })

  it('add-account allocates AMD_API_KEY_1 for a first amd extra, and writes the row', async () => {
    const editor = new RecordingEditor()
    const { context, effects, server } = contextOf({ editor, entry: true })
    const disposers = await arm(context, { server }, effects)
    const answered = (await server.ask(ENDPOINT_COMMAND, {
      request: { name: 'add-account', provider: 'amd', alias: 'second' },
    })) as { ok: boolean; value: { ok: boolean; value?: { accounts: Array<{ ref: string; alias: string; provider: string }> } } }
    expect(answered.value.ok).toBe(true)
    expect(answered.value.value?.accounts).toEqual([{ ref: 'AMD_API_KEY_1', alias: 'second', provider: 'amd' }])
    expect(editor.calls).toHaveLength(1)
    const accounts = editor.calls[0]?.next.accounts as Array<{ ref: string; alias: string; provider: string }>
    expect(accounts).toEqual([{ ref: 'AMD_API_KEY_1', alias: 'second', provider: 'amd' }])
    for (const dispose of disposers) dispose()
  })

  it('add-account refuses an unknown provider and a duplicate alias, without writing', async () => {
    const editor = new RecordingEditor()
    const { context, effects, server } = contextOf({ editor, entry: true })
    const options = {
      server,
      accounts: [{ ref: 'AMD_API_KEY_1', alias: 'second', provider: 'amd' }],
    }
    const disposers = await arm(context, options, effects)
    const unknown = (await server.ask(ENDPOINT_COMMAND, {
      request: { name: 'add-account', provider: 'deepseek', alias: 'x' },
    })) as { ok: boolean; value: { ok: boolean; reason?: string } }
    expect(unknown.value.ok).toBe(false)
    expect(unknown.value.reason).toBe('unknown provider')
    const dup = (await server.ask(ENDPOINT_COMMAND, {
      request: { name: 'add-account', provider: 'amd', alias: 'second' },
    })) as { ok: boolean; value: { ok: boolean; reason?: string } }
    expect(dup.value.ok).toBe(false)
    expect(dup.value.reason).toBe('duplicate alias')
    expect(editor.calls).toHaveLength(0)
    for (const dispose of disposers) dispose()
  })

  it('remove-account clears the key first, then drops the row', async () => {
    const editor = new RecordingEditor()
    const { context, effects, server, seam } = contextOf({ editor, entry: true })
    const options = {
      server,
      accounts: [
        { ref: 'AMD_API_KEY_1', alias: 'second', provider: 'amd' },
        { ref: 'NIM_API_KEY', alias: 'nim-one', provider: 'nim' },
      ],
    }
    const disposers = await arm(context, options, effects)
    const answered = (await server.ask(ENDPOINT_COMMAND, {
      request: { name: 'remove-account', ref: 'AMD_API_KEY_1' },
    })) as { ok: boolean; value: { ok: boolean; value?: { accounts: Array<{ ref: string; alias: string; provider: string }> } } }
    expect(answered.value.ok).toBe(true)
    expect(answered.value.value?.accounts).toEqual([{ ref: 'NIM_API_KEY', alias: 'nim-one', provider: 'nim' }])
    expect(seam.cleared).toEqual(['AMD_API_KEY_1'])
    expect(editor.calls).toHaveLength(1)
    const accounts = editor.calls[0]?.next.accounts as Array<{ ref: string; alias: string; provider: string }>
    expect(accounts).toEqual([{ ref: 'NIM_API_KEY', alias: 'nim-one', provider: 'nim' }])
    for (const dispose of disposers) dispose()
  })

  it('remove-account refuses an invented reference, key untouched', async () => {
    const editor = new RecordingEditor()
    const { context, effects, server, seam } = contextOf({ editor, entry: true })
    const options = {
      server,
      accounts: [{ ref: 'AMD_API_KEY_1', alias: 'second', provider: 'amd' }],
    }
    const disposers = await arm(context, options, effects)
    const answered = (await server.ask(ENDPOINT_COMMAND, {
      request: { name: 'remove-account', ref: 'AMD_API_KEY_9' },
    })) as { ok: boolean; value: { ok: boolean; reason?: string } }
    expect(answered.value.ok).toBe(false)
    expect(answered.value.reason).toBe('unknown reference')
    expect(seam.cleared).toEqual([])
    expect(editor.calls).toHaveLength(0)
    for (const dispose of disposers) dispose()
  })
})

describe('poolAccounts: the pool is the main key plus every configured stored account', () => {
  const mainConfigured = { kind: 'configured' as const, layer: 'file' }

  it('starts from the main reading, one row per configured extra', () => {
    const rows = poolAccounts(mainConfigured, [
      { ref: 'AMD_API_KEY_1', alias: 'second', provider: 'amd', state: mainConfigured },
      { ref: 'NIM_API_KEY', alias: 'nim-one', provider: 'nim', state: { kind: 'absent' } },
    ])
    expect(rows).toHaveLength(2)
    expect(rows?.map(row => row.providerId + '/' + row.accountAlias)).toEqual(['amd/AMD_API_KEY', 'amd/second'])
  })

  it('keeps a slot without a key out of the pool, but the main keyless reading is a pool of its own', () => {
    expect(poolAccounts({ kind: 'absent' }, [])).toEqual([])
    expect(
      poolAccounts({ kind: 'absent' }, [{ ref: 'NIM_API_KEY', alias: 'nim-one', provider: 'nim', state: mainConfigured }]),
    ).toHaveLength(1)
  })

  it('is undefined when the main seam never answered: a pool built from a dead seam is nobody\'s count', () => {
    expect(poolAccounts({ kind: 'unavailable' }, [])).toBeUndefined()
    expect(
      poolAccounts({ kind: 'refused', reason: 'seam failed' }, [{ ref: 'NIM_API_KEY', alias: 'x', provider: 'nim', state: mainConfigured }]),
    ).toBeUndefined()
  })
})
