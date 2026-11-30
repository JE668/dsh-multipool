/**
 * The host side of the left-bar icon (docs/05 section 2.3, T-2-b).
 *
 * The browser half runs in the page's module table and cannot call into this process, so what
 * it reads is whatever publish() last built. Nothing else crosses: not the key store, not the
 * scheduler, not the proxy -- except a command, which is one of the two endpoints in here and
 * only runs when the page asks for it (T-2-e).
 *
 * The view reaches the page as an HTTP route under CHANNEL, served by this process's web server.
 *
 * Three earlier designs were tried and all three failed in the same place: each assumed the two
 * halves share something that an application process can only be lent. A window key assumed one
 * global. `connection.rpc` assumed a service the browser half receives, and DSH provides that one
 * only inside its own client bundle, not to a plugin a profile loads. Window events assumed one
 * window -- and dispatchEvent did fire on the renderer's, into a bus this Node process was never
 * subscribed to, so the page reported "6 dispatch returned ; no reply in 4000ms".
 *
 * An HTTP route assumes neither. The page asks for it the way DSH desktop's own shell asks for
 * everything: dsh-app://app/<path> is handed by protocol.handle to forwardWebRequest, which
 * reissues the request against this web server with the Host's own cookie attached, and only for
 * the main frame's origin. The authentication is that cookie, checked by ctx.connection.admit
 * before the route is reached, so this file authenticates nothing and stores nothing -- the same
 * promise credentials.ts makes in its first rule. What it does not get is a push channel: a page
 * asks, and the answer stands until the page asks again.
 *
 * Three rules shape the code below.
 *
 * 1. Publishing happens when the caller says so. There is no timer and no subscription of our
 *    own, because a timer here would eventually become a request the user did not make -- the
 *    same mistake docs/05 section 4.3 bans for the dashboard.
 * 2. Absence stays absent. A provider whose usage endpoint has not answered ships without its
 *    numbers, not with zeroes, so the icon has no zero it could mistake for a reading.
 * 3. A command name we do not know is refused, not ignored. Listing the two that exist makes the
 *    extension surface one line long, so adding a third is a diff someone reviews rather than a
 *    typo that silently does nothing.
 *
 * One property is easy to lose here and was lost once already. Both endpoints return JSON, so
 * nothing on the wire may be a function or a live handle -- which is why CommandOutcome carries a
 * KeyReading and not the KeyStatus it was built from. A test that shares the same process cannot
 * notice the difference, so the shape is narrow on purpose.
 */
import { buildSnapshot, PROVIDER_ORDER, serializeSnapshot, PROVIDER_BASE_URLS, USAGE_POLL_FLOOR_MS, parseUsageResponse, scrubSecrets, } from './vendor/core/index.js';
import { iconViewOf } from './vendor/client-ui/index.js';
/**
 * The path prefix the page asks under, and the two endpoints below it.
 *
 * One segment, no dots and no blanks, because it is also what the renderer spells in a URL and what
 * a second plugin would have to avoid picking. The web server refuses a duplicate prefix outright,
 * so the collision this name could cause is a startup error with a message, not a request answered
 * by the wrong plugin.
 *
 * The payload rule is the one the view itself follows (docs/03): what travels is JSON, never a
 * function, a class instance, or a live handle. Each endpoint names itself in the path (see
 * ENDPOINT_SNAPSHOT and ENDPOINT_COMMAND), so a third endpoint is one more string here and one more
 * branch in answerOf(), not a second event pair to keep in sync.
 */
export const CHANNEL = '/dsh-multipool';
/**
 * The endpoint names the page may ask for, one path segment under CHANNEL.
 *
 * These have kept their spelling across four transports, so the two halves of this repo still speak
 * one vocabulary; and they are the only part of the request the host trusts before it has looked at
 * the payload.
 */
export const ENDPOINT_SNAPSHOT = 'snapshot';
export const ENDPOINT_COMMAND = 'command';
/**
 * Not an endpoint this repo's own page calls: the third is where a *prompt* would go, so the name is
 * taken here to mean "ask the upstream once, on purpose" and documented as such.
 */
