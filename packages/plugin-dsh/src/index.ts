/**
 * Host half of dsh-multipool.
 *
 * The plugin puts one window bridge (packages/plugin-dsh/src/channel.ts) in front of the page and
 * hands it the facts it has. Scheduling, the key store and the local proxy arrive in their own
 * tasks; until they do, those facts are "nothing has been read yet", which source.ts spells as
 * `undefined` rather than as zero.
 *
 * Entry points for the DSH loader:
 *
 * - No `inject` on purpose. `slots` lives in the browser half (dsh-cordis-client-runner), so
 *   naming it here parked this entry in "pending (waiting for service: slots)" forever -- the
 *   host fiber would never see it. `apply` reads nothing but `ctx.effect` and `ctx.inject`, which
 *   every context has.
 * - The bridge is `window` events, and asks for no service at all (T-2-b). It used to be
 *   `connection.rpc.handle` on a web route; that never activated, because `connection` is provided
 *   inside DSH's own client bundle and not to a plugin loaded from a profile, so the injection never
 *   called back and the icon dashed while the host was running fine. Two events need no provider.
 *   The trade is stated in docs/09: no authentication, so the page is trusted.
 * - `credentials` is asked for with `ctx.inject`, never listed in `inject`, and takes no part in
 *   whether this plugin activates (T-2-e). A key is what makes it able to send, not what makes it
 *   load: a DSH built without dsh-credentials-local (or with it disabled) must still show the icon,
 *   and the icon's honest answer there is "no credential service", not a refused plugin. The
 *   child's status is reported through `onKeyStatus` and nothing else in this file waits on it.
 * - `apply(ctx)` opens the channel and attaches the bridge listener inside `ctx.effect`, so
 *   disabling the plugin detaches it and leaves no listener behind, and publishing stays
 *   pull-based: `apply` opens, it does not publish. Nothing here schedules a timer of its own
 *   (docs/05 section 4.3).
 * - The clock is the injected one a caller passes in. This file never reads Date.now, so the
 *   icon's timestamps can be replayed exactly in a test that controls time (07 Z-03).
 */

import {
  DEFAULT_AMD_POLICY,
  USAGE_POLL_FLOOR_MS,
  computeBudget,
  createSystemClock,
  mergeMultipoolConfig,
  policyFromConfig,
  validateMultipoolConfig,
  nextAccountRef,
  PROVIDER_IDS,
  type Account,
  type AccountEntry,
  type ProviderId,
  type UsageResult,
  type MultipoolConfig,
  READING_MINUTES,
  READING_ROWS,
  rowsOf,
  trendOf,
  concurrencyOf,
  heatOf,
  type MinuteConcurrency,
  type MinuteHeat,
} from '@dsh-multipool/core'
import {
  AMD_KEY_REF_NAME,
  openChannel,
  serveOn,
  CHANNEL,
  type ChannelSource,
  type ChannelWrites,
  type CommandOutcome,
  COMMAND_NO_WRITES,
  COMMAND_NO_CONFIG_EDITOR,
  COMMAND_CONFIG_REJECTED,
  COMMAND_CONFIG_WRITE_FAILED,
  type IconBudget,
  type RouteServer,
} from './channel.js'
import {
  CREDENTIALS_SERVICE,
  readKeyStatus,
  clearKeyStatus,
  watchKeyStatus,
  writeKeyStatus,
  type KeyContext,
  type KeyStatus,
  type KeyWriteOutcome,
} from './credentials.js'
import { forgetAmdKey, saveKey, type CredentialSeam, type KeyState } from './key-store.js'
import { NOTHING_READ, channelSourceFrom, type SourceFacts, type SourceHooks } from './source.js'
import { readAmdUsage, withProviderUsage, diagnoseAmd, type UsageAttempt } from './usage.js'
import { createIntercept, type InterceptOptions, type InterceptHandle } from './intercept-index.js'

/**
 * The profile's configuration editor, narrowed to the one method this plugin uses.
 *
 * Declared here instead of imported from @deepseek-ai/dsh-config-editor for the same reason
 * the seam is declared in key-store.ts: the plugin builds against one repo, not against one
 * DSH install's type package. A context that carries the real service satisfies this shape,
 * and a test that does not simply omits it, which is the state the page must be able to
 * show rather than a reason to refuse activation.
 */
