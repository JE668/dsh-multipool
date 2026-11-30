/**
 * The plugin's persisted configuration, as a library (docs/05 section 5, ADR-11).
 *
 * Why it is a pure module and not a DSH Config schema: the profile cannot resolve
 * `@deepseek-ai/schemastery`, so the "declare a schema and let the settings UI render
 * it" path is closed. This file is what remains of that path with the rendering cut
 * away -- the shape, the defaults, the merge, and the gate. The host persists it with
 * the config editor; the page draws it. Neither half owns the numbers, this file does,
 * for the same reason the AMD bounds live in amd-settings.ts: fixtures can run the
 * gate without a live profile, and the numbers are written down once.
 *
 * Merge is total. The stored document is YAML a human can edit between restarts, so
 * `mergeMultipoolConfig` takes `unknown` and answers a complete config no matter what
 * arrives: a wrong-typed field falls back to its default, an unknown key is dropped,
 * nothing throws. A config that refuses to load is worse than a config that loads with
 * one field defaulted -- the first makes the whole icon dash.
 */
import type { ProviderId } from './contract.js';
import { type Rejection } from './amd-settings.js';
import { type AdmissionPolicy } from './admission.js';
/** Where a default comes from, so a form can print "default 20" without re-reading the doc. */
export declare const SETTING_SOURCES: {
    readonly amdRpmAccount: "docs/02-CONSTRAINTS.md section 1.4";
    readonly amdRpmKey: "docs/02-CONSTRAINTS.md section 1.1";
    readonly amdConcurrency: "docs/02-CONSTRAINTS.md section 1.1";
    readonly globalBlock: 'docs/05-UI.md section 5.2';
    readonly dashboardBlock: 'docs/05-UI.md section 5.3';
    readonly dshBlock: 'docs/05-UI.md section 5.4';
};
export interface GlobalConfig {
    /** Sticky session routing (04 section 3.2). Off means leastLoad on every request. */
    readonly stickyEnabled: boolean;
    /** Idle time after which a session stops counting as bound, in ms. */
    readonly tStickyIdleMs: number;
    /** Per-provider migration bias; absent entries take 1.0, amd's shipped 3.0 is the default. */
    readonly migrationBias: Partial<Record<ProviderId, number>>;
    /** Longest a caller will sit in queue before the proxy answers 503 itself. */
    readonly maxWaitMs: number;
    /** Attempts per request before a wrapped 429 is answered. */
    readonly maxAttempts: number;
    /** Upper bound of the Retry-After multiplier (04 section 3.3). */
    readonly jitter: number;
    /** How many clients share the account including us; the budget is divided by it. */
    readonly assumedExternalClients: number;
    /**
     * Failover across providers. Default off; the page asks twice before it may turn
     * this on, because it is the one setting that spends another provider's quota.
     */
    readonly crossProviderFailover: boolean;
    /** Quota exhaustion / long cooldown -> a system message into the session (D6). */
    readonly quotaNotify: boolean;
    /**
     * Step 2 gate: refuse AMD requests that the budget cannot admit, instead of letting
     * the upstream answer with a 429. Persisted here because it used to live in memory
     * only and die with the process.
     */
    readonly rejectOnBudgetExhausted: boolean;
}
export interface DashboardConfig {
    /** 'page' is the whole main panel; 'overlay' is the shell immersion layer. */
    readonly mode: 'page' | 'overlay';
    /** Local re-query cadence. It must never trigger an upstream call (docs/05 section 4.3). */
    readonly autoRefreshMs: number;
    /** Event retention, in days. D4: 30. */
    readonly retentionDays: number;
}
export interface DshConfig {
    /** The one field that is applies:'restart'. */
    readonly port: number;
}
export interface AmdProviderConfig {
    /** Per-account requests per minute the plugin admits. Bound: AMD_BOUNDS.rpmAccount (C-01). */
    readonly rpmAccount: number;
    /** Per-key requests per minute. Bound: AMD_BOUNDS.rpmPerKey (C-01). */
    readonly rpmKey: number;
    /** Requests the plugin lets itself send at once per key. Bound: AMD_BOUNDS.concurrencyPerKey (C-01). */
    readonly concurrency: number;
    /** How often the daily quota is re-checked, in minutes. Minimum 1. */
    readonly quotaCheckIntervalMin: number;
    /** Chat/audio/speech/systemone share one sliding window (docs/02 section 1.5). */
    readonly sharedWindow: boolean;
}
export interface NimProviderConfig {
    /** RPM ceiling. docs/02: 40 for the free user plan (not a platform guarantee). */
    readonly rpmLimit: number;
    /** Assume 6 concurrent; the platform does not publish a number. */
    readonly concurrency: number;
    /** Calibrate the local budget from X-RateLimit-* headers when present. */
    readonly trustRateHeaders: boolean;
}
export interface SensenovaProviderConfig {
    /** Starting RPM budget; the adapter adapts it at runtime, hard-capped at 30. */
    readonly initialRpmBudget: number;
    /** Slowdown cooldown multiplier; the resulting cooldown is capped at 30 minutes. */
    readonly slowdownCooldownMult: number;
    /** General pool, 5h credit ceiling. A hand-typed UI ratio, not an enforced limit. */
    readonly pool5hCredits: number;
    /** General pool, weekly credit ceiling. Same nature as pool5hCredits. */
    readonly poolWeekCredits: number;
    /** Flash-Lite dedicated pool, 5h / weekly credit ceilings. */
    readonly flashPool5hCredits: number;
    readonly flashPoolWeekCredits: number;
}
export declare const AGNES_PLANS: readonly ['free', 'lite', 'plus', 'pro', 'max'];
export type AgnesPlan = (typeof AGNES_PLANS)[number];
export interface AgnesProviderConfig {
    /** The plan the account is on. Only 'free' has a documented RPM; the rest is recorded, not derived. */
    readonly plan: AgnesPlan;
    /** RPM ceiling. The free tier is 20 (docs/02); any plan may be hand-tuned. */
    readonly rpmLimit: number;
    /** Whether a credits-remaining query API exists. Unknown -> off. */
    readonly creditsQueryEnabled: boolean;
}
export interface GoogleProviderConfig {
    /** Nothing is editable: the URL is fixed, the key grammar is AIza, the quota resets at 00:00 PT. */
    readonly [field: string]: never;
}
export interface ProviderConfigSet {
    readonly amd: AmdProviderConfig;
    readonly nim: NimProviderConfig;
    readonly sensenova: SensenovaProviderConfig;
    readonly agnes: AgnesProviderConfig;
    readonly google: GoogleProviderConfig;
}
/**
 * One configured account: which credential seam reference holds its key, what the
 * user calls it, and whose pool it draws from. The key itself never appears here --
 * the seam owns it, and a config row that carried it would put a secret in a file a
 * human edits (the six rules, docs/09).
 */