export const ENDPOINT_TEST = 'test';
/**
 * T-3-a's dashboard reading, as opposed to T-2-f's pressed one.
 *
 * The same question asked by a timer instead of a person, so it gets its own name: a dashboard
 * that re-renders every few seconds must not be able to look like someone pressed Test, and a
 * press must not be told a poll is waiting. Both go through sources.readUsage and both sit under
 * the same sixty-second floor, because that floor belongs to the upstream, not to the surface
 * that happened to notice it.
 */
export const ENDPOINT_READING = 'reading';
/**
 * The dashboard's curve and table, in one answer (T-3-b).
 *
 * One endpoint rather than two because the two halves are one tick of one poll: split across two
 * names, a page could draw a curve at 10:31:02 and a table at 10:31:05 without either saying so, and
 * a reader comparing them would be comparing two moments while believing they saw one. The cost is
 * that a host must produce both or neither -- which it can, since both come from the same window.
 */
export const ENDPOINT_DASHBOARD = 'dashboard';
export const ENDPOINT_DIAGNOSE = 'diagnose';
/**
 * The persisted settings document, as the settings page needs it to pre-fill its four
 * blocks (global / dashboard / dsh / providers / accounts). Read-only: the write goes
 * through the 'save-config' command, which is the only command that may touch the config
 * row, for the same reason 'save' is the only one that may touch the key seam.
 */
export const ENDPOINT_CONFIG = 'config';
/**
 * Field carrying which provider the test is about. Absent means the one the icon prints numbers for,
 * which today is the only provider with a usage endpoint.
 */
export const TEST_PROVIDER = 'providerId';
/**
 * Refused because this host was built without anything that can reach an upstream.
 *
 * Two codes, not one, because one sentence had been standing in for two different bugs: the page
 * was asking nobody (no ChannelSource reached answerOf, or it had no testUsage), and the page was
 * asking somebody who had no credential service to lend. The first is a wiring bug, the second is a
 * DSH build that provides no credentials -- and until they were separated, both printed identical words.
 */
export const NO_TEST_SOURCE = 'multipool/no-upstream';
/** Refused because the source exists and is wired, but it holds no seam to spend. */
export const NO_TEST_SEAM = 'multipool/no-credential-seam';
/** The ref this plugin stores its one key under; the form's field is named after it. */
export const AMD_KEY_REF_NAME = 'AMD_API_KEY';
/** Refused because the name is not one of the two; nothing was attempted. */
export const COMMAND_UNKNOWN = 'unknown command';
/** Refused because a field does not have the type the command needs; nothing was attempted. */
export const COMMAND_MALFORMED = 'malformed command';
/** Refused because this channel was closed before the command arrived. */
export const COMMAND_CLOSED = 'channel is closed';
/** Refused because this install has no credential service to write through. */
export const COMMAND_NO_WRITES = 'no credential service';
/**
 * Refused because this profile has no config editor, or the context has no row to
 * edit one into. Kept separate from COMMAND_NO_WRITES because the two states are
 * different: the key seam may be present and the profile still unwritable, and a
 * form that printed "no credential service" for a save-config refusal would be
 * describing the wrong door.
 */
export const COMMAND_NO_CONFIG_EDITOR = 'no config editor';
/**
 * Refused because the merged document tripped one or more C-01/C-02 bounds. The
 * message carries every problem, not the first one, so the form prints them all at once.
 */
export const COMMAND_CONFIG_REJECTED = 'rejected';
/**
 * Refused because the editor answered with an error after the document passed the
 * bounds. The editor rolls its own file back on failure, so the profile is left
 * exactly as it was; this half only reports that nothing was written.
 */