export interface ConfigEditorLike {
  edit(
    entry: { options: { id: string; config?: unknown } },
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void>
}

export const VERSION = '0.0.2-rc.4'

/**
 * The rail's second line is the account budget, and 04 section 2.2 says where that comes from:
 * computeBudget over the admission policy, not a constant this file keeps.
 *
 * It used to be 0 with an empty source list, and the page printed what it was given -- "global
 * RPM 0 (-)" on a machine that was serving. Zero is this module's most expensive possible default,
 * because it is the one number that reads as a measurement rather than as a missing value.
 *
 * headerRemaining is null: the response headers of a chat request are not visible to a plugin
 * loaded from a profile, so the 0.85 admission margin stands in for them, exactly as the gate's
 * own start-up state does. 02 section 1.3 still owns the reading, and 04 section 6.4 still says a
 * header can only lower this number.
 */
export const RAIL_BUDGET = computeBudget({ policy: DEFAULT_AMD_POLICY, headerRemaining: null })

export interface HostOptions {
  /** Facts to publish. Defaults to NOTHING_READ: no scheduler has run, so nothing is claimed. */
  readonly facts?: Parameters<typeof channelSourceFrom>[0]
  /** Read wall-clock milliseconds. Defaults to the system clock from core/clock.ts. */
  readonly nowMs?: () => number
  /**
   * Where the seam's answer goes. Called once when the plugin arms, and again after every
   * `credentials/reference-updated` that names this plugin's reference -- no other schedule exists.
   */
  readonly onKeyStatus?: (status: KeyStatus) => void
  /**
   * Offer the write half to the page's command() (T-2-e). On by default as of T-2-f.
   *
   * The settings page has shipped and the save button is real, so the write half is no longer a
   * promise about a surface that does not exist: docs/06 T-2-f asks for it to be on in the same
   * commit the button lands in, and this is the commit that decides it.
   *
   * Pass `false` to keep it off -- a test of a read-only install, or an embedder that vouches
   * for its own credentials and does not want this plugin holding a write path. The injection still
   * happens (the icon still needs it), it just carries no `writes` offer.
   */
  readonly acceptsWrites?: boolean
  /**
   * Step 2 gate: when true, a `tryAcquire` that returns `ok: false` causes the request
   * to be rejected outright (429-like response, no upstream call). Defaults to false --
   * step 1 is read-only: the gate is consulted and its budget observed, but nothing is
   * refused, nothing is delayed, nothing changes a routing decision.
   */
  readonly rejectOnBudgetExhausted?: boolean
  /**
   * Step 3C gate: when true, the panel opens as a shell immersion overlay instead of
   * drawer-only. Defaults to false. Read by client.js via facts.dashboardMode.
   */
  readonly dashboardMode?: boolean
  /**
   * The web server to claim CHANNEL on. Defaults to the `webServer` service, which is where DSH puts
   * it and where the page's dsh-app://app fetch already reaches.
   *
   * A test has no web server and should not need one: it passes four lines here -- a register that
   * keeps the route, and a disposer that drops it -- and then calls the route's handler with its own
   * request and response.
   */
  readonly server?: RouteServer
  /**
   * The port this plugin's route is served on. Default 18888.
   *
   * Marked `applies: 'restart'`: changing the port requires a plugin reload -- a live server
   * cannot move a claimed prefix to another port without dropping and re-claiming it. Other
   * settings (rpmAccount, rejectOnBudgetExhausted, dashboardMode) are hot-reload: they take
   * effect on the next request with no restart.
   */
  readonly port?: number
}

/** The store's answer, turned into what the page's command() hands back. */
function outcomeOf(result: KeyWriteOutcome): CommandOutcome {
  const status = result.status
  if (status.kind === 'read') {
    const state = status.state
    // The seam object is dropped here, not by the page: it is a live handle with four methods, and
    // the icon only ever needed to know whether a key is now there.
    const reading = state.kind === 'configured'
      ? { present: true, layer: state.layer }
      : { present: false }
    // "refused" and "unavailable" reach the page as their own words: one says the store answered with
    // an error, the other that there was no store to answer. Neither is the page's fault, and a form
    // that printed an unfilled field for either would be the mild lie this branch exists to avoid.
    return state.kind === 'configured'
      ? { ok: true, status: reading, message: result.message }
      : { ok: false, reason: state.kind, status: reading, message: result.message }
  }
  return { ok: false, reason: COMMAND_NO_WRITES, message: result.message }
}

/**
 * The half of the context the config-editor writes need: a `get` that answers the
 * editor service, and a `fiber` whose entry is the profile row the config lives on.
 * `saveMultipoolConfig` and the account writes both go through it, so the "no
 * editor" refusal is spoken in exactly one place.
 */
type ConfigEditorContext = {
  get?: (name: string) => ConfigEditorLike | undefined
  fiber?: { readonly entry?: { options: { readonly id: string; readonly config?: unknown } } }
}

/**
 * Rewrite the five blocks of the profile row, through the config editor, from an
 * already-merged config. No validation here: the caller already ran it (save-config
 * runs the document through the bounds, and the account writes start from the
 * stored config, which was validated when it was written). The restart the edit
 * triggers re-reads this very config, so the new rows are live the moment the
 * plugin boots again.
 */
async function editConfigRow(
  ctx: ConfigEditorContext,
  config: MultipoolConfig,
): Promise<CommandOutcome> {
  const editor = ctx.get?.('configEditor')
  if (editor === undefined) {
    return { ok: false, reason: COMMAND_NO_CONFIG_EDITOR, message: 'Configuration cannot be saved in this profile' }
  }
  const entry = ctx.fiber?.entry
  if (entry === undefined) {
    return { ok: false, reason: COMMAND_NO_CONFIG_EDITOR, message: 'Configuration cannot be saved in this profile' }
  }
  try {
    await editor.edit(entry, (current: Record<string, unknown>) => ({
      ...current,
      global: config.global,
      dashboard: config.dashboard,
      dsh: config.dsh,
      providers: config.providers,
      accounts: config.accounts,
    }))
  } catch (error) {
    const message = error instanceof Error ? error.message : 'the profile write failed'
    return { ok: false, reason: COMMAND_CONFIG_WRITE_FAILED, message }
  }
  return { ok: true, value: config }
}

const writesFor = (ctx: ConfigEditorContext, seam: CredentialSeam, config: MultipoolConfig): ChannelWrites => ({
  save: (key: string) => writeKeyStatus({ credentials: seam }, key, AMD_KEY_REF_NAME).then(outcomeOf),
  forget: () => clearKeyStatus({ credentials: seam }, AMD_KEY_REF_NAME).then(outcomeOf),
  /**
   * The multi-account save: the reference names the provider the value is checked
   * as, so an AMD-shaped string cannot land under an NIM reference, and the C-02
   * gate still applies to every amd reference including the extras. The warning
   * half (the NIM cpk- note) is reported as the message: it is not an error, and
   * a form that treated it as one would hide the save that actually happened.
   */
  saveKey: (ref: string, key: string) =>
    saveKey(seam, { ref, value: key }).then(
      checked =>
        checked.ok
          ? { ok: true as const, message: checked.warning, value: { ref } }
          : {
            ok: false as const,
            reason: checked.rejection.reason,
            message: checked.rejection.message,
          },
    ),
  /**
   * The multi-account forget. Idempotent the way the seam's unset is: a
   * reference with nothing behind it answers ok, because there was nothing to
   * refuse -- and a refusal here would teach a form to retry a deletion that
   * already happened.
   */
  forgetKey: (ref: string) =>
    forgetAmdKey(seam, ref).then(() => ({ ok: true as const, value: { ref } })),
  /**
   * Register a slot. The provider is checked against the five this plugin
   * stores, the alias against what the provider already has, and the free
   * reference is allocated by nextAccountRef -- which keeps index 0 of amd
   * reserved for the main key, so a first extra amd account lands on
   * AMD_API_KEY_1 and not on the reference the legacy save command writes.
   * No key is touched: an account without a key is a slot, and the page reads
   * the slots from ENDPOINT_CONFIG, not from the pool.
   */
  addAccount: (providerName: string, alias: string) => {
    const provider = PROVIDER_IDS.includes(providerName as ProviderId) ? (providerName as ProviderId) : undefined
    if (provider === undefined) {
      return Promise.resolve({ ok: false as const, reason: 'unknown provider', message: 'this plugin stores keys for ' + PROVIDER_IDS.join(', ') })
    }
    const trimmed = alias.trim()
    if (config.accounts.some(entry => entry.provider === provider && entry.alias === trimmed)) {
      return Promise.resolve({ ok: false as const, reason: 'duplicate alias', message: 'a ' + provider + ' account is already called "' + trimmed + '"' })
    }
    const ref = nextAccountRef(provider, config.accounts)
    return editConfigRow(ctx, { ...config, accounts: [...config.accounts, { ref, alias: trimmed, provider }] })
  },
  /**
   * Remove a slot and its key. The seam is asked first: a row that outlives its
   * key would keep the pool's watch reading a reference the config no longer
   * names, and the next boot would drop the watch while the stored value sat
   * in the credential file, unreachable from the page -- a secret nobody can
   * delete from the settings page is exactly the hole the seam unset closes.
   * The slot is refused when no stored row names it: removing by an invented
   * reference would unset a key the user never asked to lose.
   */
  removeAccount: (ref: string) => {
    const entry = config.accounts.find(account => account.ref === ref)
    if (entry === undefined) {
      return Promise.resolve({ ok: false as const, reason: 'unknown reference', message: 'no stored account uses the reference ' + ref })
    }
    return forgetAmdKey(seam, ref).then(() =>
      editConfigRow(ctx, { ...config, accounts: config.accounts.filter(account => account.ref !== ref) }),
    )
  },
})

/**
 * The one write path for the settings document, called by the save-config command
 * and by nothing else -- for the same reason `save` is the only command that may
 * touch the key seam.
 *
 * Three refusals, each its own words. "No config editor" means the profile cannot
 * be written at all (the dsh-doc sentence, verbatim: the form says so and does not
 * pretend). "Rejected" carries every C-01/C-02 problem at once, because a form that
 * fixes one bound per round trip teaches the user the config is a lottery. "Write
 * failed" means the editor answered with an error, and the profile is left exactly
 * as it was -- the editor rolls its own file back on failure, so this half never
 * claims a half-written row.
 *
 * Only the four blocks this plugin owns are written back. The change() receives the
 * row's current config and hands back current + the four blocks: a row that carries
 * keys for other plugins in the same profile (rare, but the YAML allows it) loses
 * none of them.
 */
async function saveMultipoolConfig(
  ctx: {
    get?: (name: string) => ConfigEditorLike | undefined
    fiber?: { readonly entry?: { options: { readonly id: string; readonly config?: unknown } } }
  },
  document: unknown,
): Promise<CommandOutcome> {
  const editor = ctx.get?.('configEditor')
  if (editor === undefined) {
    return { ok: false, reason: COMMAND_NO_CONFIG_EDITOR, message: 'Configuration cannot be saved in this profile' }
  }
  const entry = ctx.fiber?.entry
  if (entry === undefined) {
    // The context has an editor but no row to edit it into: a standalone test, or a
    // context built before the fiber existed. Same sentence as above, because the
    // user sees the same thing either way -- nothing was saved, and there is nowhere
    // for it to go.
    return { ok: false, reason: COMMAND_NO_CONFIG_EDITOR, message: 'Configuration cannot be saved in this profile' }
  }
  const merged = mergeMultipoolConfig(document)
  const problems = validateMultipoolConfig(merged)
  if (problems.length > 0) {
    return {
      ok: false,
      reason: COMMAND_CONFIG_REJECTED,
      message: problems.map(problem => problem.message).join('; '),
    }
  }
  try {
    await editor.edit(entry, (current: Record<string, unknown>) => ({
      ...current,
      global: merged.global,
      dashboard: merged.dashboard,
      dsh: merged.dsh,
      providers: merged.providers,
      accounts: merged.accounts,
    }))
  } catch (error) {
    const message = error instanceof Error ? error.message : 'the profile write failed'
    return { ok: false, reason: COMMAND_CONFIG_WRITE_FAILED, message }
  }
  // The edit succeeded, and the profile now holds the merged config. DSH's loader
  // will restart this plugin (an ordinary config change), so apply() re-reads the
  // value on the next boot. The page does not need to know that the restart is
  // coming; it just needs to know the save is done.
  return { ok: true, value: merged }
}
/**
 * The service dsh-host-webserver registers. The namespaced package is the implementation; this is the
 * only spelling a context answers a get() for.
 */
export const WEB_SERVER_SERVICE = 'webServer'

/**
 * What an injection hands back: whichever of the named services the context has.
 *
 * Two are here. `credentials` carries the key (T-2-e), and `webServer` carries the route the page
 * reaches it by. Both are optional for the same reason: activate first, and say what is missing in
 * the icon, never in a throw that removes the entry from the page.
 */
interface InjectedServices {
  readonly credentials?: CredentialSeam
  readonly webServer?: RouteServer
}

/**
 * ctx.inject, or a no-op when the context predates the mixin.
 *
 * Both of apply()'s injections go through here, so "this DSH has no inject" stays one branch instead of
 * two, and a context that cannot inject is still a context the icon activates on.
 */
function injectOf(
  ctx: { inject?(names: string[], callback: (child: InjectedServices) => void): () => void },
  names: string[],
  callback: (child: InjectedServices) => void,
): () => void {
  const inject = ctx.inject
  if (typeof inject !== 'function') return () => undefined
  // A body that threw is caught here, and only here.
  //
  // Both injections run from inside the effect app-cordis runs to load this entry. inject() resolves
  // a *mock* when some of the names are absent, and a mock whose miss handler was not written yet
  // throws -- even from a property read this file never asked about, which is how a TypeError on
  // `target` took the whole entry down and the icon with it. The rule this file already states is
  // that the plugin must activate on a DSH with no carrier and draw dashes there; a dashed icon is
  // still an icon, but a throw is nothing at all, and the user sees the plugin disappear.
  //
  // Catching costs the route: where inject succeeds, handle() is registered and the icon answers.
  // Where it throws, there was no route to be had anyway, and the icon answers the dash -- the same
  // answer it gives on a DSH that predates connection. Silently, because a user cannot act on
  // "your other service's mock was incomplete".
  try {
    return inject.call(ctx, names, callback)
  } catch {
    return () => undefined
  }
}

/**
 * How far the pool has been read, in the source's own words.
 *
 * `SourceFacts` keeps each member optional, and that is enough for "one provider has no reading".
 * It is not enough for "nobody has read the pool yet" once `accounts ?? []` has turned the absence
 * into a list: from then on every count is a confident zero. So the third answer travels beside the
 * list instead of being inferred from it, and the badge prints a dash for it.
 */
export type MutableFacts = { -readonly [K in keyof SourceFacts]: SourceFacts[K] } & {
  reading?: 'unread' | 'read' | 'empty'
}

/**
 * The one account a single stored key amounts to.
 *
 * An empty list when the seam said there is no key: that is a reading too, and the icon draws 0/0
 * for it on purpose. `undefined` only when the state is not an answer about the pool at all --
 * `refused` and `unavailable` mean the question did not get through, and reporting "empty" on the
 * pool's behalf would be exactly the lie U-06 names.
 */
export function accountFrom(state: KeyState): readonly Account[] | undefined {
  if (state.kind === 'configured') {
    // Only the members an Account can carry without inventing any. No keyIdMasked: describe() never
    // returns a preview for env layers, and inventing one is the lie key-store.ts rule 3 prevents.
    return [
      {
        providerId: 'amd',
        accountAlias: AMD_KEY_REF_NAME,
        keyIdMasked: '',
        enabled: true,
        // Empty, not filled: nothing in this file has read the account's limits, and a number here
        // would be the plugin's own guess wearing an Account's clothes (docs/03).
        limits: {},
        status: 'available',
      },
    ]
  }
  if (state.kind === 'absent') return []
  return undefined
}

/**
 * The pool, merged from the main reference and the stored account rows.
 *
 * The main reference keeps its own reading (accountFrom), and every stored account
 * adds one row on top of it. A configured extra is a live account; an unconfigured
 * extra is a slot the pool owns with nothing in it, and it says so as enabled:false
 * rather than disappearing -- the config names the account, so the pool counts it,
 * and the icon's 0/2 over a keyless slot is the sentence a missing key needs.
 *
 * `undefined` only when the main reading is not an answer about the pool at all
 * (refused / unavailable): the seam that would have read the extras is the same one
 * that did not answer, and a pool built from a dead seam is a pool nobody counted.
 */
export function poolAccounts(
  main: KeyState,
  extras: Array<{ readonly ref: string; readonly alias: string; readonly provider: ProviderId; readonly state: KeyState }>,
): readonly Account[] | undefined {
  const base = accountFrom(main)
  if (base === undefined) return undefined
  const rows: Account[] = [...base]
  for (const extra of extras) {
    if (extra.state.kind !== 'configured') continue
    rows.push({
      providerId: extra.provider,
      accountAlias: extra.alias,
      // keyIdMasked stays empty for the same reason the main row's does: describe()
      // only carries a preview for the file layer, and inventing a masked id is the
      // lie key-store.ts rule 3 exists to prevent.
      keyIdMasked: '',
      enabled: true,
      limits: {},
      status: 'available',
    })
  }
  return rows
}

/**
 * Read the pool: the main reference and every stored account reference, each kept
 * current by its own watch, merged into facts.accounts whenever any one answers.
 *
 * One disposer for all of them, so a disabled plugin leaves no watcher behind on
 * any reference. The main reading also drives keyLayer and the onRead callback:
 * those two belong to "the" key the icon has always painted, and the extras are
 * news for the pool, not for that line.
 *
 * The first read per reference happens inside watchKeyStatus, so a pool with three
 * stored accounts costs three seam reads at arm -- and nothing until the seam says
 * one of them moved.
 */
export function watchPoolInto(
  context: KeyContext,
  facts: MutableFacts,
  config: MultipoolConfig,
  onRead?: (status: KeyStatus) => void,
): () => void {
  const extras = config.accounts
  const states = new Map<string, KeyState>()
  let mainState: KeyState | undefined
  const disposers: Array<() => void> = []

  const merge = (): void => {
    if (mainState === undefined) return
    const pool = poolAccounts(
      mainState,
      extras.map(entry => ({
        ref: entry.ref,
        alias: entry.alias,
        provider: entry.provider,
        // A reference whose first read has not landed is not "absent" -- it is
        // "unread". poolAccounts skips unconfigured rows anyway, and the moment
        // its watch answers, merge runs again with the real state.
        state: states.get(entry.ref) ?? { kind: 'absent' },
      })),
    )
    if (pool === undefined) return
    facts.accounts = pool
    // The layer rides with the main reading, on the same answer: extras report
    // whether they are configured, not where they came from.
    facts.keyLayer = mainState.kind === 'configured' ? mainState.layer : undefined
  }

  const mainOnRead = (status: KeyStatus): void => {
    if (status.kind !== 'read') return
    mainState = status.state
    merge()
    onRead?.(status)
  }
  disposers.push(watchKeyStatus(context, mainOnRead, AMD_KEY_REF_NAME))

  for (const extra of extras) {
    // The main reference is already covered; a stored row that names it would
    // double-watch the same value and double-read the seam for one paint.
    if (extra.ref === AMD_KEY_REF_NAME) continue
    disposers.push(
      watchKeyStatus(
        context,
        status => {
          if (status.kind !== 'read') return
          states.set(extra.ref, status.state)
          merge()
        },
        extra.ref,
      ),
    )
  }

  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}

/**
 * Ask the seam for the key right now, and write the answer where the next paint will find it (T-2-f).
 *
 * The page's settings section used to open with "no one has read this yet" and no way to stop being
 * that. This is that way, and it is the same three lines reportKeyInto() uses once the seam hands
 * its first answer: from the state, or undefined when the state is not an answer about the pool.
 *
 * Returns false for every answer that is not a reading. A form that printed "empty" over a refused
 * seam would be describing the store's health as the user's pool, which is the mistake U-06 names
 * one level up.
 */
async function readSeamNow(
  seam: CredentialSeam | undefined,
  facts: MutableFacts,
  onRead?: (status: KeyStatus) => void,
): Promise<boolean> {
  if (seam === undefined) return false
  const status = await readKeyStatus({ credentials: seam })
  if (status.kind !== 'read') return false
  // The main reading decides whether this ask got a reading; the pool itself is
  // watchPoolInto's, and an ask that refreshed the layer does not rebuild the pool
  // -- two writers of facts.accounts would race, and the later write would win a
  // coin flip the page has no way to see.
  if (accountFrom(status.state) === undefined) return false
  facts.keyLayer = status.state.kind === 'configured' ? status.state.layer : undefined
  if (status.state.kind !== 'configured') return false
  // Was there a key, or did the question fail? accountFrom() answers [] for `absent` -- "there is
  // no key" is a reading, and the settings page is right to print it -- but a request needs a
  // value, so a missing key is not a successful ask. The seam's own sentence still reaches the
  // page through onRead above; this line only decides whether the test endpoint got a reading.
  if (onRead !== undefined) onRead(status)
  return true
}

/**
 * One upstream reading, on the user's say-so (T-2-f).
 *
 * The floor is per provider and checked here rather than in usage.ts so the caller that remembers
 * the last attempt is the only thing that has to change: a form pressing twice in a second gets
 * `tooSoon` back and no request, which is what keeps a button from being an accidental poller.
 *
 * The reading goes into `facts.usage` only when one came back. A failed attempt leaves the map
 * exactly as it was: the old number is still what the account said, and its own `usageFetchedAt`
 * says how old it is. Overwriting it with an error would blank a true number into a blank page.
 */
async function askUsage(
  providerId: ProviderId,
  seam: CredentialSeam | undefined,
  nowMs: () => number,
  lastAttemptMs: () => number | undefined,
  stamp: (atMs: number) => void,
  facts?: MutableFacts,
  readFromSeam?: () => Promise<boolean>,
): Promise<UsageAttempt> {
  // Where the key is, asked before what it cost. The test button is the one surface that touches
  // both halves, so it is the one place a first press can learn the layer: resolve()/describe()
  // is a store read with no request behind it, it charges nothing, and it is not the number --
  // the 60-second floor below is about the number, and this must not borrow it.
  //
  // Read on every ask, not once and carried: a reading made inside the minute still names a place
  // for the page to print, and the store is the only thing that can say where that place is now.
  // Caching it would print yesterday's location beside today's number -- the same slide into "a
  // fact about the number" that the two refusals above were split to avoid.
  const stale = lastAttemptMs()
  const insideFloor = stale !== undefined && nowMs() - stale < USAGE_POLL_FLOOR_MS
  let layer = facts?.keyLayer
  if (readFromSeam !== undefined) {
    await readFromSeam()
    layer = facts?.keyLayer
  } else if (!insideFloor && seam !== undefined && typeof seam.describe === 'function') {
    const info = await seam.describe(AMD_KEY_REF_NAME).catch(() => undefined)
    if (info !== undefined && info !== null && typeof info.source === 'string') layer = info.source
  }
  const attempt = await readAmdUsage({
    providerId,
    seam,
    reference: AMD_KEY_REF_NAME,
    nowMs: nowMs(),
    ...(lastAttemptMs() === undefined ? {} : { lastAttemptMs: lastAttemptMs() as number }),
    ...(facts?.usage?.[providerId] === undefined ? {} : { previous: facts.usage[providerId] as UsageResult }),
    // The layer comes from the seam's own answer, resolved beside the key: it is a fact about
    // where the reading was taken from, and the page may only name it on a reading that is new.
    ...(layer === undefined ? {} : { layer }),
  })
  if (!attempt.tooSoon) stamp(attempt.atMs)
  if (facts !== undefined && attempt.usage !== null) {
    // A reading replaces this provider's entry; a failure keeps whatever was there (withProviderUsage
    // deletes on null, so a first-ever failure leaves the map without the key rather than with a zero).
    facts.usage = withProviderUsage(facts.usage, providerId, attempt.usage)
  }
  return attempt
}

/** The channel's lifetime is the plugin's lifetime. */
export function apply(
  ctx: {
    effect(callback: () => () => void): () => void
    inject?: (names: string[], callback: (child: InjectedServices) => void) => () => void
    /**
     * The host's event registration, typed the way the credentials seam types it (one
     * generic registration). The intercept layer listens on the `llm/stream` waterfall
     * through this, so every model call the host makes -- the agent loop's and the
     * plugin's own -- is observed without rewriting a service any other context holds.
     */
    on?: (name: string, listener: (...args: readonly unknown[]) => void) => unknown
    /**
     * Read a service from the store without the inject requirement: returns the
     * service value, or undefined when it was never provided. A context that does
     * not carry this method (a test) simply has no config editor, which the page
     * then reports as "cannot be saved in this profile" instead of guessing.
     */
    get?: (name: string) => ConfigEditorLike | undefined
    /** The fiber this plugin runs on; its `entry` is the profile row the config lives on. */
    fiber?: { readonly entry?: { options: { readonly id: string; readonly config?: unknown } } }
  },
  options: HostOptions = {},
): () => void {
  const nowMs = options.nowMs ?? (() => createSystemClock().now())
  return ctx.effect(() => {
    // The one object the seam writes into. It starts as NOTHING_READ -- every member absent, none
    // zero -- and only a read that came back may change it, because `reading()` is derived from
    // `accounts` being undefined here and nowhere else.
    const facts: MutableFacts = { ...(options.facts ?? NOTHING_READ) }

    // The stored config. In real DSH the loader hands the whole profile row here as `options`,
    // and in a test it is the HostOptions object; mergeMultipoolConfig is total, so it reads the
    // four blocks (global / dashboard / dsh / providers) from whichever one it is and defaults
    // the rest, ignoring the server / facts / port keys it does not own. This is why P1 made
    // the merge total rather than a strict schema: the same argument is a config in production
    // and a test fixture in a test, and neither may throw.
    const config = mergeMultipoolConfig(options)
    // The two toggles that used to live in memory only now come from the config, so they
    // survive a restart. Writing them (the settings page) rewrites the config; DSH then
    // restarts this plugin and this line re-reads the new value.
    facts.rejectOnBudgetExhausted = config.global.rejectOnBudgetExhausted
    facts.dashboardMode = config.dashboard.mode === 'overlay'
    // The one policy both the rail and the gate run on, so a user-raised RPM override moves
    // the printed number and the enforced budget together instead of drifting.
    const policy = policyFromConfig(config)

    // The intercept layer owns the gate, the metrics store, and the llm/stream
    // waterfall listener. It reads/writes the same `facts` object apply() uses, so
    // the channel source and the request recorder see one consistent view.
    //
    // Guard: the listener registers itself on the fiber through ctx.on, and a
    // context that predates event registration simply has no such method. That is
    // a missing seam, not an error: the fallback hooks below still answer real
    // data through the key store, they just do not record new requests.
    let interceptDisposer: (() => void) | undefined
    let interceptHooks: SourceHooks | undefined
    if (ctx.inject !== undefined) {
      try {
        // createIntercept is synchronous: no top-level awaits, everything async is lazy.
        // The seam getter closes over the `let seam` below, which the credentials
        // injection assigns. Reading it this late is deliberate: the observer must
        // still name a key that the host delivers after this construction ran, and
        // the single injection stays where it has always lived -- in this function.
        const intercept = createIntercept(
          {
            effect: ctx.effect,
            inject: ctx.inject,
            on: ctx.on,
          },
          { facts, nowMs, policy, seam: () => seam, quotaNotify: config.global.quotaNotify },
        )
        interceptDisposer = intercept.disposer
        interceptHooks = intercept.hooks
      } catch {
        // ctx.on threw (a disposed fiber refuses registration); seam-only hooks below still work.
      }
    }

    // Both hooks read the current `seam` and `lastAttemptMs` when they are called, so they see a
    // service injected after this line. Whether they are *offered* is decided per request in
    // channel.ts: an install with no provider has no `readFromSeam` key at all, which is that
    // module's refusal, rather than a wrapper that is present and throws.
    let seam: CredentialSeam | undefined
    let lastAttemptMs: number | undefined

    // Fallback hooks when the fiber offers no event registration: they still answer real data
    // through the seam, they just don't record new requests from the stream.
    const hooks: SourceHooks = interceptHooks
      ? { ...interceptHooks, readConfig: () => config }
      : {
      readFromSeam: () => readSeamNow(seam, facts, onKeyStatus),
      testUsage: (providerId: ProviderId) =>
        askUsage(
          providerId,
          seam,
          nowMs,
          () => lastAttemptMs,
          stamp => {
            lastAttemptMs = stamp
          },
          facts,
          () => readSeamNow(seam, facts, onKeyStatus),
        ),
      readUsage: (providerId: ProviderId) =>
        askUsage(
          providerId,
          seam,
          nowMs,
          () => lastAttemptMs,
          stamp => {
            lastAttemptMs = stamp
          },
          facts,
          () => readSeamNow(seam, facts, onKeyStatus),
        ),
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
          seam,
          reference: AMD_KEY_REF_NAME,
          nowMs: nowMs(),
          lastAttemptMs,
        }),
      // The merged config is an in-memory fact: the settings page asks once when the
      // section opens so its four blocks pre-fill from what is actually stored.
      readConfig: () => config,
    }

    const source: ChannelSource = channelSourceFrom(facts, nowMs, hooks)
    // The rail prints the same budget the gate enforces: computed from the policy this
    // config implies, not from the shipped constant, so the two halves cannot drift apart
    // once a user has raised (or lowered) an RPM override.
    const budget: IconBudget = computeBudget({ policy, headerRemaining: null })
    const channel = openChannel({ source, budget })
    const drops: Array<() => void> = []

    const server = options.server
    if (server === undefined) {
      drops.push(injectOf(ctx, [WEB_SERVER_SERVICE], child => {
        const webServer = child.webServer
        if (webServer === undefined) return
        drops.push(serveOn(webServer, channel, channel.source))
      }))
    } else {
      drops.push(serveOn(server, channel, channel.source))
    }

    // Asked for unconditionally, which is the point of T-2-b's last leg. This injection used to be
    // armed only when a reader or a writer had been handed in, and an install the user merely enabled
    // hands in neither -- so the seam was never resolved, the facts never said who was there, and the
    // icon painted 0/0: a confident number about a pool nobody had looked .A reason to
    // paint is a reason to read, and the icon always has one.
    const onKeyStatus = options.onKeyStatus
    // The seam is assigned here and read by `hooks` at request time, so the route above and this
    // service need no ordering between them.
    drops.push(injectOf(ctx, [CREDENTIALS_SERVICE], child => {
      // The seam arrives here, possibly long after the route was claimed: `hooks` reads this
      // variable when it is called, so it sees whatever this line last assigned.
      seam = child.credentials
      // No seam at all stays indistinguishable from one that has not answered yet, and both read as
      // 'unread' downstream. That is deliberate: "I could not tell" is not "there are none".
      if (seam === undefined) return
      // The pool watch owns facts.accounts: the main reference plus every stored
      // account, each on its own watch, merged whenever any one answers.
      drops.push(watchPoolInto(child, facts, config, onKeyStatus))
      // The write half is handed to the page, not used here. apply() still writes nothing itself.
      if (options.acceptsWrites !== false) {
        const writes = writesFor(ctx, seam, config)
        channel.offer({
          ...writes,
          // The settings section flips this toggle; the intercept layer reads it on every AMD
          // request. Writing it into shared `facts` keeps both halves on the same value without
          // a second round-trip.
          rejectOnBudgetExhausted: (value: boolean) => {
            facts.rejectOnBudgetExhausted = value
            return Promise.resolve({ ok: true, value: true })
          },
          // The settings section flips this toggle; the panel reads it to decide whether
          // to open the shell immersion overlay instead of drawer-only. Writing into
          // shared `facts` keeps both halves on the same value.
          dashboardMode: (value: boolean) => {
            facts.dashboardMode = value
            return Promise.resolve({ ok: true, value: true })
          },
          // The full settings document, through the config editor, which restarts this
          // plugin so apply() re-reads the value. The two toggles above are not
          // persisted separately: they live in the document's global block, so a
          // save-config that carries them is the only write that survives a reboot.
          saveConfig: (document: unknown) => saveMultipoolConfig(ctx, document),
        })
      }
    }))

    if (interceptDisposer !== undefined) drops.push(interceptDisposer)

    return () => {
      for (const drop of drops.reverse()) drop()
      channel.close()
    }
  })
}

