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
import { AccountGate, type AdmissionPolicy, type MetricsStore } from '@dsh-multipool/core';
import type { SourceHooks } from './source.js';
import type { CredentialSeam } from './key-store.js';
export interface InterceptOptions {
    readonly facts?: Parameters<typeof import('./source.js').channelSourceFrom>[0];
    readonly nowMs?: () => number;
    /**
     * The admission policy the gate runs on. Defaults to DEFAULT_AMD_POLICY, which is
     * the same policy the rail prints when no config is stored. A stored config makes
     * the page's RPM and concurrency overrides authoritative for both the rail and the
     * gate, so the number the user sees and the number the gate enforces are one.
     */
    readonly policy?: AdmissionPolicy;
    /**
     * Step 2 gate: when true, a `tryAcquire` that returns `ok: false` refuses the call
     * outright -- the adapter is never reached and the call ends in a synthetic 429
     * finish chunk. Defaults to false -- step 1 is read-only: the gate is consulted and
     * its budget observed, but nothing is refused, nothing is delayed, nothing changes
     * a routing decision.
     */
    readonly rejectOnBudgetExhausted?: boolean;
    /**
     * The credential seam, read at request time. apply() owns the single credentials
     * injection in the fiber and hands its getter over here: two injections of one
     * service in one fiber are two claims the host must answer, and the only thing
     * that differs is a bookkeeping line nobody reads. Reading at request time (not
     * caching at construction) means the observer still sees a key that arrives
     * after this line ran. Without a getter the layer injects on its own -- which is
     * how a test that drives createIntercept() directly is expected to run it.
     */
    readonly seam?: () => CredentialSeam | undefined;
    /**
     * D6: when an AMD call ends in an exhausted quota, drop one user-role notice
     * into the session that was sending it. Defaults to true; config.global.
     * quotaNotify carries the settings toggle. The notice goes to one session
     * that hit the wall -- not to every session in the app, which is why it rides
     * the agent/request-error waterfall (payload carries its own agent) instead
     * of a broadcast.
     */
    readonly quotaNotify?: boolean;
}
export interface InterceptHandle {
    readonly disposer: () => void;
    readonly gate: AccountGate;
    readonly store: MetricsStore;
    readonly hooks: SourceHooks;
}
export interface InterceptContext {
    readonly effect: (callback: () => () => void) => () => void;
    readonly inject?: (names: string[], callback: (child: {
        credentials?: CredentialSeam;
    }) => void) => () => void;
    /**
     * The host's event registration (ctx.on). It is one generic registration, shared with
     * the credentials watch -- so it is typed the way that seam types it, not the way one
     * consumer wants. The llm/stream waterfall is registered here, which is what makes the
     * observer live in the same fiber as the agent loop: the listener is removed with the
     * fiber, and no context ever sees a rewritten `llm.stream`.
     */
    readonly on?: (name: string, listener: (...args: readonly unknown[]) => void) => unknown;
}
export interface InterceptStreamOptions {
    readonly provider: string;
    readonly model: string;
    readonly messages: unknown[];
    readonly signal?: AbortSignal;
}
export declare function createIntercept(ctx: InterceptContext, options?: InterceptOptions): InterceptHandle;
//# sourceMappingURL=intercept.d.ts.map