export const COMMAND_CONFIG_WRITE_FAILED = 'write failed';
export function buildPublishedView(source, budget, pointsProviderId) {
    const snapshot = buildSnapshot({
        accounts: source.accounts(),
        events: source.events(),
        nowMs: source.nowMs(),
        activeSessions: source.activeSessions(),
        queued: source.queued(),
        usage: source.usage(),
    }, PROVIDER_ORDER);
    // attached is true on purpose: the browser half only calls view() when it found this
    // channel, and this file exists only inside the host. The path that flips it back is
    // the browser's missing-channel branch, which never reaches us.
    const reading = source.reading();
    const view = iconViewOf({ snapshot, budget, pointsProviderId, attached: true, reading });
    // The list and the claim about it travel together. serializeSnapshot() cannot carry this -- it
    // counts accounts, and a count of zero is the same number whether the pool was read or not.
    // Absent rather than undefined-valued: a channel with no seam is a shape without the member, and
    // spreading `{ keyLayer: undefined }` into every answer would make "cannot tell" look like "was
    // asked and said nothing" to a page that only checks for the key's presence.
    const layer = source.keyLayer === undefined ? undefined : source.keyLayer();
    return layer === undefined
        ? { snapshot, reading, view, wire: serializeSnapshot(snapshot) }
        : { snapshot, reading, view, layer, wire: serializeSnapshot(snapshot) };
}
/** The name a command request carries. One field, because there is one question. */
const COMMAND_NAME = 'name';
const COMMAND_KEY = 'key';
const COMMAND_VALUE = 'value';
const COMMAND_DOCUMENT = 'document';
const COMMAND_REF = 'ref';
const COMMAND_PROVIDER = 'provider';
const COMMAND_ALIAS = 'alias';
/**
 * Every command name this channel answers -- the write ones, three of them.
 *
 * 'test' is deliberately not here. It is an endpoint of its own (ENDPOINT_TEST), answered by
 * answerOf() with the source in hand, because it is not a write and must keep working on an install
 * with no credential service at all. Adding it to this list once made { name: 'test' } stop being
 * "unknown command" and start being "test is not a write": a right sentence in the wrong mouth,
 * from a table that should never have learned the word.
 */
const KNOWN_COMMANDS = [
    'save',
    'forget',
    'reject-on-budget-exhausted',
    'dashboard-mode',
    'save-config',
    'save-key',
    'forget-key',
    'add-account',
    'remove-account',
];
/**
 * Run one command, or say why it cannot run.
 *
 * The order matters: closed, then unknown, then no-service. An install with no credential service
 * still refuses a typo as a typo, and does not reach the write path to find out. A refusal carries
 * no `status` -- it did not read, and a status here would be a claim about the seam made without
 * asking it.
 */
async function dispatch(request, writes, isClosed) {
    if (isClosed())
        return { ok: false, reason: COMMAND_CLOSED };
    const fields = request !== null && typeof request === 'object'
        ? request
        : undefined;
    const name = fields === undefined ? undefined : fields[COMMAND_NAME];
    if (typeof name !== 'string' || !KNOWN_COMMANDS.includes(name)) {
        return { ok: false, reason: COMMAND_UNKNOWN };
    }
    if (writes === undefined)
        return { ok: false, reason: COMMAND_NO_WRITES };
    if (name === 'forget')
        return await writes.forget();
    if (name === 'reject-on-budget-exhausted') {
        const value = fields === undefined ? undefined : fields[COMMAND_VALUE];
        if (typeof value !== 'boolean')
            return { ok: false, reason: COMMAND_MALFORMED };
        return await writes.rejectOnBudgetExhausted?.(value) ?? { ok: false, reason: COMMAND_NO_WRITES };
    }
    if (name === 'dashboard-mode') {
        const value = fields === undefined ? undefined : fields[COMMAND_VALUE];
        if (typeof value !== 'boolean')
            return { ok: false, reason: COMMAND_MALFORMED };
        return await writes.dashboardMode?.(value) ?? { ok: false, reason: COMMAND_NO_WRITES };
    }
    if (name === 'save-config') {
        // The document is passed through exactly as the page built it: dispatch validates the
        // field's presence, the host (index.ts) runs the C-01/C-02 gate and the merge before
        // anything is written. This layer must not re-validate the document's contents, which
        // is the same division of labour as 'save' above, where the key text reaches the store
        // unexamined.
        const document = fields === undefined ? undefined : fields[COMMAND_DOCUMENT];
        if (document === undefined)
            return { ok: false, reason: COMMAND_MALFORMED };
        return await writes.saveConfig?.(document) ?? { ok: false, reason: COMMAND_NO_WRITES };
    }
    if (name === 'save-key') {
        // ref names the provider the value is checked as; key is the value itself. Both
        // must be non-empty strings for the write to be a write at all.
        const ref = fields === undefined ? undefined : fields[COMMAND_REF];
        const key = fields === undefined ? undefined : fields[COMMAND_KEY];
        if (typeof ref !== 'string' || ref === '' || typeof key !== 'string') {
            return { ok: false, reason: COMMAND_MALFORMED };
        }
        return await writes.saveKey?.(ref, key) ?? { ok: false, reason: COMMAND_NO_WRITES };
    }
    if (name === 'forget-key') {
        const ref = fields === undefined ? undefined : fields[COMMAND_REF];
        if (typeof ref !== 'string' || ref === '')
            return { ok: false, reason: COMMAND_MALFORMED };
        return await writes.forgetKey?.(ref) ?? { ok: false, reason: COMMAND_NO_WRITES };
    }
    if (name === 'add-account') {
        const provider = fields === undefined ? undefined : fields[COMMAND_PROVIDER];
        const alias = fields === undefined ? undefined : fields[COMMAND_ALIAS];
        // alias must be a non-empty string; provider is checked by the host against the
        // five it stores, because this layer would invent a word for the sixth if it tried.
        if (typeof provider !== 'string' || provider === '' || typeof alias !== 'string' || alias.trim() === '') {
            return { ok: false, reason: COMMAND_MALFORMED };
        }
        return await writes.addAccount?.(provider, alias) ?? { ok: false, reason: COMMAND_NO_WRITES };
    }
    if (name === 'remove-account') {
        const ref = fields === undefined ? undefined : fields[COMMAND_REF];
        if (typeof ref !== 'string' || ref === '')
            return { ok: false, reason: COMMAND_MALFORMED };
        return await writes.removeAccount?.(ref) ?? { ok: false, reason: COMMAND_NO_WRITES };
    }
    // The key text is passed through as the store will see it: this layer validates the name, not
    // the value, and key-store.ts is where docs/02 section 1.2 and 1.9 decide what a key may be.
    const key = fields === undefined ? undefined : fields[COMMAND_KEY];
    if (typeof key !== 'string')
        return { ok: false, reason: COMMAND_MALFORMED };
    return await writes.save(key);
}
/**
 * Opens the channel and returns the handle.
 *
 * Nothing is installed on the page here: `apply` closes over the handle and registers it with
 * `connection.rpc.handle`, which is the thing that admits a caller. This function only decides
 * what the two endpoints answer.
 */