export { NOTHING_READ, channelSourceFrom, type SourceFacts } from './source.js'

export {
  AMD_KEY_REF,
  CREDENTIALS_SERVICE,
  KEY_UPDATED_EVENT,
  clearKeyStatus,
  readKeyStatus,
  watchKeyStatus,
  writeKeyStatus,
  type KeyContext,
  type KeyStatus,
  type KeyWriteOutcome,
} from './credentials.js'
export { AMD_KEY_REFS, KNOWN_LAYERS, describeFailure, describeKey, forgetAmdKey, keyStateOf, saveAmdKey, saveKey, type AmdKeyRef, type CredentialSeam, type KeyState, type KeyWrite } from './key-store.js'

export {
  CHANNEL,
  ENDPOINT_COMMAND,
  ENDPOINT_DASHBOARD,
  ENDPOINT_READING,
  ENDPOINT_SNAPSHOT,
  ENDPOINT_TEST,
  answerOf,
  buildPublishedView,
  openChannel,
  routeOf,
  serveOn,
  type BridgeAnswer,
  type BridgeRequest,
  type BridgeResponse,
  type Channel,
  type ChannelHandle,
  type ChannelSource,
  type IconBudget,
  type OpenChannelOptions,
  type PublishedView,
  type Route,
  type RouteServer,
} from './channel.js'

// New exports for the intercept layer (T-3-c)
export { createIntercept, type InterceptOptions, type InterceptHandle } from './intercept-index.js'