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
import { AMD_BOUNDS, PROVIDER_BASE_URLS, baseUrlIsReadOnly, validateAmdKey, validateConcurrency, validateRpm, } from './amd-settings.js';
import { AGNES_RPM } from './agnes-adapter.js';
import { NIM_CONCURRENCY, NIM_RPM } from './nim-adapter.js';
import { SENSENOVA_ADMIT_RPM, SENSENOVA_ADMIT_RPM_HARD_CAP } from './sensenova-adapter.js';
import { DEFAULT_AMD_POLICY, } from './admission.js';
/** Where a default comes from, so a form can print "default 20" without re-reading the doc. */
export const SETTING_SOURCES = {
    amdRpmAccount: AMD_BOUNDS.rpmAccount.citation.doc,
    amdRpmKey: AMD_BOUNDS.rpmPerKey.citation.doc,
    amdConcurrency: AMD_BOUNDS.concurrencyPerKey.citation.doc,
    globalBlock: 'docs/05-UI.md section 5.2',
    dashboardBlock: 'docs/05-UI.md section 5.3',
    dshBlock: 'docs/05-UI.md section 5.4',
};
export const AGNES_PLANS = ['free', 'lite', 'plus', 'pro', 'max'];
/* ------------------------------------------------------------------ */
/* defaults                                                            */
/* ------------------------------------------------------------------ */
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
export function defaultMultipoolConfig() {
    return {
        global: {
            stickyEnabled: true,
            tStickyIdleMs: 30 * 60_000,
            migrationBias: { amd: 3.0 },
            maxWaitMs: 60_000,
            maxAttempts: 3,
            jitter: 0.15,
            assumedExternalClients: 1.5,
            crossProviderFailover: false,
            quotaNotify: true,
            rejectOnBudgetExhausted: false,
        },
        dashboard: {
            mode: 'page',
            autoRefreshMs: 30_000,
            retentionDays: 30,
        },
        dsh: {
            port: 18_888,
        },
        providers: {
            amd: {
                rpmAccount: 20,
                rpmKey: 30,
                concurrency: 6,
                quotaCheckIntervalMin: 5,
                sharedWindow: true,
            },
            nim: {
                rpmLimit: NIM_RPM,
                concurrency: NIM_CONCURRENCY,
                trustRateHeaders: true,
            },
            sensenova: {
                initialRpmBudget: SENSENOVA_ADMIT_RPM,
                slowdownCooldownMult: 2,
                pool5hCredits: 120_000,
                poolWeekCredits: 1_200_000,
                flashPool5hCredits: 60_000,
                flashPoolWeekCredits: 600_000,
            },
            agnes: {
                plan: 'free',
                rpmLimit: AGNES_RPM,
                creditsQueryEnabled: false,
            },
            google: {},
        },
        accounts: [],
    };
}
/* ------------------------------------------------------------------ */
/* tolerant readers                                                    */
/* ------------------------------------------------------------------ */
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function readNumber(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
function readInt(value, fallback) {
    const n = readNumber(value, fallback);
    return Number.isInteger(n) ? n : fallback;
}
function readBool(value, fallback) {
    return typeof value === 'boolean' ? value : fallback;
}
function readString(value, fallback) {
    return typeof value === 'string' && value.length > 0 ? value : fallback;
}
function readEnum(value, members, fallback) {
    return typeof value === 'string' && members.includes(value)
        ? value
        : fallback;
}
function readProviderIds(value) {
    if (!Array.isArray(value))
        return [];
    return value.filter((v) => typeof v === 'string' && PROVIDER_BASE_URLS[v] !== undefined);
}
/* ------------------------------------------------------------------ */
/* merge                                                               */
/* ------------------------------------------------------------------ */
/**
 * Fold a stored (possibly hand-edited, possibly partial, possibly wrong-typed)
 * document over the defaults. Total: every input answers a complete config.
 */
export function mergeMultipoolConfig(stored) {
    const d = defaultMultipoolConfig();
    const root = isRecord(stored) ? stored : {};
    const g = isRecord(root['global']) ? root['global'] : {};
    const global = {
        stickyEnabled: readBool(g['stickyEnabled'], d.global.stickyEnabled),
        tStickyIdleMs: Math.max(0, readNumber(g['tStickyIdleMs'], d.global.tStickyIdleMs)),
        migrationBias: mergeBias(g['migrationBias'], d.global.migrationBias),
        maxWaitMs: Math.max(0, readNumber(g['maxWaitMs'], d.global.maxWaitMs)),
        maxAttempts: Math.min(10, Math.max(1, readInt(g['maxAttempts'], d.global.maxAttempts))),
        jitter: Math.min(1, Math.max(0, readNumber(g['jitter'], d.global.jitter))),
        assumedExternalClients: Math.max(1, readNumber(g['assumedExternalClients'], d.global.assumedExternalClients)),
        crossProviderFailover: readBool(g['crossProviderFailover'], d.global.crossProviderFailover),
        quotaNotify: readBool(g['quotaNotify'], d.global.quotaNotify),
        rejectOnBudgetExhausted: readBool(g['rejectOnBudgetExhausted'], d.global.rejectOnBudgetExhausted),
    };
    const h = isRecord(root['dashboard']) ? root['dashboard'] : {};
    const dashboard = {
        mode: readEnum(h['mode'], ['page', 'overlay'], d.dashboard.mode),
        autoRefreshMs: Math.max(1_000, readNumber(h['autoRefreshMs'], d.dashboard.autoRefreshMs)),
        retentionDays: Math.min(365, Math.max(1, readInt(h['retentionDays'], d.dashboard.retentionDays))),
    };
    const s = isRecord(root['dsh']) ? root['dsh'] : {};
    const dsh = {
        port: Math.min(65_535, Math.max(1, readInt(s['port'], d.dsh.port))),
    };
    const p = isRecord(root['providers']) ? root['providers'] : {};
    const pa = isRecord(p['amd']) ? p['amd'] : {};
    const pn = isRecord(p['nim']) ? p['nim'] : {};
    const ps = isRecord(p['sensenova']) ? p['sensenova'] : {};
    const pz = isRecord(p['agnes']) ? p['agnes'] : {};
    const providers = {
        amd: {
            rpmAccount: readInt(pa['rpmAccount'], d.providers.amd.rpmAccount),
            rpmKey: readInt(pa['rpmKey'], d.providers.amd.rpmKey),
            concurrency: readInt(pa['concurrency'], d.providers.amd.concurrency),
            quotaCheckIntervalMin: Math.max(1, readInt(pa['quotaCheckIntervalMin'], d.providers.amd.quotaCheckIntervalMin)),
            sharedWindow: readBool(pa['sharedWindow'], d.providers.amd.sharedWindow),
        },
        nim: {
            rpmLimit: readInt(pn['rpmLimit'], d.providers.nim.rpmLimit),
            concurrency: Math.max(1, readInt(pn['concurrency'], d.providers.nim.concurrency)),
            trustRateHeaders: readBool(pn['trustRateHeaders'], d.providers.nim.trustRateHeaders),
        },
        sensenova: {
            initialRpmBudget: readInt(ps['initialRpmBudget'], d.providers.sensenova.initialRpmBudget),
            slowdownCooldownMult: Math.max(1, readInt(ps['slowdownCooldownMult'], d.providers.sensenova.slowdownCooldownMult)),
            pool5hCredits: Math.max(0, readInt(ps['pool5hCredits'], d.providers.sensenova.pool5hCredits)),
            poolWeekCredits: Math.max(0, readInt(ps['poolWeekCredits'], d.providers.sensenova.poolWeekCredits)),
            flashPool5hCredits: Math.max(0, readInt(ps['flashPool5hCredits'], d.providers.sensenova.flashPool5hCredits)),
            flashPoolWeekCredits: Math.max(0, readInt(ps['flashPoolWeekCredits'], d.providers.sensenova.flashPoolWeekCredits)),
        },
        agnes: {
            plan: readEnum(pz['plan'], AGNES_PLANS, d.providers.agnes.plan),
            rpmLimit: readInt(pz['rpmLimit'], d.providers.agnes.rpmLimit),
            creditsQueryEnabled: readBool(pz['creditsQueryEnabled'], d.providers.agnes.creditsQueryEnabled),
        },
        google: {},
    };
    const accounts = mergeAccounts(root['accounts']);
    return { global, dashboard, dsh, providers, accounts };
}
function mergeBias(value, fallback) {
    const out = { ...fallback };
    if (isRecord(value)) {
        for (const id of readProviderIds(Object.keys(value))) {
            const n = value[id];
            if (typeof n === 'number' && Number.isFinite(n) && n >= 1)
                out[id] = n;
        }
    }
    return out;
}
function mergeAccounts(value) {
    if (!Array.isArray(value))
        return [];
    const seen = new Set();
    const out = [];
    for (const row of value) {
        if (!isRecord(row))
            continue;
        const ref = typeof row['ref'] === 'string' ? row['ref'].trim() : '';
        const alias = typeof row['alias'] === 'string' ? row['alias'].trim() : '';
        const provider = row['provider'];
        if (ref.length === 0 || alias.length === 0)
            continue;
        if (typeof provider !== 'string' || PROVIDER_BASE_URLS[provider] === undefined)
            continue;
        if (!/^[A-Z][A-Z0-9_]{2,63}$/.test(ref))
            continue;
        if (seen.has(ref))
            continue;
        seen.add(ref);
        out.push({ ref, alias, provider: provider });
    }
    return out;
}
/**
 * The gate the settings page runs before it offers a write. Returns every problem,
 * not the first one: a form that fixes one field at a time teaches the user the
 * config is a lottery.
 */
export function validateMultipoolConfig(cfg) {
    const out = [];
    const push = (field, reason, message, bound) => {
        out.push({
            field,
            reason,
            message,
            ...(bound === undefined ? {} : { bound: bound.value, citation: bound.citation }),
        });
    };
    // AMD overrides ride the C-01 gate with the published bounds.
    const amd = cfg.providers.amd;
    const vRpmAccount = validateRpm(amd.rpmAccount, AMD_BOUNDS.rpmAccount);
    if (vRpmAccount.ok === false)
        push('providers.amd.rpmAccount', vRpmAccount.rejection.reason, vRpmAccount.rejection.message, vRpmAccount.rejection.bound);
    const vRpmKey = validateRpm(amd.rpmKey, AMD_BOUNDS.rpmPerKey);
    if (vRpmKey.ok === false)
        push('providers.amd.rpmKey', vRpmKey.rejection.reason, vRpmKey.rejection.message, vRpmKey.rejection.bound);
    const vConc = validateConcurrency(amd.concurrency, AMD_BOUNDS.concurrencyPerKey);
    if (vConc.ok === false)
        push('providers.amd.concurrency', vConc.rejection.reason, vConc.rejection.message, vConc.rejection.bound);
    if (amd.quotaCheckIntervalMin < 1)
        push('providers.amd.quotaCheckIntervalMin', 'below the floor', 'the quota check interval is at least 1 minute');
    if (cfg.providers.sensenova.initialRpmBudget > SENSENOVA_ADMIT_RPM_HARD_CAP) {
        push('providers.sensenova.initialRpmBudget', 'above the hard cap', 'the initial RPM budget cannot exceed ' + String(SENSENOVA_ADMIT_RPM_HARD_CAP) + '; the adapter adapts it down from there');
    }
    if (cfg.global.migrationBias.amd !== undefined && cfg.global.migrationBias.amd < 1) {
        push('global.migrationBias.amd', 'below 1', 'a migration bias below 1 means migrating is free, which sticky routing exists to prevent');
    }
    // Every base URL is fixed; the config carries none of them, but the gate still
    // says the word, because a form could one day offer an editable field.
    for (const id of ['amd', 'nim', 'sensenova', 'agnes', 'google']) {
        const check = baseUrlIsReadOnly(id, undefined);
        if (check.ok === false)
            push('providers.' + id + '.baseUrl', 'not the published address', check.rejection.message);
    }
    // Accounts: alias uniqueness per provider is a form concern (a duplicate reads as
    // one account with two keys), so it is checked here, not in merge.
    const aliasSeen = new Map();
    for (const a of cfg.accounts) {
        const set = aliasSeen.get(a.provider) ?? new Set();
        if (set.has(a.alias))
            push('accounts', 'duplicate alias', 'two ' + a.provider + ' accounts are both called "' + a.alias + '"');
        set.add(a.alias);
        aliasSeen.set(a.provider, set);
    }
    return out;
}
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
export function validateProviderKey(providerId, raw) {
    const key = raw.trim();
    if (key.length === 0) {
        return { ok: false, rejection: { field: 'key', rule: 'C-02', reason: 'empty', message: 'a key is required' } };
    }
    switch (providerId) {
        case 'amd': {
            const v = validateAmdKey(key);
            return v.ok ? { ok: true, value: v.value } : { ok: false, rejection: v.rejection };
        }
        case 'google': {
            const body = key.slice(4);
            if (!key.startsWith('AIza') || body.length !== 35 || !/^[A-Za-z0-9_-]{35}$/.test(body)) {
                return {
                    ok: false,
                    rejection: {
                        field: 'key',
                        rule: 'C-02',
                        reason: 'not an AIza key',
                        message: 'Google API keys are AIza followed by 35 characters; the example in the doc writes AIza-<KEY> with the dash as a placeholder',
                    },
                };
            }
            return { ok: true, value: key };
        }
        case 'nim': {
            if (key.startsWith('cpk-')) {
                return {
                    ok: true,
                    value: key,
                    warning: 'cpk- keys belong to NVIDIA enterprise projects; free personal keys usually begin with sk- (docs/02 publishes no NIM prefix, so this is a note, not a refusal)',
                };
            }
            return { ok: true, value: key };
        }
        case 'sensenova':
        case 'agnes':
            return { ok: true, value: key };
        default:
            return { ok: true, value: key };
    }
}
/* ------------------------------------------------------------------ */
/* account refs                                                        */
/* ------------------------------------------------------------------ */
/**
 * The seam reference for account number N of a provider (0-based). The first account
 * keeps the historical name (AMD_API_KEY), so a pre-multi-account profile merges
 * without renaming; the rest append the 1-based index.
 */
export function accountRefOf(providerId, index) {
    const prefix = providerId.toUpperCase() + '_API_KEY';
    return index <= 0 ? prefix : prefix + '_' + String(index);
}
/**
 * The provider a key reference belongs to, by its prefix. `AMD_API_KEY_2` answers `amd`;
 * a reference no provider names answers undefined, which is the write path's refusal --
 * a key that cannot be filed is not saved anywhere, not saved under a guess.
 */
export function providerIdOfRef(ref) {
    if (ref.startsWith('AMD_API_KEY'))
        return 'amd';
    if (ref.startsWith('NIM_API_KEY'))
        return 'nim';
    if (ref.startsWith('SENSENOVA_API_KEY'))
        return 'sensenova';
    if (ref.startsWith('AGNES_API_KEY'))
        return 'agnes';
    if (ref.startsWith('GOOGLE_API_KEY'))
        return 'google';
    return undefined;
}
/**
 * The free ref for a provider: the lowest index no stored account already claims.
 * For amd, index 0 is the historical main key (AMD_API_KEY, the legacy save command's
 * home), so it is always treated as claimed even when the accounts list does not name
 * it -- a new amd account must land on AMD_API_KEY_1 and out, or it would be allocated
 * the reference the main key already answers to.
 */
export function nextAccountRef(providerId, accounts) {
    const claimed = new Set(accounts.filter((a) => a.provider === providerId).map((a) => a.ref));
    if (providerId === 'amd')
        claimed.add(accountRefOf('amd', 0));
    let i = 0;
    while (claimed.has(accountRefOf(providerId, i)))
        i += 1;
    return accountRefOf(providerId, i);
}
/* ------------------------------------------------------------------ */
/* mapping into the admission policy                                   */
/* ------------------------------------------------------------------ */
/**
 * The one AdmissionPolicy this config implies. The AMD overrides are the per-account
 * and per-key RPMs; everything else the policy carries (the 0.85 margin) is not a
 * user setting, so it comes from DEFAULT_AMD_POLICY, not from the page.
 */
export function policyFromConfig(cfg) {
    return {
        rpmAccount: cfg.providers.amd.rpmAccount,
        rpmKey: cfg.providers.amd.rpmKey,
        conservativeFactor: DEFAULT_AMD_POLICY.conservativeFactor,
        assumedExternalClients: cfg.global.assumedExternalClients,
        maxWaitMs: cfg.global.maxWaitMs,
        migrationBias: cfg.global.migrationBias.amd ?? DEFAULT_AMD_POLICY.migrationBias,
        tStickyIdleMs: cfg.global.tStickyIdleMs,
    };
}
/** The base URL a form prints for a provider. Read-only, C-03. */
export function baseUrlOf(providerId) {
    return PROVIDER_BASE_URLS[providerId];
}
//# sourceMappingURL=settings.js.map