export function openChannel(options) {
    const pointsProviderId = options.pointsProviderId === undefined
        ? null
        : options.pointsProviderId;
    let writes = options.writes;
    let last = null;
    let closed = false;
    const build = () => buildPublishedView(options.source, options.budget, pointsProviderId);
    return {
        source: options.source,
        command(request) {
            return dispatch(request, writes, () => closed);
        },
        offer(next) {
            if (closed)
                return;
            writes = next;
        },
        publish() {
            last = build();
            return last;
        },
        isPublished() {
            return last !== null;
        },
        published() {
            return last;
        },
        close() {
            closed = true;
            last = null;
        },
    };
}
/**
 * The endpoint table: one JSON payload per endpoint name, one JSON answer.
 *
 * `payload` arrives already parsed out of a request body. Both endpoints answer in the envelope the
 * page parses -- { ok, value } or { ok: false, error } -- and no answer may carry a function, a class
 * instance, or a live handle (that is what KeyReading rather than KeyStatus is for below).
 *
 * An unknown endpoint is refused by name. Rule 3 one level up: the set of endpoints is the whole
 * surface a page can reach, so it stays a list somebody reads.
 */
export function answerOf(handle, source) {
    return async (endpoint, payload) => {
        if (endpoint === ENDPOINT_SNAPSHOT) {
            const built = handle.publish();
            // The layer travels with the view, and only when there is one to send: a page that receives
            // `layer: undefined` cannot tell "no layer was reported" from "this host never reports layers",
            // and the second is a fact about a host nobody has met.
            return built.layer === undefined
                ? { ok: true, value: { view: built.view, reading: built.reading } }
                : { ok: true, value: { view: built.view, reading: built.reading, layer: built.layer } };
        }
        if (endpoint === ENDPOINT_COMMAND) {
            // The payload is { request } rather than the request itself: a command with no fields
            // (`{}`) and a command that never arrived (`undefined`) then stay two different answers,
            // and dispatch() gets to decide which of them is malformed.
            const request = payload !== null && typeof payload === 'object'
                ? payload.request
                : undefined;
            return { ok: true, value: await handle.command(request) };
        }
        if (endpoint === ENDPOINT_TEST && source !== undefined && source.testUsage !== undefined) {
            // The one endpoint that leaves this process and comes back with somebody else's words. The
            // words are spoken by the seam's holder, so this branch only decides which question to put to
            // it -- a provider id, or the one this channel prints numbers for.
            const asked = payload !== null && typeof payload === 'object'
                ? payload[TEST_PROVIDER]
                : undefined;
            const providerId = typeof asked === 'string' && asked !== '' ? asked : 'amd';
            return { ok: true, value: await source.testUsage(providerId) };
        }
        if (endpoint === ENDPOINT_DASHBOARD && source !== undefined && source.readDashboard !== undefined) {
            // Both halves come out of one call, so they are one moment. The page may draw them slowly,
            // but it cannot be handed a curve from before the table it is comparing it with.
            return { ok: true, value: source.readDashboard() };
        }
        if (endpoint === ENDPOINT_DIAGNOSE && source !== undefined && source.diagnose !== undefined) {
            const asked = payload !== null && typeof payload === 'object'
                ? payload[TEST_PROVIDER]
                : undefined;
            const providerId = typeof asked === 'string' && asked !== '' ? asked : 'amd';
            return { ok: true, value: await source.diagnose(providerId) };
        }
        if (endpoint === ENDPOINT_CONFIG && source !== undefined && source.readConfig !== undefined) {
            // Read-only: the write goes through the 'save-config' command, and this answer is
            // the merged, defaulted config apply() actually runs on -- so the page always sees
            // the effective value, not the raw stored document with its holes in it.
            return { ok: true, value: source.readConfig() };
        }
        if (endpoint === ENDPOINT_READING && source !== undefined && source.readUsage !== undefined) {
            const asked = payload !== null && typeof payload === 'object'
                ? payload[TEST_PROVIDER]
                : undefined;
            const providerId = typeof asked === 'string' && asked !== '' ? asked : 'amd';
            return { ok: true, value: await source.readUsage(providerId) };
        }
        if (endpoint === ENDPOINT_READING) {
            // Its own refusal, and a different causal claim than the test one makes: readUsage missing
            // means the timer's door was never fitted, so nothing was asked -- and reading.ts is the only
            // caller, which is why this is still ok:false rather than a reading of null.
            if (source !== undefined) {
                return {
                    ok: false,
                    error: {
                        code: NO_TEST_SEAM,
                        message: 'this host has a source but no one in it can read an upstream',
                    },
                };
            }
            return {
                ok: false,
                error: { code: NO_TEST_SOURCE, message: 'this host cannot read an upstream anything' },
            };
        }
        if (endpoint === ENDPOINT_TEST) {
            // Reached only when the wiring above declined to match. Which of the two it was is the whole
            // difference between a mistake in this file and a shape of the running install, so it is not
            // flattened into one sentence: a source that is there but silent means its testUsage was never
            // attached (a wiring bug); no source at all means this handle was opened without one.
            if (source !== undefined) {
                return {
                    ok: false,
                    error: {
                        code: NO_TEST_SEAM,
                        message: 'this host has a source but no one in it can ask an upstream',
                    },
                };
            }
            return {
                ok: false,
                error: { code: NO_TEST_SOURCE, message: 'this host cannot ask an upstream anything' },
            };
        }
        return {
            ok: false,
            error: {
                code: 'multipool/unknown-endpoint',
                message: `no endpoint ${JSON.stringify(endpoint)}`,
            },
        };
    };
}
const JSON_HEADERS = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
};
/** The most request body this route will read, in bytes. A command is a name and a key. */
const MAX_BODY_BYTES = 64 * 1024;
/**
 * Reads one request body as UTF-8, or undefined when it cannot be read at all.
 *
 * `undefined` means the body was unreadable -- too big, or an aborted request -- and is deliberately
 * not the same answer as a body that was read and happens not to be JSON. The caller sends 413 or 400
 * for the first and a repairable "malformed command" for the second, and that difference is the whole
 * difference between a page that can retry and one that cannot.
 */