export interface AccountEntry {
    readonly ref: string;
    readonly alias: string;
    readonly provider: ProviderId;
}
export interface MultipoolConfig {
    readonly global: GlobalConfig;
    readonly dashboard: DashboardConfig;
    readonly dsh: DshConfig;
    readonly providers: ProviderConfigSet;
    readonly accounts: readonly AccountEntry[];
}
/**
 * Defaults follow docs/05 section 5.2 row for row, with the AMD overrides taken from
 * the published bounds rather than invented.
 *
 * One discrepancy on record: docs/04 section 3.2 writes the sticky idle TTL as 15
 * minutes, docs/05 section 5.2 as 30. The settings page is the surface this file
 * belongs to, so its default is 30 minutes; the runtime fallback
 * (DEFAULT_AMD_POLICY.tStickyIdleMs) keeps 15 until P2 makes the config authoritative.
 * Flagging it here rather than letting the two docs disagree silently.
 */
export declare function defaultMultipoolConfig(): MultipoolConfig;
/**
 * Fold a stored (possibly hand-edited, possibly partial, possibly wrong-typed)
 * document over the defaults. Total: every input answers a complete config.
 */
export declare function mergeMultipoolConfig(stored: unknown): MultipoolConfig;
export interface SettingsRejection {
    /** Dot path into the config, e.g. 'providers.amd.rpmAccount'. */
    readonly field: string;
    readonly reason: string;
    readonly message: string;
    /** The published number that was broken, so the form prints it without re-reading the doc. */
    readonly bound?: number;
    readonly citation?: {
        doc: string;
        quote: string;
        retrievedOn: string;
    };
}
/**
 * The gate the settings page runs before it offers a write. Returns every problem,
 * not the first one: a form that fixes one field at a time teaches the user the
 * config is a lottery.
 */
export declare function validateMultipoolConfig(cfg: MultipoolConfig): SettingsRejection[];
export type KeyCheck = {
    readonly ok: true;
    readonly value: string; /** A note that does not block saving (NIM cpk-). */
    readonly warning?: string;
} | {
    readonly ok: false;
    readonly rejection: Rejection;
};
/**
 * Key grammar per provider (docs/02 section 1.2 for AMD, section 1.8 for the rest):
 *
 *  - amd: rc- only, the C-02 gate, rejected keys refuse the whole save.
 *  - google: AIza followed by 35 base64url characters, 39 total. The doc's example
 *    writes `AIza-<KEY>`; the dash is a placeholder, the real key has none.
 *  - nim: the doc publishes no prefix. The user's free keys are sk-; cpk- belongs to
 *    enterprise projects, so cpk- is a warning, not a refusal -- a warning is the
 *    strongest move the "doc says nothing" rule allows.
 *  - sensenova, agnes: the docs publish no prefix, so nothing is checked beyond
 *    non-empty.
 */
export declare function validateProviderKey(providerId: ProviderId, raw: string): KeyCheck;
/**
 * The seam reference for account number N of a provider (0-based). The first account
 * keeps the historical name (AMD_API_KEY), so a pre-multi-account profile merges
 * without renaming; the rest append the 1-based index.
 */
export declare function accountRefOf(providerId: ProviderId, index: number): string;
/**
 * The provider a key reference belongs to, by its prefix. `AMD_API_KEY_2` answers `amd`;
 * a reference no provider names answers undefined, which is the write path's refusal --
 * a key that cannot be filed is not saved anywhere, not saved under a guess.
 */
export declare function providerIdOfRef(ref: string): ProviderId | undefined;
/**
 * The free ref for a provider: the lowest index no stored account already claims.
 * For amd, index 0 is the historical main key (AMD_API_KEY, the legacy save command's
 * home), so it is always treated as claimed even when the accounts list does not name
 * it -- a new amd account must land on AMD_API_KEY_1 and out, or it would be allocated
 * the reference the main key already answers to.
 */
export declare function nextAccountRef(providerId: ProviderId, accounts: readonly AccountEntry[]): string;
/**
 * The one AdmissionPolicy this config implies. The AMD overrides are the per-account
 * and per-key RPMs; everything else the policy carries (the 0.85 margin) is not a
 * user setting, so it comes from DEFAULT_AMD_POLICY, not from the page.
 */
export declare function policyFromConfig(cfg: MultipoolConfig): AdmissionPolicy;
/** The base URL a form prints for a provider. Read-only, C-03. */
export declare function baseUrlOf(providerId: ProviderId): string | undefined;
//# sourceMappingURL=settings.d.ts.map