async function readBody(req) {
    const parts = [];
    let size = 0;
    for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        size += buffer.byteLength;
        if (size > MAX_BODY_BYTES)
            return undefined;
        parts.push(buffer);
    }
    return Buffer.concat(parts).toString('utf8');
}
/**
 * The web route: POSTs to the two endpoints, JSON in and JSON out.
 *
 * Only POST is answered. A GET is told the method exists and is elsewhere (Allow), rather than being
 * handed a snapshot a link could have prefetched or a cache could have kept: both endpoints speak
 * about this moment in the pool, and this moment has no address. The route is one prefix rather than
 * two exact entries so a third endpoint is a string in this file and a branch in answerOf(), not a
 * second registration somebody has to keep in step with the first.
 *
 * Nothing is read from the cookie here and nothing is set on it. `ctx.connection.admit` has already
 * decided whether the caller reaches a route at all, before this handler is called.
 */
export function routeOf(handle, source) {
    // The source is optional and only the test endpoint reads it: every other answer is built from
    // the handle. Passing it here rather than growing a second route keeps "the endpoints the page
    // can reach" a list in one function.
    const answer = answerOf(handle, source);
    return {
        kind: 'prefix',
        path: CHANNEL,
        handler: async (req, res) => {
            const method = req.method ?? '';
            if (method !== 'POST') {
                // HEAD is answered like GET with an empty body: a caller checking reachability should not
                // have to read a body it was told not to expect.
                res.writeHead(405, {
                    'allow': 'POST',
                    'content-type': 'text/plain; charset=utf-8',
                    'cache-control': 'no-store',
                });
                res.end(method === 'HEAD' ? undefined : 'method not allowed; use POST\n');
                return;
            }
            const endpoint = endpointFrom(req.url);
            const body = await readBody(req);
            if (body === undefined) {
                res.writeHead(413, {
                    'content-type': 'text/plain; charset=utf-8',
                    'cache-control': 'no-store',
                });
                res.end('request body too large or aborted\n');
                return;
            }
            // An empty body is the one endpoint that takes no argument, so it is not a parse failure.
            let payload = undefined;
            if (body !== '') {
                try {
                    payload = JSON.parse(body);
                }
                catch {
                    res.writeHead(400, {
                        'content-type': 'text/plain; charset=utf-8',
                        'cache-control': 'no-store',
                    });
                    res.end('request body is not JSON\n');
                    return;
                }
            }
            const reply = await answer(endpoint, payload);
            res.writeHead(200, JSON_HEADERS);
            res.end(JSON.stringify(reply));
        },
    };
}
/**
 * The endpoint name in a request path, or the empty string when the path is not one of ours.
 *
 * `?` and `#` both end the name here: the URL parser is not called, because this string is one the
 * web server has already matched a prefix against, and what is left is the part it did not.
 *
 * The two cuts are spelled out rather than written as `slice(0, url.indexOf('?'))`, because
 * `indexOf` answers -1 when neither is present and `slice(0, -1)` silently drops the last
 * character -- turning `/dsh-multipool/snapshot` into `snapsho`, which is a name this file has never
 * heard of. That is the same shape as every other failure in docs/09: correct-looking, quiet,
 * and only wrong on the branch the tests did not take.
 */
function endpointFrom(url) {
    if (typeof url !== 'string')
        return '';
    const prefix = CHANNEL + '/';
    const query = url.indexOf('?');
    const fragment = url.indexOf('#');
    let tail = url;
    if (query !== -1)
        tail = tail.slice(0, query);
    if (fragment !== -1)
        tail = tail.slice(0, fragment);
    if (!tail.startsWith(prefix))
        return '';
    const name = tail.slice(prefix.length);
    // A second slash is not a shorter name for this endpoint; it is a different path, refused below.
    return name.includes('/') ? '' : name;
}
/**
 * Claims the route and returns the disposer, or a disposer with nothing claimed.
 *
 * No web server means no route and nothing thrown: the same shape bridgeOf took for a missing window.
 * apply() has to return a disposer either way, and an entry that throws is an entry DSH removes from
 * the page with only a console line left behind (docs/09 section 6.1).
 */
export function serveOn(server, handle, source) {
    if (server === undefined)
        return () => undefined;
    return server.register(routeOf(handle, source));
}
//# sourceMappingURL=channel.js.map