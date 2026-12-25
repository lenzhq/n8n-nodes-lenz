import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	INode,
	INodeExecutionData,
	INodePropertyOptions,
	INodeType,
	INodeTypeDescription,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError, sleep } from 'n8n-workflow';

// Exported so the credential's test can assert it probes the same host the
// node calls. Without that, the two carry independent copies of the URL and a
// host change fixes every request while leaving the credential's "Test" button
// pointing at the old one.
export const BASE_URL = 'https://lenz.io/api/v1';

// Identifies requests coming from this node so the Lenz backend can attribute
// API usage to the n8n integration (via the User-Agent header). Keep the
// version in sync with package.json on each release.
const USER_AGENT = 'n8n-nodes-lenz/1.0.0';

// The Lenz API version every request asks for, in the `X-Lenz-API-Version`
// header, on every node version. Lenz answers in the shape of the version a
// request names, and also signs the webhooks of a job in it.
//
// Each node version keeps its own output keys: n8n stores a node's version in
// the workflow and runs the newest package code for it, so a node added on an
// older release gets exactly the keys it always had, rebuilt from this shape
// (fillUsageOutputKeys, fillExtractOutputKeys, fillReviewOutputKeys and
// errorBodyAsNodeReads). The node reads no other shape.
export const API_VERSION = '2026-10-11';

// Verify (Deep) is async server-side: submit returns a task_id, then we poll
// the status endpoint until it reaches a terminal state. Backoff mirrors the
// Lenz API's recommended 2s/4s/8s cadence, capped by the overall deadline.
//
// The default wait is 300s. It was 120s, which a real run proved too short
// A verification finished in Lenz with a verdict, the credits
// were taken, and the node had already given up and returned `timeout`. Lenz's
// own measurements put a standard-depth run at about 90s median — standard
// being this node's default depth — with the tail past 120s, and a split panel
// adds an escalation round of up to 60s on top. 300s clears that with margin.
//
// This is a ceiling, not a duration: a verification that finishes in 60s
// returns in 60s either way. Raising it changes only the slow tail, from
// "charged, no result" to "result".
//
// It deliberately changes EXISTING workflows too, not only new nodes. n8n does
// not save a parameter left at its default — verified: a Max Wait of 120 is
// dropped from the saved node, a Max Wait of 300 is kept — so every node that
// never touched Max Wait picks this up on upgrade. That was a decision, not a
// side effect: versioning exists so behaviour does not change under people, but
// the behaviour here was abandoning paid verifications, and a new node version
// would have left every existing workflow still doing it.
const POLL_BACKOFF_MS = [2000, 4000, 8000];

// The Max Wait contract, enforced where the value is consumed rather than only
// in the widget — an expression bypasses the widget entirely.
const MAX_WAIT_FLOOR_SECONDS = 10;
const MAX_WAIT_CEILING_SECONDS = 900;

// A poll failure carrying no HTTP status is unclassifiable: a DNS failure, a
// TLS error and a bug in the request layer all look the same. Retry a couple of
// times in case it is a blip, then let it surface — retrying it for the whole
// window and reporting a timeout would invent a fact and discard the error.
const MAX_UNCLASSIFIED_POLL_RETRIES = 2;

/**
 * Sleep the backoff for the next poll, clamped to what is left of the deadline.
 *
 * Returns false when the deadline is spent, which is the caller's signal to
 * stop polling. Shared by the success and retry paths so the two cannot drift
 * onto different schedules.
 *
 * `overrideMs` lets a caller substitute a server-stated wait for the ladder —
 * used for 429, where the limiter has told us when it reopens and our own
 * 2/4/8s cadence would just re-trip it. Still clamped to the deadline, so a
 * long stated wait ends the polling rather than overrunning Max Wait.
 */
async function waitForNextPoll(
	pollIdx: number,
	deadline: number,
	overrideMs?: number,
): Promise<boolean> {
	const remaining = deadline - Date.now();
	if (remaining <= 0) {
		return false;
	}
	const backoff =
		overrideMs !== undefined
			? overrideMs
			: POLL_BACKOFF_MS[Math.min(pollIdx, POLL_BACKOFF_MS.length - 1)];
	await sleep(Math.min(backoff, remaining));
	return true;
}

/**
 * The wait a refusal asked for, in SECONDS, or undefined.
 *
 * The name carries the unit because the two are one keystroke apart and the ms
 * wrapper below is the only other caller. Wiring this into a sleep that expects
 * milliseconds turns a stated 45-second reset into a 45ms one and hammers the
 * limiter for the whole window.
 *
 * Several spellings because the node reads a refusal under its own names
 * (errorBodyAsNodeReads): `retry_after` (most refusals), `reset_in_seconds`
 * (the /extract daily cap) and `retry_after_seconds` (the in-flight caps).
 * `retry_after` is read first. A value that is absent,
 * non-numeric or non-positive returns undefined so the caller falls back to its
 * own backoff — a stated wait of 0 is not a reason to hammer.
 */
function statedWaitSeconds(body: IDataObject): number | undefined {
	// Several spellings, one meaning: `retry_after` first, then
	// `reset_in_seconds` of the /extract daily cap. Read from the BODY and never
	// from a header — the API sends `Retry-After` on a 429, but by the time the
	// error reaches this node the header is gone. n8n's
	// httpRequestWithAuthentication wraps every failure in a NodeApiError, and
	// that constructor keeps the parsed body (on `context.data`) and the status
	// while discarding `response` entirely. Verified against n8n-workflow:
	// walking the caught error finds no header anywhere on it. A header
	// fallback here would be code that can never run.
	// And `retry_after_seconds`, this node's name for the per-account in-flight
	// cap on /review and /check (429 review_in_flight / check_in_flight).
	for (const raw of [body.retry_after, body.reset_in_seconds, body.retry_after_seconds]) {
		const seconds = Number(raw);
		if (Number.isFinite(seconds) && seconds > 0) {
			return Math.ceil(seconds);
		}
	}
	return undefined;
}

/** The same wait in MILLISECONDS, for the poll loop's backoff override. */
function statedRetryAfterMs(error: unknown): number | undefined {
	const seconds = statedWaitSeconds(responseBodyOf(error));
	return seconds === undefined ? undefined : seconds * 1000;
}

/**
 * Bound a stated wait to something a poll loop can afford to honour.
 *
 * Declared beside its only caller's intent rather than inline: the ceiling is
 * the point, not an implementation detail. See MAX_STATED_POLL_WAIT_SECONDS.
 */
function cappedPollWaitMs(ms: number | undefined): number | undefined {
	if (ms === undefined) return undefined;
	return Math.min(ms, MAX_STATED_POLL_WAIT_SECONDS * 1000);
}

// Above this, telling someone to park a workflow in a Wait node is bad advice
// rather than good advice with a long number in it. The /extract daily cap
// resets at 00:00 UTC, so `reset_in_seconds` can be into the tens of
// thousands; a Wait node set to that holds an execution open for most of a
// day. Under it — a burst limit clearing in seconds or minutes — the Wait-node
// loop is exactly right, which is why the threshold exists rather than a flat
// rule either way.
const WAIT_NODE_VIABLE_SECONDS = 300;

/**
 * Whether a 429 came from Lenz's own rate limiter rather than something in
 * front of it.
 *
 * A CDN, a WAF, a reverse proxy or an egress throttle answers 429 with no Lenz
 * body at all. Telling that user their Lenz plan is too small — and pointing
 * them at a billing page — names the wrong cause and sells a fix for a problem
 * they do not have.
 *
 * ONE answer, used everywhere: by the message's headline, by its advice, and by
 * which fields the error output carries. It used to be decided separately in
 * each, which is how a Lenz 429 that lacked `code` got Lenz's own text as the
 * headline and "this limit is not Lenz's own" in the same message. So it keys
 * on a Lenz-shaped body — the typed code, or any field of the documented
 * `{ detail, code, limit, reset_in_seconds, upgrade_url }` — rather than on
 * `code` alone. A proxy that returns its own JSON `detail` will read as Lenz;
 * that is the unavoidable edge, and it errs toward the more useful message.
 */
function isLenzRateLimit(body: IDataObject): boolean {
	if (body.code === 'rate_limited') return true;
	return ['detail', 'reset_in_seconds', 'upgrade_url', 'limit'].some(
		(k) => body[k] !== undefined && body[k] !== null && body[k] !== '',
	);
}

/**
 * Build the user-facing text for a rate-limit rejection, or undefined if this
 * error isn't one.
 *
 * HTTP 429, body `{ detail, code, limit, reset_in_seconds, upgrade_url }`. The
 * one users actually meet is the /extract daily cap: Extract Claims is free
 * and capped per account per day, so it is the refusal most workflows will hit
 * and the only one here that costs nothing to have triggered.
 *
 * Deliberately NOT worded like the 503. Both are "come back later", but a 503
 * clears in ~90s and a daily cap clears at midnight UTC, so the same advice
 * would be right in one case and absurd in the other.
 */
function rateLimitMessageFor(error: unknown): { message: string; description: string } | undefined {
	if (statusCodeOf(error) !== 429) return undefined;

	const body = responseBodyOf(error);
	// The in-flight cap is about how many reviews or citation checks run AT ONCE
	// on the account (three), not about the plan: upgrade advice would name the
	// wrong fix. The node already waits and resubmits on it, so reaching this
	// message means the wait ran out with all three still running.
	if (
		body.code === 'review_in_flight' ||
		body.code === 'citecheck_in_flight' ||
		body.code === 'check_in_flight'
	) {
		const what =
			body.code === 'review_in_flight'
				? 'reviews'
				: body.code === 'check_in_flight'
					? 'checks'
					: 'citation checks';
		const wait = statedWaitSeconds(body) ?? 60;
		return {
			message: `Lenz: this account already has ${IN_FLIGHT_CAP} ${what} running — retry when one finishes.`,
			description:
				`HTTP 429 (${body.code}). Nothing was charged. Lenz runs at most ${IN_FLIGHT_CAP} ${what} at a time ` +
				`per account; this is not a plan limit. The node waited for a slot and none opened in time. ` +
				`Send fewer items through at once, or send this node's error output into a Wait node with ` +
				`Wait Amount ${wait} and Wait Unit set to Seconds (it defaults to Hours), then loop it back.`,
		};
	}
	const isLenzLimit = isLenzRateLimit(body);
	const rawDetail = typeof body.detail === 'string' ? body.detail.trim() : '';
	const detail =
		rawDetail ||
		(isLenzLimit ? 'Rate limit reached.' : 'The request was rate limited before it reached Lenz.');
	const wait = statedWaitSeconds(body);
	const limit = isLenzLimit && typeof body.limit === 'number' ? body.limit : undefined;
	const upgradeUrl = typeof body.upgrade_url === 'string' ? body.upgrade_url : PLANS_URL;

	// Minutes and hours, not four- or five-digit seconds. `reset_in_seconds`
	// for a daily cap is a number nobody can read at a glance.
	const readable =
		wait === undefined
			? undefined
			: wait < 120
				? `${wait}s`
				: wait < 7200
					? `${Math.round(wait / 60)} minutes`
					: `${Math.round(wait / 3600)} hours`;

	// `detail` is free text from the server and may or may not end in terminal
	// punctuation — "Daily extract cap reached." and "Rate limit exceeded" are
	// both plausible. Appending blind runs two sentences together in the
	// node's headline. (An empty-string detail is handled above, by falling
	// back rather than trusting typeof: `typeof '' === 'string'` is true, and
	// it rendered a headline of "Lenz: .")
	const sentence = /[.!?]$/.test(detail) ? detail : `${detail}.`;
	const message = readable ? `Lenz: ${sentence} Resets in ~${readable}.` : `Lenz: ${sentence}`;

	let description = `Rate limited (HTTP 429). Nothing was charged`;
	// `limit` without its window is ambiguous — 60 could be per minute or in
	// total, and the API does not say which — so it is reported as the stated
	// value rather than described as an allowance.
	description += limit === undefined ? '. ' : `, and the stated limit is ${limit}. `;
	// Upgrade advice only for Lenz's own limiter. A 429 from a CDN, WAF or proxy
	// in front of Lenz is not lifted by a Lenz plan, so pointing that user at
	// Lenz billing names the wrong fix — the headline already says the request
	// never reached Lenz, and the advice must not then contradict it. This used
	// to gate the headline and `limit` on isLenzLimit but not this line.
	const raiseCap = isLenzLimit ? `, or raise the cap: ${upgradeUrl}` : '';
	if (wait !== undefined && wait <= WAIT_NODE_VIABLE_SECONDS) {
		// The unit is spelled out because n8n's Wait node defaults its Wait Unit
		// to HOURS (n8n-nodes-base Wait.node: `unit`, `default: 'hours'`). Told
		// only "set it to {{ $json.retry_after }}", someone who leaves the unit
		// alone turns a 45-second limit into a 45-hour wait — in the one
		// recovery pattern this node recommends.
		description +=
			`Wait ~${readable} and submit again: send this node's error output into a Wait node ` +
			`with Wait Amount {{ $json.retry_after }} and Wait Unit set to Seconds ` +
			`(it defaults to Hours), then loop it back.`;
	} else if (wait !== undefined) {
		// Too long to wait inside a workflow. Not because a Wait node holds a
		// worker — n8n offloads long waits — but because the execution sits
		// pending that long, where an execution timeout or a Cloud duration
		// limit can cancel it before the limit clears.
		//
		// The duration is stated, not assumed. This branch covers every wait
		// over WAIT_NODE_VIABLE_SECONDS, which spans a ten-minute burst limit as
		// well as a day-long cap; it used to say "pending for hours" for all of
		// them, which is false for the first.
		description +=
			`That is too long to wait inside a workflow: the execution would stay pending for ~${readable}, ` +
			`where an execution timeout or a Cloud duration limit can cancel it before the limit clears. ` +
			`Re-run the workflow after the reset, or schedule it for then${raiseCap}.`;
	} else {
		description += isLenzLimit
			? `Retry later${raiseCap}.`
			: `Retry later. This limit is not Lenz's own, so a Lenz plan change will not lift it — ` +
				`check any proxy, firewall or rate limit between n8n and Lenz.`;
	}

	return { message, description };
}

// Reviews (and, separately, citation checks) one account may have running at
// once; a fourth submit is refused 429 review_in_flight / citecheck_in_flight
// with retry_after_seconds.
const IN_FLIGHT_CAP = 3;
// How long a submit refused for the in-flight cap may wait for a slot before
// the item fails. A review takes two to four minutes, so this covers one
// finishing; the stated wait (60s) paces the retries.
const IN_FLIGHT_WAIT_BUDGET_MS = 5 * 60 * 1000;
// A 409 idempotency_conflict means the same request is still being created:
// "retry shortly". Bounded, because it should clear in seconds.
const CONFLICT_RETRY_DELAY_MS = 3000;
// Ten tries over ~30s: a conflict means the same request is mid-creation, and
// giving up early is what invites a resubmit that would be charged twice.
const CONFLICT_MAX_RETRIES = 10;
// Max Wait for Review Draft and Check Citations. A contract from the first
// release: n8n does not save a parameter left at its default, so this value is
// what every saved review node reads. The property defaults and the execute
// fallback both read it, so they cannot drift apart.
const JOB_MAX_WAIT_DEFAULT_SECONDS = 600;
// How many earlier accepted IDs a hard failure names (see earlierJobsNote).
const EARLIER_JOBS_SHOWN = 100;

// Server-side cap on the /extract `focus` hint. Measured after whitespace is
// collapsed and enforced by rejection, never truncation — a silently shortened
// focus returns a subset the caller did not ask for and gives them no way to
// notice.
const MAX_FOCUS_CHARS = 300;

// Server-side cap on POST /review and POST /extract `context` (Unicode code points after trimming).
const REVIEW_CONTEXT_MAX_CHARS = 1500;

// Server-side cap on `exclude_sources` entries on POST /check and POST /review*.
const MAX_EXCLUDE_SOURCES = 20;

function isBareHttpUrl(text: string): boolean {
	return /^https?:\/\/\S+$/i.test(text.trim());
}

// Parse newline- or comma-separated `excludeSources` without splitting literal
// commas inside URLs (e.g. `https://en.wikipedia.org/wiki/Paris,_Texas`).
// Multiline input splits on newlines only; single-line input supports double-quoted
// entries and preserves commas inside unquoted HTTP(S) URLs when not followed by
// whitespace or another URL/quoted token.
function parseExcludeSourcesList(raw: string): string[] {
	const unquote = (entry: string): string => {
		const trimmed = entry.trim();
		if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
			return trimmed.slice(1, -1).trim();
		}
		return trimmed;
	};
	if (/[\r\n]/.test(raw)) {
		return raw
			.split(/\r?\n/)
			.map(unquote)
			.filter(Boolean);
	}
	const entries: string[] = [];
	let buf = '';
	let inQuotes = false;
	for (let i = 0; i < raw.length; i += 1) {
		const ch = raw[i];
		if (ch === '"' && (inQuotes || buf.trim() === '')) {
			inQuotes = !inQuotes;
			buf += ch;
			continue;
		}
		if (ch === ',' && !inQuotes) {
			const trimmedBuf = buf.trim();
			if (/^https?:\/\//i.test(trimmedBuf)) {
				const rest = raw.slice(i + 1);
				const isSeparator =
					rest.length === 0 ||
					/^\s/.test(rest) ||
					/^https?:\/\//i.test(rest) ||
					rest.startsWith('"');
				if (!isSeparator) {
					buf += ch;
					continue;
				}
			}
			const item = unquote(buf);
			if (item) entries.push(item);
			buf = '';
			continue;
		}
		buf += ch;
	}
	const tail = unquote(buf);
	if (tail) entries.push(tail);
	return entries;
}

// GET /checks, GET /reviews, and GET /certificates are paginated; 100 is the largest page the API allows.
const MAX_PAGE_SIZE = 100;

// `passed` for a verdict label. 'No Public Record' and 'Not checked' are
// neither a pass nor a failure: Lenz found no public record of the claim (or
// did not check it), which does not make it false, so they read null (like
// every other answer that is not a verdict).
export function isPassingVerdict(verdict?: string): boolean | null {
	if (verdict === undefined || verdict === 'No Public Record' || verdict === 'Not checked') {
		return null;
	}
	if (
		verdict === 'Accurate' ||
		verdict === 'Mostly accurate' ||
		verdict === 'True' ||
		verdict === 'Mostly True' ||
		verdict === 'Supported'
	) {
		return true;
	}
	return false;
}

// Where a caller tops up. Kept as a constant so the plans page can move
// without hunting through message strings.
const PLANS_URL = 'https://lenz.io/plans';

/**
 * Pull the HTTP status off whatever shape the request helper threw.
 *
 * n8n's http helper does not guarantee one field: depending on the transport
 * the status lands on `statusCode`, `status`, or nested under `response`.
 */
function statusCodeOf(error: unknown): number | undefined {
	const e = error as IDataObject | undefined;
	if (!e || typeof e !== 'object') return undefined;
	const candidates = [
		e.httpCode,
		e.statusCode,
		e.status,
		(e.response as IDataObject | undefined)?.status,
		(e.response as IDataObject | undefined)?.statusCode,
	];
	for (const c of candidates) {
		const n = Number(c);
		if (Number.isFinite(n) && n > 0) return n;
	}
	return undefined;
}

/**
 * The JSON body the API returned, wherever the helper stashed it.
 *
 * `context.data` comes first because it is the one that actually fires in
 * production: `httpRequestWithAuthentication` never rethrows the transport
 * error, it wraps it in a NodeApiError, and that constructor lifts the parsed
 * body onto `context.data`. The raw-transport shapes below it are kept for
 * direct `helpers.httpRequest` calls and for older n8n builds.
 */
function responseBodyOf(error: unknown): IDataObject {
	const e = error as IDataObject | undefined;
	if (!e || typeof e !== 'object') return {};
	const candidates = [
		(e.context as IDataObject | undefined)?.data,
		e.body,
		(e.response as IDataObject | undefined)?.body,
		(e.response as IDataObject | undefined)?.data,
		(e.errorResponse as IDataObject | undefined)?.body,
		((e.errorResponse as IDataObject | undefined)?.response as IDataObject | undefined)?.data,
		((e.cause as IDataObject | undefined)?.response as IDataObject | undefined)?.data,
		e.error,
	];
	for (const c of candidates) {
		if (Buffer.isBuffer(c) || c instanceof ArrayBuffer || ArrayBuffer.isView(c)) {
			try {
				let buf: Buffer;
				if (Buffer.isBuffer(c)) {
					buf = c;
				} else if (c instanceof ArrayBuffer) {
					buf = Buffer.from(c);
				} else {
					buf = Buffer.from(c.buffer, c.byteOffset, c.byteLength);
				}
				const text = buf.toString('utf8');
				const parsed = JSON.parse(text);
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as IDataObject;
			} catch {
				// Non-JSON buffer
			}
		} else if (typeof c === 'string' && c.trim().startsWith('{')) {
			try {
				const parsed = JSON.parse(c);
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as IDataObject;
			} catch {
				// Non-JSON string
			}
		} else if (c && typeof c === 'object' && !Array.isArray(c)) {
			return c as IDataObject;
		}
	}
	return {};
}

/**
 * Build the user-facing text for an out-of-credits rejection, or undefined if
 * this error isn't one.
 *
 * Keyed on HTTP 402, which the Lenz API sends for exactly this condition. The
 * body's `detail`, `cost` and `credits_remaining` refine the wording but none
 * is required — a 402 alone is unambiguous, so a server that omits them still
 * produces the generic text rather than "costs undefined credits".
 */
function quotaMessageFor(
	error: unknown,
): { message: string; description: string } | undefined {
	if (statusCodeOf(error) !== 402) return undefined;
	const unit = 'check';

	const body = responseBodyOf(error);
	// Truthiness on the trimmed value, not typeof: `typeof '' === 'string'`, so
	// an empty detail passed straight through and produced a headline of
	// "Lenz: ".
	const detail =
		(typeof body.detail === 'string' ? body.detail.trim() : '') || `No remaining Lenz ${unit}s.`;
	const upgradeUrl = typeof body.upgrade_url === 'string' ? body.upgrade_url : PLANS_URL;

	// `cost` and `credits_remaining` are in checks (the wire keys keep the old
	// `credits` name); `remaining` is in the capability's own unit. Quoting both
	// is what separates "you have 4 checks and this costs 10" from "you have
	// nothing" — the first is one top-up away, the second is a plan decision.
	const cost = typeof body.cost === 'number' ? body.cost : undefined;
	const creditsRemaining =
		typeof body.credits_remaining === 'number' ? body.credits_remaining : undefined;

	let description = '';
	if (cost !== undefined && creditsRemaining !== undefined) {
		description = `This call costs ${cost} ${unit}${cost === 1 ? '' : 's'} and you have ${creditsRemaining} left. `;
	}
	description += `Retrying will not help — this clears when you top up or your monthly ${unit}s reset. See ${upgradeUrl}`;
	const resetsAt = typeof body.resets_at === 'string' ? body.resets_at : '';
	if (resetsAt) {
		description += ` (${unit}s reset ${resetsAt}).`;
	}

	return { message: `Lenz: ${detail}`, description };
}

/**
 * Build the user-facing text for a capacity / provider-outage 503, or
 * undefined if this error isn't one.
 *
 * The Lenz API answers 503 with body `code: 'capacity'` (admission control —
 * the pipeline is at its concurrency ceiling or a model pool is down) or
 * `code: 'upstream_unavailable'` (every model/search provider behind a sync
 * endpoint is down). Both are transient by contract and state a wait in
 * `retry_after` (seconds), jittered server-side so callers come back spread
 * out rather than in a thundering herd.
 *
 * A verified community node must not sleep or loop, so the advice has to be
 * something the workflow does. It is deliberately NOT "Retry On Fail": that
 * setting allows 2-5 tries with a short wait between them, so it would burn
 * every try well inside the stated window and fail anyway — while re-sending
 * the submit several times, which is exactly the herd the jitter exists to
 * prevent. The pattern that actually works is the node's error output into a
 * Wait node set to the stated seconds, then back into this node.
 */
function capacityMessageFor(error: unknown): { message: string; description: string } | undefined {
	if (statusCodeOf(error) !== 503) return undefined;

	const body = responseBodyOf(error);
	const code = typeof body.code === 'string' ? body.code : '';
	if (code !== 'capacity' && code !== 'upstream_unavailable' && code !== 'citations_unavailable') {
		return undefined;
	}

	const retryAfter = Number(body.retry_after);
	const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : 90;
	const what =
		code === 'capacity'
			? 'Lenz is at capacity right now'
			: code === 'citations_unavailable'
				? 'citation checking is switched off for a moment'
				: "Lenz's model providers are temporarily unavailable";

	return {
		message: `Lenz: ${what} — retry in ~${wait}s.`,
		description:
			`Transient (HTTP 503, code: ${code}). Nothing was charged. ` +
			`Wait ~${wait}s before submitting again: send this node's error output into a Wait node ` +
			`set to ${wait} seconds — Wait Unit: Seconds, since it defaults to Hours — and loop it back, ` +
			`or re-run the workflow after the wait. ` +
			'"Retry On Fail" is not enough on its own — its tries are spaced too closely to clear the wait.',
	};
}

/**
 * Our wording for the two 409s an operation can end on (used on the thrown
 * error and on the continueOnFail error item alike):
 *
 *  - `use_review_cancel`: Cancel Verification on a task that is one of a
 *    review's deep checks. Points at Cancel Review, the only way to stop it.
 *  - `idempotency_conflict`, below. Any other 409 returns undefined.
 *
 * A 409 idempotency_conflict the node gave up retrying: the same request is
 * still being created, and the node could not learn its ID.
 *
 * Never advise a re-run: re-running an execution in n8n gives it a new
 * execution ID, the Idempotency-Key is built from it, and Lenz would start and
 * charge a second job. Lenz holds the conflicting request for up to fifteen
 * minutes (its async lock TTL), so "a minute" would be wrong too.
 */
function conflictMessageFor(error: unknown): { message: string; description: string } | undefined {
	if (statusCodeOf(error) !== 409) return undefined;
	const body = responseBodyOf(error);
	// Cancel Verification on a task that is one of a review's deep checks: the
	// API cancels reviews as a whole, so name the operation that can.
	if (body.code === 'use_review_cancel') {
		const reviewId = typeof body.review_id === 'string' && body.review_id ? body.review_id : undefined;
		return {
			message: 'Lenz: this verification belongs to a review, so it can only be stopped with the review.',
			description:
				'HTTP 409 (use_review_cancel). Nothing was cancelled. Use Cancel (Review resource) with ' +
				(reviewId ? `review_id ${reviewId}` : "the review's ID") +
				" instead: it stops every check the review is running, and you pay " +
				'only for what it delivered.',
		};
	}
	if (body.code !== 'idempotency_conflict') return undefined;
	// Only Review Draft and Check Citations retry a conflict first (submitJob
	// marks the error); any other operation gets it on its first try, and may
	// have created no job at all.
	const retried = (error as { lenzConflictRetried?: boolean })?.lenzConflictRetried === true;
	return {
		message: 'Lenz: this request is still being processed from an earlier attempt.',
		description:
			'HTTP 409 (idempotency_conflict). Nothing new was charged. An earlier attempt of this exact request ' +
			'is still holding it, for up to 15 minutes; it may still be running, or it may have failed. ' +
			(retried
				? 'The node already retried for ~30 seconds, and automatic retries are spaced too closely to outlast ' +
					'the hold. Check your Lenz account for the job before sending this input again: '
				: 'Wait before sending it again: ') +
			'a new or re-run execution counts as a new request and would be charged again if the first went through.',
	};
}

/**
 * Attach our wording to the error n8n is about to show, and hand back the
 * error to throw.
 *
 * The obvious `new NodeApiError(node, error, { message })` does NOT work here.
 * That constructor opens with `if (errorResponse instanceof NodeApiError)
 * return errorResponse` — and the error we catch is always already a
 * NodeApiError, because `httpRequestWithAuthentication` wraps every failure
 * before it reaches us. So the options object is silently discarded and n8n
 * falls back to its stock status text. For 503 that stock text reads "consider
 * setting this node to retry automatically", which is the opposite of the
 * advice below.
 *
 * Mutating the existing error is what actually reaches the user. Only the
 * non-NodeApiError case (a thrown plain object, or a direct `helpers.httpRequest`
 * call) needs a real constructor call.
 */
function describeApiError(
	node: INode,
	error: unknown,
	itemIndex: number,
	text: { message: string; description?: string },
	httpCode?: string,
): NodeApiError {
	if (error instanceof NodeApiError) {
		error.message = text.message;
		if (text.description !== undefined) {
			error.description = text.description;
		}
		if (httpCode !== undefined) {
			error.httpCode = httpCode;
		}
		error.context = { ...(error.context ?? {}), itemIndex };
		return error;
	}
	return new NodeApiError(node, error as JsonObject, {
		itemIndex,
		message: text.message,
		description: text.description,
		httpCode,
	});
}

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MiB

// The 39 ISO 639-1 response languages accepted by the Lenz API
// All 39 supported ISO 639-1 response languages, alphabetised by display name for
// n8n's options lists.
const SUPPORTED_LANGUAGE_OPTIONS: INodePropertyOptions[] = [
	{ name: 'Albanian', value: 'sq' },
	{ name: 'Arabic', value: 'ar' },
	{ name: 'Basque', value: 'eu' },
	{ name: 'Belarusian', value: 'be' },
	{ name: 'Bulgarian', value: 'bg' },
	{ name: 'Catalan', value: 'ca' },
	{ name: 'Croatian', value: 'hr' },
	{ name: 'Czech', value: 'cs' },
	{ name: 'Danish', value: 'da' },
	{ name: 'Dutch', value: 'nl' },
	{ name: 'English', value: 'en' },
	{ name: 'Estonian', value: 'et' },
	{ name: 'Finnish', value: 'fi' },
	{ name: 'French', value: 'fr' },
	{ name: 'German', value: 'de' },
	{ name: 'Greek', value: 'el' },
	{ name: 'Hindi', value: 'hi' },
	{ name: 'Hungarian', value: 'hu' },
	{ name: 'Icelandic', value: 'is' },
	{ name: 'Irish', value: 'ga' },
	{ name: 'Italian', value: 'it' },
	{ name: 'Korean', value: 'ko' },
	{ name: 'Latvian', value: 'lv' },
	{ name: 'Lithuanian', value: 'lt' },
	{ name: 'Macedonian', value: 'mk' },
	{ name: 'Maltese', value: 'mt' },
	{ name: 'Norwegian', value: 'no' },
	{ name: 'Polish', value: 'pl' },
	{ name: 'Portuguese', value: 'pt' },
	{ name: 'Romanian', value: 'ro' },
	{ name: 'Russian', value: 'ru' },
	{ name: 'Serbian', value: 'sr' },
	{ name: 'Slovak', value: 'sk' },
	{ name: 'Slovenian', value: 'sl' },
	{ name: 'Spanish', value: 'es' },
	{ name: 'Swedish', value: 'sv' },
	{ name: 'Turkish', value: 'tr' },
	{ name: 'Ukrainian', value: 'uk' },
	{ name: 'Welsh', value: 'cy' },
];

const LANGUAGE_OPTIONS_WITH_AUTO: INodePropertyOptions[] = [
	{ name: 'Default (English)', value: '' },
	{ name: 'Auto (Detect From Input)', value: 'auto' },
	...SUPPORTED_LANGUAGE_OPTIONS,
];

function fnv1aBytes(buf: Buffer): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < buf.length; i++) {
		hash ^= buf[i];
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(36);
}

export const EXT_TO_MIME: Record<string, string> = {
	'.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
	'.pdf': 'application/pdf',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp',
	'.mp3': 'audio/mpeg',
	'.m4a': 'audio/mp4',
	'.wav': 'audio/wav',
	'.ogg': 'audio/ogg',
	'.webm': 'audio/webm',
	'.html': 'text/html',
	'.htm': 'text/html',
	'.md': 'text/markdown',
	'.markdown': 'text/markdown',
	'.txt': 'text/plain',
};

// Text files are accepted by their name only, as the API does, so they are not
// in MIME_TO_EXT: `text/html` alone is what an expired link or a sign-in page
// gives, and does not make a file a draft.
const TEXT_EXTENSIONS = new Set(['.html', '.htm', '.md', '.markdown', '.txt']);

export const SUPPORTED_UPLOAD_EXTENSIONS = EXT_TO_MIME;

export const MIME_TO_EXT: Record<string, string> = {
	'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
	'application/pdf': '.pdf',
	'image/png': '.png',
	'image/jpeg': '.jpg',
	'image/webp': '.webp',
	'audio/mpeg': '.mp3',
	'audio/mp3': '.mp3',
	'audio/mp4': '.m4a',
	'audio/x-m4a': '.m4a',
	'audio/m4a': '.m4a',
	'audio/wav': '.wav',
	'audio/x-wav': '.wav',
	'audio/wave': '.wav',
	'audio/ogg': '.ogg',
	'application/ogg': '.ogg',
	'audio/webm': '.webm',
};

export const SUPPORTED_UPLOAD_MIMES = MIME_TO_EXT;

export function normalizeUploadFile(fileName?: string, mimeType?: string): { filename: string; contentType: string } {
	let raw = typeof fileName === 'string' ? fileName : '';
	// Strip directory components (/ or \), control characters ([\x00-\x1f\x7f]), and "
	// eslint-disable-next-line no-control-regex
	raw = raw.replace(/[/\\]/g, '').replace(/[\x00-\x1f\x7f"]/g, '').trim();

	let mime = typeof mimeType === 'string' ? mimeType.trim().toLowerCase() : '';
	if (mime.includes(';')) {
		mime = mime.split(';')[0].trim();
	}
	if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(mime)) {
		mime = 'application/octet-stream';
	}

	let filename = raw;
	const lower = filename.toLowerCase();
	const lastDot = lower.lastIndexOf('.');
	const ext = lastDot !== -1 ? lower.slice(lastDot) : '';

	if (ext === '.webm' && mime === 'video/webm') {
		mime = 'audio/webm';
	}

	if (mime in SUPPORTED_UPLOAD_MIMES && (!(ext in SUPPORTED_UPLOAD_EXTENSIONS) || TEXT_EXTENSIONS.has(ext))) {
		filename = (filename || 'upload') + SUPPORTED_UPLOAD_MIMES[mime];
	} else if (!filename) {
		filename = 'upload';
	}

	let contentType = mime;
	if (filename.toLowerCase().endsWith('.webm') && contentType === 'video/webm') {
		contentType = 'audio/webm';
	}
	if (!contentType || contentType === 'application/octet-stream') {
		const lowerName = filename.toLowerCase();
		const matchedExt = Object.keys(SUPPORTED_UPLOAD_EXTENSIONS).find((e) => lowerName.endsWith(e));
		if (matchedExt) {
			contentType = SUPPORTED_UPLOAD_EXTENSIONS[matchedExt];
		} else {
			contentType = 'application/octet-stream';
		}
	}

	return { filename, contentType };
}

function buildMultipartBody(
	file: { filename: string; contentType: string; content: Buffer },
	fields: Record<string, string>,
): { body: Buffer; contentType: string } {
	const boundary = `----LenzN8nBoundary${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
	const chunks: Buffer[] = [];

	for (const [key, value] of Object.entries(fields)) {
		const sanitizedKey = key.replace(/[\r\n]/g, '');
		const sanitizedValue = value.replace(/[\r\n]/g, '');
		chunks.push(
			Buffer.from(
				`--${boundary}\r\nContent-Disposition: form-data; name="${sanitizedKey}"\r\n\r\n${sanitizedValue}\r\n`,
				'utf8',
			),
		);
	}

	const escapedFilename = file.filename.replace(/["\\\r\n]/g, '');
	const sanitizedContentType = file.contentType.replace(/[\r\n]/g, '');
	chunks.push(
		Buffer.from(
			`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${escapedFilename}"\r\nContent-Type: ${sanitizedContentType}\r\n\r\n`,
			'utf8',
		),
	);
	chunks.push(file.content);
	chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));

	return {
		body: Buffer.concat(chunks),
		contentType: `multipart/form-data; boundary=${boundary}`,
	};
}

// GET /reviews/{id}/export: the draft with the findings marked in it, or the
// sign-off report.
const EXPORT_MIME: Record<string, string> = {
	docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
	pdf: 'application/pdf',
};

function parseExportFilename(contentDisposition: unknown, fallbackId: string, format: string): string {
	const fallback = `lenz-check-${fallbackId}.${format}`;
	if (typeof contentDisposition !== 'string') return fallback;

	const sanitize = (name: string): string => {
		// eslint-disable-next-line no-control-regex
		const cleaned = name.replace(/[/\\]/g, '').replace(/[\x00-\x1f\x7f"]/g, '').trim();
		return cleaned || fallback;
	};

	const utf8Match = /filename\*=UTF-8''([^;\r\n]+)/i.exec(contentDisposition);
	if (utf8Match) {
		try {
			const decoded = decodeURIComponent(utf8Match[1].trim());
			return sanitize(decoded);
		} catch {
			// Malformed percent encoding
		}
	}

	const quotedMatch = /filename="([^"\r\n]+)"/i.exec(contentDisposition);
	if (quotedMatch) {
		return sanitize(quotedMatch[1].trim());
	}

	const plainMatch = /filename=([^;\s\r\n]+)/i.exec(contentDisposition);
	if (plainMatch) {
		return sanitize(plainMatch[1].trim());
	}

	return fallback;
}

// Stable fingerprint of a request, mixed into the Idempotency-Key so the key
// follows the *input* and not just the item's position. FNV-1a: a verified
// node can't reach `crypto`, and this only has to tell two requests apart
// within a single execution — it isn't a security boundary.
function bodyFingerprint(body?: IDataObject): string {
	const json = body === undefined ? '' : JSON.stringify(body);
	let hash = 0x811c9dc5;
	for (let i = 0; i < json.length; i++) {
		hash ^= json.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(36);
}

// A parameter value as trimmed text: null and undefined read as '', a number or
// boolean as its text. Undefined for an object or list, which has no text.
function textOf(value: unknown): string | undefined {
	if (value === undefined || value === null) return '';
	if (typeof value === 'string') return value.trim();
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	return undefined;
}

function parseSuppliedSources(rawSources: unknown): IDataObject[] {
	if (!Array.isArray(rawSources)) return [];
	const parsed: IDataObject[] = [];
	for (const entry of rawSources) {
		if (!entry || typeof entry !== 'object') continue;
		const source = entry as IDataObject;
		const text = textOf(source.text) ?? '';
		if (!text) continue;
		const item: IDataObject = { text };
		const url = textOf(source.url) ?? '';
		if (url) item.url = url;
		const doi = textOf(source.doi) ?? '';
		if (doi) item.doi = doi;
		const cite = textOf(source.cite) ?? '';
		if (cite) item.cite = cite;
		const title = textOf(source.title) ?? '';
		if (title) item.title = title;
		const publishedDate = textOf(source.published_date) ?? '';
		if (publishedDate) item.published_date = publishedDate;
		parsed.push(item);
	}
	return parsed;
}

// The API's word for "nothing here can be checked". This node's own outputs
// say `not_a_claim` (Verify, Extract) and `no_claim` (Assess, reviews) for it.
const NO_CHECKABLE_CODE = 'no_checkable_claim';

function asObject(value: unknown): IDataObject {
	return value && typeof value === 'object' && !Array.isArray(value) ? (value as IDataObject) : {};
}

function asText(value: unknown): string {
	return typeof value === 'string' ? value : '';
}

function isNoCheckable(value: unknown): boolean {
	return value === NO_CHECKABLE_CODE;
}

// The wait a `processing` response asks for before the next poll, in ms, or
// undefined to keep the node's own backoff.
//
// It rides in the body rather than a Retry-After header on purpose: a
// Retry-After on a 200 is off-spec and a proxy may strip it.
//
// Out-of-range is treated as ABSENT, not clamped. That is the API owner's own
// instruction, in lenzhq/n8n-nodes-lenz#37: "Treat an out-of-range value as
// absent and keep your own backoff." A stated 0 would be a hot loop and a
// stated hour would outrun Max Wait; falling back to the ladder over-polls
// rather than under-polls, which is the failure mode that cannot lose a
// verdict.
//
// The same ceiling now bounds a poll 429. It used to have none, on the
// reasoning that "a limiter stating 90s means 90s" — which held only while
// 429 waits were assumed to be seconds. They are not: the /extract daily cap
// states `reset_in_seconds` up to a full day. Unbounded, one 429 on the first
// poll of an already-charged Verify slept the entire remaining Max Wait in a
// single sleep, polled once at the deadline, and reported `timeout` for a
// verification that had finished minutes in. Respecting a limiter is not worth
// losing the thing the caller paid for; over-polling a limiter that answers
// 429 costs nothing, because a 429 is retried rather than thrown.
const MAX_STATED_POLL_WAIT_SECONDS = 60;

function statedPollAfterMs(progress: unknown): number | undefined {
	if (!progress || typeof progress !== 'object') return undefined;
	const seconds = Number((progress as IDataObject).poll_after_seconds);
	if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_STATED_POLL_WAIT_SECONDS) {
		return undefined;
	}
	return Math.ceil(seconds) * 1000;
}

export type FindingVerifier = 'fact' | 'citation' | 'math' | 'visual' | 'logic' | 'reference';
export type UncheckedVerifier = FindingVerifier;
export type FindingTriage = 'fix' | 'review' | 'ok' | 'not_checked';
export type JobResult = 'clean' | 'needs_review' | 'issues_found' | 'incomplete' | 'unchecked';

export interface TriageCounts {
	fix: number;
	review: number;
	ok: number;
	not_checked: number;
}

export interface Finding extends IDataObject {
	/**
	 * Optional opaque identifier (`itm_...`) for this finding within its parent review.
	 * Pass in `itemIds` on Continue (Review resource) to retry an unbilled failed item.
	 */
	item_id?: string | null;
	index: number;
	/**
	 * @deprecated Use `item_id` with Continue on the Review resource instead.
	 * Optional 0-based index within the parent review for this verifier.
	 */
	review_index?: number | null;
	verifier: FindingVerifier;
	status: 'completed' | 'failed';
	triage?: FindingTriage;
	statement?: string | null;
	positions?: IDataObject[] | null;
	verdict?: string | null;
	confidence?: string | null;
	rationale?: string | null;
	suggestion?: IDataObject | null;
	fact?: IDataObject | null;
	citation?: IDataObject | null;
	failure?: IDataObject | null;
}

export interface UncheckedItem extends IDataObject {
	item_id?: string | null;
	verifier: UncheckedVerifier;
	/** @deprecated Use `item_id` with Continue on the Review resource instead. */
	index?: number | null;
	statement?: string | null;
	citation?: string | null;
	positions?: IDataObject[] | null;
}

const VALID_TRIAGE_VALUES: ReadonlySet<FindingTriage> = new Set<FindingTriage>([
	'fix',
	'review',
	'ok',
	'not_checked',
]);

const VALID_REVIEW_VERIFIERS: readonly FindingVerifier[] = [
	'fact',
	'citation',
	'math',
	'visual',
	'logic',
	'reference',
];
const VALID_REVIEW_VERIFIER_SET: ReadonlySet<FindingVerifier> = new Set<FindingVerifier>(
	VALID_REVIEW_VERIFIERS,
);

// A review or check as the node hands it on: the API's own canonical body
// (`result`, `progress`, `stats`, `warnings`, `findings`, and `unchecked`),
// plus `passed` for an IF node — true ONLY for a completed `clean` result,
// null until terminal, like Verify's. Reads only canonical fields (`result`,
// `triage`); never reads deprecated `outcome` or `is_issue`.
function withPassed(job: IDataObject): IDataObject {
	const filled = fillReviewOutputKeys(job);
	let passed: boolean | null = null;
	if (filled.status === 'completed') {
		if (typeof filled.result === 'string' && filled.result) {
			passed = filled.result === 'clean';
		} else if (Array.isArray(filled.findings)) {
			passed = filled.findings.every((f) => {
				if (!f || typeof f !== 'object') return false;
				const row = f as IDataObject;
				return row.triage === 'ok';
			});
		}
	}
	return { passed, ...filled };
}

// This node's word, on reviews and checks, for the API's
// `no_checkable_claim`: `no_claim`.
const nodeNoClaimWord = (code: unknown): unknown => (isNoCheckable(code) ? 'no_claim' : code);

/**
 * A review or check as the API sends it, given the compat keys this node
 * outputs beside the API's own, computed strictly from canonical fields
 * (`failure.code`, `warnings`, `unchecked`):
 *
 *  - every `failure` block gets `failure_reason` (from `code`);
 *  - `claim_limit_reached` and `citation_limit_reached` computed from
 *    canonical `warnings` (`code === 'limit_exceeded'` + `verifier`) and
 *    `unchecked` (`verifier === 'fact' | 'citation'`).
 *
 * Never reads deprecated `summary`, `claims`, `more_claims`, `outcome`,
 * `citation_issues`, or `is_issue`.
 */
export function fillReviewOutputKeys(body: IDataObject): IDataObject {
	const fillFailures = (node: unknown): void => {
		if (Array.isArray(node)) {
			node.forEach(fillFailures);
			return;
		}
		if (!node || typeof node !== 'object') return;
		const obj = node as IDataObject;
		const failure = obj.failure;
		if (failure && typeof failure === 'object' && !Array.isArray(failure)) {
			const block = failure as IDataObject;
			if (typeof block.code === 'string') {
				block.failure_reason = nodeNoClaimWord(block.code) as string;
			}
		}
		Object.values(obj).forEach(fillFailures);
	};
	fillFailures(body);

	const warnings = Array.isArray(body.warnings) ? (body.warnings as IDataObject[]) : [];
	const unchecked = Array.isArray(body.unchecked) ? (body.unchecked as IDataObject[]) : [];
	if ('review_id' in body && !('check_id' in body)) {
		body.claim_limit_reached =
			warnings.some(
				(w) =>
					w &&
					typeof w === 'object' &&
					w.code === 'limit_exceeded' &&
					(w.verifier === 'fact' || w.verifier === null || w.verifier === undefined),
			) || unchecked.some((u) => u && typeof u === 'object' && u.verifier === 'fact');
		body.citation_limit_reached =
			warnings.some(
				(w) =>
					w &&
					typeof w === 'object' &&
					w.code === 'limit_exceeded' &&
					w.verifier === 'citation',
			) || unchecked.some((u) => u && typeof u === 'object' && u.verifier === 'citation');
	}
	return body;
}

/**
 * Move every numeric `start`/`end` in `claims[].positions` along by `by`
 * code points. Lenz's offsets index the text exactly as it received it (it
 * strips the text itself and adds its own leading offset back, and maps any
 * normalised match back to raw code points), but this node trims the field
 * before sending it, so without this a claim in a field that starts with
 * blank lines would point that many characters too early in the field the
 * user wrote. The raw `claims[].positions` are shifted in place, so they and
 * `locations` (built from them) both index the field. Null offsets (a URL or
 * a file) stay null.
 */
function shiftPositions(claims: unknown, by: number): void {
	if (!by || !Array.isArray(claims)) return;
	for (const claim of claims) {
		const positions = claim && typeof claim === 'object' ? (claim as IDataObject).positions : undefined;
		if (!Array.isArray(positions)) continue;
		for (const position of positions) {
			if (!position || typeof position !== 'object') continue;
			const p = position as IDataObject;
			if (typeof p.start === 'number') p.start += by;
			if (typeof p.end === 'number') p.end += by;
		}
	}
}

/**
 * An /extract answer (`statements: [{ statement, positions }]` or legacy
 * `claims: [{ claim, positions }]`), given the keys this node has always
 * output: `statement` (when `statements` is present), `claim` (the first
 * statement/claim, or ''), `identified_claims` (every item when there are
 * several, else []), `candidate_claims` (always []) and `locations` (every
 * item with its positions when every item has them, else null), and `status`
 * in this node's word: `not_a_claim` where the API says `no_checkable_claim`.
 *
 * `located` says the request asked for positions (Locate Claims). With it, an
 * empty list (other than a Focus's `no_match`) gives `locations: []`:
 * no item was left, either because none was found in the text or because
 * the text had none to check. Lenz answers both the same way, and this node
 * returned [] for that answer before 0.9.0. Null still means "not located".
 */
export function fillExtractOutputKeys(body: IDataObject, located = false): void {
	if (!Array.isArray(body.statements)) return;
	const rawList = body.statements as unknown[];
	const items = rawList
		.filter((entry) => entry && typeof entry === 'object')
		.map((entry) => asObject(entry));
	const texts = items.map((s) => asText(s.statement));
	if (body.status === 'no_checkable_claim') body.status = 'not_a_claim';
	body.statement = texts[0] ?? '';
	body.claims = items.map((s, i) => ({
		claim: texts[i],
		...(s.positions !== undefined ? { positions: s.positions } : {}),
	}));
	body.claim = texts[0] ?? '';
	body.identified_claims = texts.length > 1 ? texts : [];
	body.candidate_claims = [];
	if (located && !items.length && body.status !== 'no_match') {
		body.locations = [];
	} else {
		body.locations =
			items.length && items.every((c) => Array.isArray(c.positions))
				? items.map((c, i) => ({ statement: texts[i], claim: texts[i], positions: c.positions }))
				: null;
	}
}

// The per-capability blocks this node outputs for /me/usage, in that order:
// each capability's share of the check pool at that capability's price.
// `used` is derived as total - remaining, as Lenz derives it. Node versions
// 1 to 1.4 keep the `ask` block they always output (Ask is retired, so it is
// priced like any other single check); version 2 drops it.
const USAGE_BLOCKS = ['verify', 'assess'] as const;
const DEFAULT_COSTS: Record<(typeof USAGE_BLOCKS)[number], number> = { verify: 1, assess: 1 };

/**
 * A /me/usage answer (the credit pool, `credits`, and the prices, `costs`),
 * given the keys this node outputs: `quota_resets_at` (= `credits.resets_at`),
 * `credits.bonus` (= `credits.extra`) and the `verify` and `assess` blocks.
 * Returned as a new object in this node's key order.
 */
function fillUsageOutputKeys(body: IDataObject): IDataObject {
	const blocks: readonly string[] = USAGE_BLOCKS;
	const pool = body.credits;
	if (!pool || typeof pool !== 'object' || Array.isArray(pool)) return body;
	const credits = pool as IDataObject;
	const whole = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
	const costs = asObject(body.costs);
	const block = (capability: string): IDataObject => {
		const priced = whole(costs[capability]);
		const cost = priced > 0 ? priced : (DEFAULT_COSTS[capability as (typeof USAGE_BLOCKS)[number]] ?? 1);
		const total = Math.floor(whole(credits.total) / cost);
		const remaining = Math.floor(whole(credits.remaining) / cost);
		const extra = Math.floor(whole(credits.extra) / cost);
		return {
			quota_used: Math.max(0, total - remaining),
			quota_total: total,
			quota_remaining: remaining,
			bonus: extra,
			credits: extra,
			remaining,
		};
	};
	const out: IDataObject = {};
	for (const [key, value] of Object.entries(body)) {
		if (key === 'credits') {
			out.quota_resets_at = credits.resets_at ?? null;
			const outCredits: IDataObject = {};
			for (const [k, v] of Object.entries(credits)) {
				if (k === 'resets_at') outCredits.bonus = credits.extra ?? 0;
				outCredits[k] = v;
			}
			if (!('bonus' in outCredits)) outCredits.bonus = credits.extra ?? 0;
			out.credits = outCredits;
		} else if (key === 'extract') {
			for (const capability of blocks) out[capability] = block(capability);
			out[key] = value;
		} else {
			out[key] = value;
		}
	}
	for (const capability of blocks) {
		if (!(capability in out)) out[capability] = block(capability);
	}
	return out;
}

/**
 * When `httpRequestWithAuthentication` throws on `encoding: 'arraybuffer'`,
 * the raw response data is a binary buffer or ArrayBuffer rather than parsed JSON.
 * NodeApiError constructs with a generic message and "Request failed with status code XXX" description.
 * This helper parses the binary body and hydrates context.data and description across all node versions.
 */
function hydrateBinaryError(error: unknown): void {
	if (!error || typeof error !== 'object') return;
	const e = error as IDataObject;
	const eData =
		(e.context as IDataObject | undefined)?.data ??
		(e.response as IDataObject | undefined)?.data ??
		e.body;
	const isBinary = Buffer.isBuffer(eData) || eData instanceof ArrayBuffer || ArrayBuffer.isView(eData);
	if (!isBinary) return;

	const parsed = responseBodyOf(error);
	if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length > 0) {
		if (!e.context || typeof e.context !== 'object') e.context = {};
		(e.context as IDataObject).data = parsed;
		if (typeof parsed.detail === 'string' && parsed.detail.trim()) {
			const detail = parsed.detail.trim();
			if (
				typeof e.description !== 'string' ||
				!e.description ||
				/^Request failed with status code \d+$/i.test(String(e.description))
			) {
				e.description = detail;
			}
		}
	}
}

/**
 * A refusal, rewritten IN PLACE as this node has always read it
 * (errorBodyAsNodeReads), so everything that reads the error afterwards (the
 * messages, the error output's fields, the retry logic) sees the fields and
 * words it was built on, on every node version. n8n has already built the
 * error's `description` from the body; where it did, it is rebuilt the same
 * way from the rewritten body.
 */
function readErrorAsNodeReads(node: INode, error: unknown, method: string, path: string): void {
	const status = statusCodeOf(error);
	const body = responseBodyOf(error);
	if (status === undefined || status < 400 || !Object.keys(body).length) return;
	// A binary or text error body (a file export) is replaced by the parsed
	// one, so the rewrite below lands where n8n and the handlers read it.
	const eContext = (error as { context?: IDataObject })?.context;
	if (eContext && (Buffer.isBuffer(eContext.data) || typeof eContext.data === 'string' || eContext.data instanceof ArrayBuffer || ArrayBuffer.isView(eContext.data))) {
		eContext.data = body;
	} else {
		const eAny = error as Record<string, unknown>;
		if (eAny && (Buffer.isBuffer(eAny.body) || typeof eAny.body === 'string' || eAny.body instanceof ArrayBuffer || ArrayBuffer.isView(eAny.body))) {
			eAny.body = body;
		}
	}
	const read = errorBodyAsNodeReads(status, body, method, path.split('?')[0]);
	const before = bodyDescription(node, body, status);
	for (const key of Object.keys(body)) delete body[key];
	Object.assign(body, read);
	const e = error as { description?: string | null };
	if (before !== undefined && e && typeof e === 'object' && e.description === before) {
		e.description = bodyDescription(node, read, status) ?? null;
	} else if (e && typeof e === 'object' && typeof e.description === 'string' && /^Request failed with status code \d+$/i.test(e.description)) {
		if (typeof read.error === 'string' && read.error) {
			e.description = read.error;
		}
	}
}

/** The description n8n derives from an error body, if it finds one. */
function bodyDescription(node: INode, body: IDataObject, status: number): string | undefined {
	const derived = new NodeApiError(node, { ...body } as JsonObject, { httpCode: String(status) })
		.description;
	return typeof derived === 'string' && derived ? derived : undefined;
}

// Codes the API sends that this node's error output has never carried
// (outside review/check/certificate endpoints, which always carry one).
const CODELESS = new Set([
	'not_authenticated',
	'not_found',
	'idempotency_body_mismatch',
	'idempotency_conflict',
	'malformed_body',
	'method_not_allowed',
	'validation_error',
	'blank_input',
	'unsupported_language',
	'too_many_items',
	'internal_error',
	'invalid_request',
]);

// Codes this node's error output repeats as `error`.
const ERROR_ECHO_CODES = new Set([
	'framing_failed',
	'extraction_failed',
	'private_claim',
	'invalid_selection',
	'no_selection_pending',
]);

const isReviewFamily = (path: string): boolean =>
	path === '/review' ||
	path === '/review/file' ||
	path === '/reviews' ||
	path.startsWith('/reviews/') ||
	path === '/check' ||
	path === '/checks' ||
	path.startsWith('/checks/') ||
	path === '/certificates' ||
	path.startsWith('/certificates/');

/** `from` renamed to `to`. */
function renameKey(o: IDataObject, from: string, to: string): void {
	if (from in o) {
		o[to] = o[from];
		delete o[from];
	}
}

/** This node's names for a wait and a docs link. */
function nodeWaitAndLink(o: IDataObject, status: number): void {
	const code = o.code;
	if (status === 429 && code === 'extract_daily_limit') renameKey(o, 'retry_after', 'reset_in_seconds');
	if (
		status === 429 &&
		(code === 'review_in_flight' || code === 'citecheck_in_flight' || code === 'check_in_flight')
	) {
		renameKey(o, 'retry_after', 'retry_after_seconds');
	}
	if (status === 402 || status === 429 || status === 503) renameKey(o, 'docs_url', 'doc_url');
}

/** A field validation item in this node's order: `type`, `loc`, `msg`, then the rest. */
function validationItem(item: unknown): unknown {
	if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
	const from = item as IDataObject;
	const out: IDataObject = {};
	for (const key of ['type', 'loc', 'msg']) if (key in from) out[key] = from[key];
	for (const [key, value] of Object.entries(from)) if (!(key in out)) out[key] = value;
	return out;
}

/**
 * An error body (`{ detail, code, errors? }` on every refusal), read as this
 * node was built to read it, so every field and message it shows keeps the
 * value it always had.
 */
export function errorBodyAsNodeReads(
	status: number,
	body: IDataObject,
	method: string,
	path: string,
): IDataObject {
	const out: IDataObject = { ...body };
	let code = typeof out.code === 'string' ? out.code : '';
	if (status === 502 && code === 'internal' && method === 'POST') {
		const older = path === '/extract' || path === '/extract/file' ? 'extraction_failed' : '';
		if (older) {
			code = older;
			out.code = older;
		}
	}
	const errors = Array.isArray(out.errors) ? (out.errors as unknown[]) : null;
	if (isReviewFamily(path)) {
		if (code === 'not_authenticated') delete out.code;
		if (status === 422) {
			const detail = out.detail;
			if (method === 'POST' && (path === '/review' || path === '/review/file') && typeof detail === 'string') {
				if (code === 'blank_input' || code === 'unsupported_language') {
					out.code = 'validation_error';
					if (code === 'unsupported_language' && !detail.startsWith('language: ')) {
						out.detail = `language: ${detail}`;
					}
				}
			}
			if (errors) {
				const first = errors.find((e) => e && typeof e === 'object') as IDataObject | undefined;
				const loc = first?.loc;
				if (Array.isArray(loc) && loc[1] === 'payload' && typeof first?.msg === 'string') {
					out.detail = `${loc.slice(1).join('.')}: ${first.msg}`;
				}
				out.errors = errors.map((item) => {
					if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
					const from = item as IDataObject;
					const o: IDataObject = {};
					if ('loc' in from) o.loc = from.loc;
					if ('msg' in from) {
						o.msg = from.msg === detail && out.detail !== detail ? out.detail : from.msg;
					}
					return o;
				}) as IDataObject[];
			} else if (code === 'idempotency_body_mismatch') {
				out.errors = [{ loc: ['header'], msg: out.detail }] as IDataObject[];
			}
		}
		if (
			status === 402 &&
			method === 'POST' &&
			path === '/check' &&
			typeof out.remaining === 'number' &&
			typeof out.credits_remaining !== 'number'
		) {
			out.credits_remaining = out.remaining;
		}
		nodeWaitAndLink(out, status);
		return out;
	}
	const schemaItems =
		status === 422 &&
		code === 'validation_error' &&
		errors !== null &&
		errors.length > 0 &&
		errors.every(
			(e) =>
				e && typeof e === 'object' && typeof (e as IDataObject).type === 'string' && (e as IDataObject).type !== code,
		);
	if (schemaItems && errors) {
		const items: IDataObject = { detail: errors.map(validationItem) as IDataObject[] };
		for (const [key, value] of Object.entries(out)) {
			if (key === 'detail' || key === 'code' || key === 'errors') continue;
			items[key === 'docs_url' ? 'doc_url' : key] = value;
		}
		return items;
	}
	if (CODELESS.has(code)) delete out.code;
	delete out.errors;
	nodeWaitAndLink(out, status);
	// These refusals repeated their code as `error`, right after it.
	if (ERROR_ECHO_CODES.has(code)) {
		const echoed: IDataObject = {};
		for (const [key, value] of Object.entries(out)) {
			echoed[key] = value;
			if (key === 'code') echoed.error = value;
		}
		return echoed;
	}
	return out;
}

const MAX_CHECKS_ERROR = 'Max Checks must be a whole number of 1 or more';

function parseMaxChecks(raw: unknown, fail: (message: string) => never): number | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw === 'number') {
		if (!Number.isSafeInteger(raw) || raw < 1) {
			fail(MAX_CHECKS_ERROR);
		}
		return raw;
	}
	if (typeof raw === 'string') {
		const trimmed = raw.trim();
		if (trimmed === '') return undefined;
		const n = Number(trimmed);
		if (!Number.isSafeInteger(n) || n < 1) {
			fail(MAX_CHECKS_ERROR);
		}
		return n;
	}
	fail(MAX_CHECKS_ERROR);
}

// The canonical review budget: optional top-level `max_checks` (omitted when
// blank so Lenz checks all extracted statements and citations) and
// `suggest_edits` when set. Never sends deprecated `escalate` or
// `max_citations`.
function reviewBudget(options: IDataObject, fail: (message: string) => never): IDataObject {
	const budget: IDataObject = {};
	const maxChecks = parseMaxChecks(options.maxChecks, fail);
	if (maxChecks !== undefined) budget.max_checks = maxChecks;
	if (options.suggestEdits !== undefined) budget.suggest_edits = Boolean(options.suggestEdits);
	return budget;
}

// Server-side caps on POST /reviews/{review_id}/continue `item_ids`.
const MAX_CONTINUE_ITEM_IDS = 200;
const MAX_CONTINUE_ITEM_ID_CHARS = 64;

const REVIEW_VERIFIER_OPTIONS: INodePropertyOptions[] = [
	{
		name: 'Citation',
		value: 'citation',
		description: 'Verify cited URLs, DOIs, and legal references against their sources',
	},
	{
		name: 'Fact',
		value: 'fact',
		description: 'Verify factual statements against primary and authoritative sources',
	},
	{
		name: 'Logic',
		value: 'logic',
		description: 'Check internal logical consistency and structural references',
	},
	{
		name: 'Math',
		value: 'math',
		description: 'Check arithmetic, percentages, totals, and unit conversions',
	},
	{
		name: 'Reference',
		value: 'reference',
		description: 'Check internal document cross-references (sections, tables, figures, appendices)',
	},
	{
		name: 'Visual',
		value: 'visual',
		description: 'Check figures, charts, and tables in uploaded PDF and Word documents',
	},
];

const AUTHENTICATION_OPTIONS = [
	{
		name: 'OAuth',
		value: 'oAuth2',
		description:
			'Sign in with your Lenz account; n8n registers itself with Lenz automatically, no API key needed',
	},
	{
		name: 'API Key',
		value: 'apiKey',
		description: 'Paste a Lenz API key',
	},
];

export class Lenz implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Lenz',
		name: 'lenz',
		icon: { light: 'file:lenz.svg', dark: 'file:lenz.dark.svg' },
		group: ['transform'],
		version: 3,
		subtitle: '={{$parameter["operation"]}}',
		description: 'Check facts, figures, and citations in your workflows with sourced verdicts',
		defaults: {
			name: 'Lenz',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		credentials: [
			{
				name: 'lenzApi',
				required: true,
				displayOptions: { show: { authentication: ['apiKey'] } },
			},
			{
				name: 'lenzOAuth2Api',
				required: true,
				displayOptions: { show: { authentication: ['oAuth2'] } },
			},
		],
		properties: [
			{
				displayName: 'Authentication',
				name: 'authentication',
				type: 'options',
				noDataExpression: true,
				options: AUTHENTICATION_OPTIONS,
				default: 'oAuth2',
			},
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Account',
						value: 'account',
					},
					{
						name: 'Certificate',
						value: 'certificate',
					},
					{
						name: 'Check',
						value: 'check',
					},
					{
						name: 'Extract',
						value: 'extract',
					},
					{
						name: 'Review',
						value: 'review',
					},
				],
				default: 'review',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: { resource: ['account'] },
				},
				options: [
					{
						name: 'Get Usage',
						value: 'usage',
						description:
							'Check your account balance of checks, what each operation costs, and when checks reset. Checks are per account, shared across your API keys.',
						action: 'Check usage and remaining checks',
					},
					{
						name: 'Get Webhook Secret',
						value: 'webhookSecret',
						description:
							"OAuth connections only: the secret Lenz signs this connection's webhook deliveries with. Run it once before using a Webhook URL; an API key's secret is on lenz.io/api-credentials.",
						action: 'Get the webhook signing secret',
					},
				],
				default: 'usage',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: { resource: ['certificate'] },
				},
				options: [
					{
						name: 'Get',
						value: 'getCertificate',
						description: 'Download a signed JSON warranty certificate by its ID',
						action: 'Get a warranty certificate',
					},
					{
						name: 'Get Many',
						value: 'listCertificates',
						description: 'Retrieve the warranty certificates stored in your Lenz account',
						action: 'Get many warranty certificates',
					},
				],
				default: 'getCertificate',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: { resource: ['check'] },
				},
				options: [
					{
						name: 'Cancel',
						value: 'cancelCheck',
						description:
							'Stop a running check. You pay only for the items it completed; the rest is refunded. A check that already finished is returned unchanged.',
						action: 'Cancel a check',
					},
					{
						name: 'Check Statements',
						value: 'check',
						description: 'Run the fact or citation verifier on up to 20 statements',
						action: 'Check statements',
					},
					{
						name: 'Delete',
						value: 'deleteCheck',
						description: 'Permanently delete a check and its stored statements and findings',
						action: 'Delete a check',
					},
					{
						name: 'Get',
						value: 'getCheck',
						description: 'Retrieve a check by its ID',
						action: 'Get a check',
					},
					{
						name: 'Get Many',
						value: 'listChecks',
						description: 'Retrieve the checks stored in your Lenz account',
						action: 'Get many checks',
					},
				],
				default: 'check',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: { resource: ['extract'] },
				},
				options: [
					{
						name: 'Extract Statements',
						value: 'extract',
						description:
							'Pull factual statements out of text, an uploaded file (.docx, .pdf, .html, .md, .txt, .png, .jpg, .webp, .mp3, .m4a, .wav, .ogg, .webm), or a public web page, Google Doc, PDF, YouTube video, image, or audio URL. 1 check per call that returns at least one statement (a call that finds none, or is answered from the cache, costs nothing), capped at 1,000 calls per account per day, shared across your API keys (resets 00:00 UTC).',
						action: 'Extract factual statements from text',
					},
				],
				default: 'extract',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: { resource: ['review'] },
				},
				options: [
					{
						name: 'Cancel',
						value: 'cancelReview',
						description:
							'Stop a running review and every check it is running. You pay only for what it delivered; the rest is refunded. A review that already finished is returned unchanged.',
						action: 'Cancel a review',
					},
					{
						name: 'Continue',
						value: 'continueReview',
						description:
							'Run the unchecked items of an existing review, resume any pending verifiers, or retry failed items that were not charged. Findings are added to the same review.',
						action: 'Continue a review',
					},
					{
						name: 'Export',
						value: 'exportReview',
						description:
							'Download a completed review as a Word document (.docx) with the findings marked in the draft, or as a PDF sign-off report',
						action: 'Export a completed review as a file',
					},
					{
						name: 'Get',
						value: 'getReview',
						description: 'Retrieve a review by its ID',
						action: 'Get a review',
					},
					{
						name: 'Get Many',
						value: 'listReviews',
						description: 'Retrieve the reviews stored in your Lenz account',
						action: 'Get many reviews',
					},
					{
						name: 'Review Draft',
						value: 'reviewDraft',
						description:
							'Review a whole draft, URL, or uploaded file (.docx, .pdf, .html, .md, .txt, .png, .jpg, .webp, .mp3, .m4a, .wav, .ogg, .webm): find its statements and run up to six verifiers on them: fact, citation, math, visual (.pdf and .docx files only), logic, and reference',
						action: 'Review a draft',
					},
				],
				default: 'reviewDraft',
			},
			// ── Check Statements ──────────────────────────────────────────────
			{
				displayName: 'Verifier',
				name: 'verifier',
				type: 'options',
				required: true,
				options: [
					{
						name: 'Citation',
						value: 'citation',
						description:
							'Verify whether each cited URL, DOI, or legal citation supports its statement (1 check per citation checked)',
					},
					{
						name: 'Fact',
						value: 'fact',
						description:
							'Check factual accuracy against primary and authoritative sources (1 check per statement)',
					},
				],
				default: 'fact',
				displayOptions: {
					show: { operation: ['check'] },
				},
				description:
					'Which verifier to run on the submitted statements. For math or logic checks, use Review Draft with Verifiers set to Math or Logic.',
			},
			{
				displayName: 'Items',
				name: 'items',
				placeholder: 'Add Item',
				type: 'fixedCollection',
				typeOptions: { multipleValues: true, multipleValueButtonText: 'Add Item' },
				default: {},
				displayOptions: {
					show: { operation: ['check'] },
				},
				description: 'The statements to check (up to 20 items)',
				options: [
					{
						name: 'item',
						displayName: 'Item',
						values: [
							{
								displayName: 'Cite',
								name: 'cite',
								type: 'string',
								default: '',
								placeholder: '42 U.S.C. § 1983',
								description: 'Cited legal or academic reference string (Citation verifier only)',
							},
							{
								displayName: 'Context',
								name: 'context',
								type: 'string',
								default: '',
								description:
									'Optional context for this statement: brief entity or scope disambiguation (up to 1,000 characters, not evidence, Fact verifier only)',
							},
							{
								displayName: 'DOI',
								name: 'doi',
								type: 'string',
								default: '',
								placeholder: '10.1038/nature12373',
								description: 'Cited DOI (Citation verifier only)',
							},
							{
								displayName: 'Published Date',
								name: 'published_date',
								type: 'string',
								default: '',
								placeholder: 'YYYY-MM-DD',
								description: 'Publication date of the cited source (YYYY-MM-DD, Citation verifier only)',
							},
							{
								displayName: 'Review Index',
								name: 'review_index',
								type: 'string',
								default: '',
								placeholder: '0',
								description:
									'Deprecated: use Continue on the Review resource instead. Kept for saved workflows: 0-based index of the item within the parent review (with Review ID).',
							},
							{
								displayName: 'Source Text',
								name: 'source_text',
								type: 'string',
								typeOptions: { rows: 4 },
								default: '',
								description:
									'Full text of the cited source when not publicly fetchable (Citation verifier only)',
							},
							{
								displayName: 'Statement',
								name: 'statement',
								type: 'string',
								typeOptions: { rows: 2 },
								default: '',
								description: 'The statement to check',
							},
							{
								displayName: 'URL',
								name: 'url',
								type: 'string',
								default: '',
								placeholder: 'https://example.com/article',
								description: 'Cited HTTP(S) URL (Citation verifier only)',
							},
						],
					},
				],
			},
			{
				displayName: 'Options',
				name: 'checkOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: {
					show: { operation: ['check'] },
				},
				options: [
					{
						displayName: 'Context',
						name: 'context',
						type: 'string',
						default: '',
						displayOptions: {
							hide: {
								'/verifier': ['citation'],
							},
						},
						description:
							'Optional shared context applied to any item without its own Context: brief entity or scope disambiguation (up to 1,000 characters, not evidence)',
					},
					{
						displayName: 'Exclude Sources',
						name: 'excludeSources',
						type: 'string',
						default: '',
						placeholder: 'example.com, https://example.com/article',
						displayOptions: {
							show: {
								'/verifier': ['fact'],
							},
						},
						description:
							'Optional comma- or newline-separated HTTP(S) URLs, DOIs, or bare domains (up to 20) to exclude from search evidence',
					},
					{
						displayName: 'Language',
						name: 'language',
						type: 'options',
						options: LANGUAGE_OPTIONS_WITH_AUTO,
						default: '',
						description:
							'Optional response language. Defaults to English. Auto answers in the language of the submitted statements.',
					},
					{
						displayName: 'Max Wait (Seconds)',
						name: 'maxWaitSeconds',
						type: 'number',
						default: JOB_MAX_WAIT_DEFAULT_SECONDS,
						typeOptions: { minValue: 10, maxValue: 900 },
						description:
							'With Wait for Completion on: the longest to keep polling before returning Status "timeout" with the ID. A ceiling, not a delay. Giving up never cancels the job; fetch it later with Get on the Check resource.',
					},
					{
						displayName: 'Review ID',
						name: 'reviewId',
						type: 'string',
						default: '',
						description:
							'Deprecated: use Continue on the Review resource instead. Kept for saved workflows: review_id of the parent review to inherit settings from and record findings on.',
					},
					{
						displayName: 'Suggest Rewrite',
						name: 'suggestRewrite',
						type: 'boolean',
						default: false,
						description:
							"Whether to add a Suggested Rewrite to each row: the statement with its wrong part corrected, when the check found it inaccurate with high confidence (null otherwise). No extra checks. It comes from the check's reasoning and is not itself verified: review it before using it.",
					},
					{
						displayName: 'Visibility',
						name: 'visibility',
						type: 'options',
						options: [
							{
								name: 'Private',
								value: 'private',
								description: 'Only reachable with your Lenz credential',
							},
							{
								name: 'Unlisted',
								value: 'unlisted',
								description: 'Reachable by direct link, but not listed in the public library',
							},
						],
						default: 'private',
						description: 'Who can reach the check once it completes',
					},
					{
						displayName: 'Wait for Completion',
						name: 'waitForCompletion',
						type: 'boolean',
						default: true,
						description:
							'Whether to poll until it finishes. Turn off to return the ID immediately and collect the result later with Get on the Check resource, or a webhook.',
					},
					{
						displayName: 'Webhook URL',
						name: 'webhookUrl',
						type: 'string',
						default: '',
						description:
							'URL Lenz POSTs the signed result to when it finishes. It needs a signing secret: with an API key, set one on lenz.io/api-credentials; with OAuth, run Account → Get Webhook Secret first.',
					},
				],
			},
			{
				displayName: 'Check ID',
				name: 'checkId',
				type: 'string',
				default: '',
				required: true,
				displayOptions: {
					show: { operation: ['getCheck', 'cancelCheck', 'deleteCheck'] },
				},
				description: 'The check_id Check Statements returned',
			},
			{
				displayName: 'Certificate ID',
				name: 'certificateId',
				type: 'string',
				default: '',
				required: true,
				displayOptions: {
					show: { operation: ['getCertificate'] },
				},
				description:
					'The certificate_id from a Covered Verification fact finding or Get Many (Certificate resource)',
			},
			// ── Extract & Review Draft Inputs ─────────────────────────────────
			{
				displayName: 'Input',
				name: 'inputSource',
				type: 'options',
				required: true,
				options: [
					{
						name: 'Binary File',
						value: 'binary',
						description:
							'An uploaded .docx, .pdf, .html, .md, .txt, .png, .jpg, .webp, .mp3, .m4a, .wav, .ogg, or .webm file from an input binary field (up to 10 MB)',
					},
					{
						name: 'Text or URL',
						value: 'text',
						description:
							'Plain text or a public http(s) URL (web page, Google Doc, PDF, YouTube video, image, or audio)',
					},
				],
				default: 'text',
				displayOptions: {
					show: { operation: ['extract', 'reviewDraft'] },
				},
			},
			{
				displayName: 'Input Binary Field',
				name: 'binaryPropertyName',
				type: 'string',
				default: 'data',
				required: true,
				displayOptions: {
					show: { operation: ['extract', 'reviewDraft'], inputSource: ['binary'] },
				},
				description:
					'The name of the input binary field holding the file to upload (.docx, .pdf up to 300 pages, .html, .md, .txt, .png, .jpg, .webp, .mp3, .m4a, .wav, .ogg, or .webm, up to 10 MB)',
			},
			{
				displayName: 'Text',
				name: 'text',
				type: 'string',
				typeOptions: { rows: 3 },
				default: '',
				required: true,
				displayOptions: {
					show: { operation: ['extract'] },
					hide: { inputSource: ['binary'] },
				},
				description:
					"The text to pull the factual statements out of, or a single public web page, Google Doc, PDF, YouTube video, image, or audio URL. Lenz reads the page, a Google Doc, a PDF (.pdf), a YouTube video's transcript, an image (.png, .jpg, .jpeg, .webp), or an audio recording (.mp3, .m4a, .wav, .ogg, .webm), and extracts the factual statements from its first 50,000 characters; pages behind a login can't be read. A URL call typically takes 5-40 seconds.",
			},
			{
				displayName: 'Options',
				name: 'extractOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: {
					show: { operation: ['extract'] },
				},
				options: [
					{
						displayName: 'Context',
						name: 'context',
						type: 'string',
						typeOptions: { rows: 3 },
						default: '',
						displayOptions: {
							hide: { '/inputSource': ['binary'] },
						},
						description:
							'Optional brief surrounding text or title (up to 1,500 characters) used only to disambiguate subjects and pronouns in the text. Not extracted or checked.',
					},
					{
						displayName: 'End Page (PDF)',
						name: 'endPage',
						type: 'number',
						typeOptions: { minValue: 1, maxValue: 300 },
						default: '',
						displayOptions: {
							show: { '/inputSource': ['binary'] },
						},
						description:
							'Optional last PDF page to read (1-indexed, inclusive, 1-300; PDF files only). Leave empty to read through the last page.',
					},
					{
						displayName: 'Focus',
						name: 'focus',
						type: 'string',
						default: '',
						placeholder: 'Market size, growth and competitors',
						description:
							'Optional hint that narrows the result to the statements it describes, at most 300 characters. It only selects from the statements the extractor already found — it cannot add one, reword one, or change what counts as a statement. When nothing matches, Status comes back as no_match with an empty list; the unfocused statements are never substituted. Costs no extra checks.',
					},
					{
						displayName: 'Language',
						name: 'language',
						type: 'options',
						options: LANGUAGE_OPTIONS_WITH_AUTO,
						default: '',
						description:
							'Optional response language. Defaults to English. Auto answers in the language of the submitted text (or of the page when the input is a URL, with English for a text too short to tell).',
					},
					{
						displayName: 'Locate Claims',
						name: 'locate',
						type: 'boolean',
						default: false,
						description:
							'Whether to return only the statements traced back to the text, with where each is made in Locations: up to 10 positions per statement, each with Start and End (in Unicode code points of the Text field, so in a Code node use Array.from(text).slice(start, end), not text.slice) and the passage. A statement found nowhere in the text, or with a different figure, is left out; Locations is an empty list when no statement is left, and null on a Focus no_match. Adds a few seconds, at most 20. If Lenz cannot locate the statements, Locations is null and the list is returned unfiltered. For a URL or a file, Start and End are null and the passage is given. No extra checks.',
					},
					{
						displayName: 'Start Page (PDF)',
						name: 'startPage',
						type: 'number',
						typeOptions: { minValue: 1, maxValue: 300 },
						default: '',
						displayOptions: {
							show: { '/inputSource': ['binary'] },
						},
						description:
							'Optional first PDF page to read (1-indexed, inclusive, 1-300; PDF files only). Leave empty to start at page 1.',
					},
				],
			},
			// ── Review ────────────────────────────────────────────────────────
			{
				displayName: 'Draft',
				name: 'draft',
				type: 'string',
				typeOptions: { rows: 6 },
				default: '',
				required: true,
				displayOptions: {
					show: { operation: ['reviewDraft'] },
					hide: { inputSource: ['binary'] },
				},
				description:
					'The draft to review, up to 150,000 characters (longer text is cut and reported as input_truncated), or one public http(s) URL to a web page, Google Doc, PDF (.pdf), YouTube video, image (.png, .jpg, .jpeg, .webp), or audio recording (.mp3, .m4a, .wav, .ogg, .webm) to read it from (up to 50,000 characters)',
			},
			{
				displayName: 'Options',
				name: 'reviewOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: {
					show: { operation: ['reviewDraft'] },
				},
				options: [
					{
						displayName: 'Context',
						name: 'context',
						type: 'string',
						typeOptions: { rows: 3 },
						default: '',
						displayOptions: {
							hide: { '/inputSource': ['binary'] },
						},
						description:
							'Optional brief surrounding text or title (up to 1,500 characters) used only to disambiguate subjects and pronouns in the text. Not extracted or checked.',
					},
					{
						displayName: 'End Page (PDF)',
						name: 'endPage',
						type: 'number',
						typeOptions: { minValue: 1, maxValue: 300 },
						default: '',
						displayOptions: {
							show: { '/inputSource': ['binary'] },
						},
						description:
							'Optional last PDF page to read (1-indexed, inclusive, 1-300; PDF files only). Leave empty to read through the last page.',
					},
					{
						displayName: 'Exclude Sources',
						name: 'excludeSources',
						type: 'string',
						default: '',
						placeholder: 'example.com, https://example.com/article',
						description:
							'Optional comma- or newline-separated HTTP(S) URLs, DOIs, or bare domains (up to 20) to exclude from fact search evidence',
					},
					{
						displayName: 'Language',
						name: 'language',
						type: 'options',
						options: LANGUAGE_OPTIONS_WITH_AUTO,
						default: '',
						description:
							'Optional response language. Defaults to English. Auto answers in the language of the draft, one language for the whole review.',
					},
					{
						displayName: 'Max Checks',
						name: 'maxChecks',
						type: 'number',
						default: '',
						typeOptions: { minValue: 1 },
						description:
							'Optional cap on how many checks the review runs across the draft, most check-worthy statements first: fact and citation checks, plus math, visual (PDF and DOCX uploads), logic and reference issues found (a whole number, 1 or more). Leave empty to check all extracted statements and citations. Clean math, visual, logic and reference checks cost nothing extra. Statements and citations past the cap are listed in unchecked; run them with Continue. To extract factual statements without checking them, use Extract Statements.',
					},
					{
						displayName: 'Max Wait (Seconds)',
						name: 'maxWaitSeconds',
						type: 'number',
						default: JOB_MAX_WAIT_DEFAULT_SECONDS,
						typeOptions: { minValue: 10, maxValue: 900 },
						description:
							'With Wait for Completion on: the longest to keep polling before returning Status "timeout" with the ID. A ceiling, not a delay. Giving up never cancels the job; fetch it later with Get on the Review resource.',
					},
					{
						displayName: 'Start Page (PDF)',
						name: 'startPage',
						type: 'number',
						typeOptions: { minValue: 1, maxValue: 300 },
						default: '',
						displayOptions: {
							show: { '/inputSource': ['binary'] },
						},
						description:
							'Optional first PDF page to read (1-indexed, inclusive, 1-300; PDF files only). Leave empty to start at page 1.',
					},
					{
						displayName: 'Suggest Edits',
						name: 'suggestEdits',
						type: 'boolean',
						default: false,
						description:
							'Whether to add, for each finding with a suggested rewrite, the smallest edits to the draft that make it say what the rewrite says (suggestion.edits). No extra checks, but the review takes longer. The edits are not verified themselves.',
					},
					{
						displayName: 'Verifiers',
						name: 'verifiers',
						type: 'multiOptions',
						options: REVIEW_VERIFIER_OPTIONS,
						default: [],
						description: 'Optional subset of verifiers to run. Leave empty to run all six verifiers.',
					},
					{
						displayName: 'Visibility',
						name: 'visibility',
						type: 'options',
						options: [
							{
								name: 'Private',
								value: 'private',
								description: 'Only reachable with your Lenz credential',
							},
							{
								name: 'Unlisted',
								value: 'unlisted',
								description: 'Reachable by direct link, but not listed in the public library',
							},
						],
						default: 'private',
						description: 'Who can reach the review once it completes',
					},
					{
						displayName: 'Wait for Completion',
						name: 'waitForCompletion',
						type: 'boolean',
						default: true,
						description:
							'Whether to poll until it finishes. Turn off to return the ID immediately and collect the result later with Get on the Review resource, or a webhook.',
					},
					{
						displayName: 'Webhook URL',
						name: 'webhookUrl',
						type: 'string',
						default: '',
						description:
							'URL Lenz POSTs the signed result to when it finishes. It needs a signing secret: with an API key, set one on lenz.io/api-credentials; with OAuth, run Account → Get Webhook Secret first.',
					},
				],
			},
			{
				displayName: 'Review ID',
				name: 'reviewId',
				type: 'string',
				default: '',
				required: true,
				displayOptions: {
					show: { operation: ['getReview', 'continueReview', 'exportReview', 'cancelReview'] },
				},
				description: 'The review_id Review Draft returned',
			},
			{
				displayName: 'Options',
				name: 'continueOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: {
					show: { operation: ['continueReview'] },
				},
				options: [
					{
						displayName: 'Item IDs',
						name: 'itemIds',
						type: 'string',
						default: '',
						placeholder: 'itm_abc123, itm_def456',
						description:
							'Optional comma- or newline-separated item_id values (itm_..., up to 200), or an expression returning an array of them: unchecked items to run, or failed findings that were not charged to retry. Leave empty to run all eligible items. Cannot be combined with Verifiers.',
					},
					{
						displayName: 'Max Checks',
						name: 'maxChecks',
						type: 'number',
						default: '',
						typeOptions: { minValue: 1 },
						description:
							'Optional cap on how many checks this continuation runs (a whole number, 1 or more). Leave empty to run all eligible items.',
					},
					{
						displayName: 'Max Wait (Seconds)',
						name: 'maxWaitSeconds',
						type: 'number',
						default: JOB_MAX_WAIT_DEFAULT_SECONDS,
						typeOptions: { minValue: 10, maxValue: 900 },
						description:
							'With Wait for Completion on: the longest to keep polling before returning Status "timeout" with the review and run IDs. A ceiling, not a delay. Giving up never cancels the continuation; fetch it later with Get on the Review resource.',
					},
					{
						displayName: 'Verifiers',
						name: 'verifiers',
						type: 'multiOptions',
						options: REVIEW_VERIFIER_OPTIONS,
						default: [],
						description:
							'Optional subset of verifiers to continue. Leave empty to continue all six verifiers. Cannot be combined with Item IDs.',
					},
					{
						displayName: 'Wait for Completion',
						name: 'waitForCompletion',
						type: 'boolean',
						default: true,
						description:
							'Whether to poll until the continuation finishes. Turn off to return the run ID immediately and collect the result later with Get on the Review resource, or the webhook set on the original review.',
					},
				],
			},
			{
				displayName: 'Export Format',
				name: 'exportFormat',
				type: 'options',
				options: [
					{
						name: 'PDF',
						value: 'pdf',
						description: 'A sign-off report that groups the findings by what needs attention. The only format for a review of a URL.',
					},
					{
						name: 'Word',
						value: 'docx',
						description: 'The draft with the findings and suggested edits marked in it',
					},
				],
				default: 'docx',
				required: true,
				displayOptions: {
					show: { operation: ['exportReview'] },
				},
			},
			{
				displayName: 'Put Output File in Field',
				name: 'binaryPropertyName',
				type: 'string',
				default: 'data',
				required: true,
				displayOptions: {
					show: { operation: ['exportReview'] },
				},
				description: 'The name of the output binary field to store the exported file in',
			},
			{
				displayName: 'Options',
				name: 'getReviewOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: {
					show: { operation: ['getReview'] },
				},
				options: [
					{
						displayName: 'Issues Only',
						name: 'issuesOnly',
						type: 'boolean',
						default: false,
						description:
							'Whether to return only flagged findings and failures (cannot be combined with Triage Filter)',
					},
					{
						displayName: 'Run ID',
						name: 'runId',
						type: 'string',
						default: '',
						description:
							'Optional run_id of the continuation to report in the continuation block. Leave empty for the active or most recent one.',
					},
					{
						displayName: 'Triage Filter',
						name: 'triage',
						type: 'multiOptions',
						default: [],
						options: [
							{
								name: 'Fix',
								value: 'fix',
								description: 'Findings that need correction',
							},
							{
								name: 'Not Checked',
								value: 'not_checked',
								description: 'Findings that could not be checked',
							},
							{
								name: 'OK',
								value: 'ok',
								description: 'Findings that passed verification',
							},
							{
								name: 'Review',
								value: 'review',
								description: 'Findings that need human review',
							},
						],
						description:
							'Filter returned findings by triage bucket (cannot be combined with Issues Only)',
					},
				],
			},
			// ── Pagination & List Filters ─────────────────────────────────────
			{
				displayName: 'Return All',
				name: 'returnAll',
				type: 'boolean',
				default: false,
				displayOptions: {
					show: { operation: ['listReviews', 'listChecks', 'listCertificates'] },
				},
				description: 'Whether to return all results or only up to a given limit',
			},
			{
				displayName: 'Limit',
				name: 'limit',
				type: 'number',
				typeOptions: { minValue: 1 },
				default: 50,
				displayOptions: {
					show: {
						operation: ['listReviews', 'listChecks', 'listCertificates'],
						returnAll: [false],
					},
				},
				description: 'Max number of results to return',
			},
			{
				displayName: 'Filters',
				name: 'reviewFilters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				displayOptions: {
					show: { operation: ['listReviews'] },
				},
				options: [
					{
						displayName: 'Created After',
						name: 'createdAfter',
						type: 'string',
						default: '',
						placeholder: '2026-10-01T00:00:00Z',
						description: 'Only return reviews created at or after this ISO-8601 timestamp',
					},
					{
						displayName: 'Status',
						name: 'status',
						type: 'options',
						options: [
							{ name: 'All', value: '' },
							{ name: 'Cancelled', value: 'cancelled' },
							{ name: 'Completed', value: 'completed' },
							{ name: 'Failed', value: 'failed' },
							{ name: 'Queued', value: 'queued' },
							{ name: 'Running', value: 'running' },
						],
						default: '',
						description: 'Filter reviews by run status',
					},
				],
			},
			{
				displayName: 'Filters',
				name: 'checkFilters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				displayOptions: {
					show: { operation: ['listChecks'] },
				},
				options: [
					{
						displayName: 'Created After',
						name: 'createdAfter',
						type: 'string',
						default: '',
						placeholder: '2026-10-01T00:00:00Z',
						description: 'Only return checks created at or after this ISO-8601 timestamp',
					},
					{
						displayName: 'Review ID',
						name: 'reviewId',
						type: 'string',
						default: '',
						description: 'Filter to checks linked to this parent review ID',
					},
					{
						displayName: 'Status',
						name: 'status',
						type: 'options',
						options: [
							{ name: 'All', value: '' },
							{ name: 'Cancelled', value: 'cancelled' },
							{ name: 'Completed', value: 'completed' },
							{ name: 'Failed', value: 'failed' },
							{ name: 'Queued', value: 'queued' },
							{ name: 'Running', value: 'running' },
						],
						default: '',
						description: 'Filter checks by run status',
					},
					{
						displayName: 'Verifier',
						name: 'verifier',
						type: 'options',
						options: [
							{ name: 'All', value: '' },
							{ name: 'Citation', value: 'citation' },
							{ name: 'Fact', value: 'fact' },
							{ name: 'Logic', value: 'logic' },
							{ name: 'Math', value: 'math' },
						],
						default: '',
						description: 'Filter checks by verifier kind',
					},
				],
			},
			{
				displayName: 'Filters',
				name: 'certificateFilters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				displayOptions: {
					show: { operation: ['listCertificates'] },
				},
				options: [
					{
						displayName: 'Check ID',
						name: 'checkId',
						type: 'string',
						default: '',
						description: 'Filter to certificates originating from this check ID',
					},
					{
						displayName: 'Created After',
						name: 'createdAfter',
						type: 'string',
						default: '',
						placeholder: '2026-10-01T00:00:00Z',
						description: 'Only return certificates issued at or after this ISO-8601 timestamp',
					},
					{
						displayName: 'Review ID',
						name: 'reviewId',
						type: 'string',
						default: '',
						description: 'Filter to certificates originating from this review ID',
					},
					{
						displayName: 'Status',
						name: 'status',
						type: 'options',
						options: [
							{ name: 'All', value: '' },
							{ name: 'Covered', value: 'covered' },
							{ name: 'Pending Timestamp', value: 'pending_timestamp' },
							{ name: 'Withdrawn', value: 'withdrawn' },
						],
						default: '',
						description: 'Filter certificates by warranty status',
					},
				],
			},
			{
				displayName: 'Additional Fields',
				name: 'additionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: {
					show: {
						operation: ['reviewDraft', 'check'],
					},
				},
				options: [
					{
						displayName: 'Supplied Sources',
						name: 'supplied_sources',
						placeholder: 'Add Source',
						type: 'fixedCollection',
						typeOptions: {
							multipleValues: true,
						},
						default: {},
						description: 'Source documents or excerpts supplied directly for verification',
						options: [
							{
								displayName: 'Source',
								name: 'sources',
								values: [
									{
										displayName: 'Cite',
										name: 'cite',
										type: 'string',
										default: '',
										description: 'Structured legal or academic citation string',
									},
									{
										displayName: 'DOI',
										name: 'doi',
										type: 'string',
										default: '',
										description: 'DOI of the source (e.g. 10.1038/nature12373)',
									},
									{
										displayName: 'Published Date',
										name: 'published_date',
										type: 'string',
										default: '',
										placeholder: 'YYYY-MM-DD',
										description: 'Publication date (YYYY-MM-DD)',
									},
									{
										displayName: 'Text',
										name: 'text',
										type: 'string',
										typeOptions: { rows: 4 },
										default: '',
										description: 'Full text or excerpt of the source document',
									},
									{
										displayName: 'Title',
										name: 'title',
										type: 'string',
										default: '',
										description: 'Source title',
									},
									{
										displayName: 'URL',
										name: 'url',
										type: 'string',
										default: '',
										description: 'HTTP(S) URL of the source',
									},
								],
							},
						],
					},
				],
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const node = this.getNode();
		const nodeTypeVersion = node.typeVersion ?? 3;
		if (nodeTypeVersion < 3) {
			throw new NodeOperationError(
				node,
				`This Lenz node was saved on version ${nodeTypeVersion}, which is no longer supported in node version 3. Delete and re-add the Lenz node so your options are stored under the Options collections.`,
			);
		}
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		// Idempotency-Key scope. Lenz replays a cached response for a re-used key
		// for 24h, and rejects a re-used key carrying a *different* body with 422,
		// so the key has to be stable across retries of one logical call and
		// distinct between genuinely separate calls.
		//
		// Execution ID + node name + item index + a fingerprint of the request
		// (its path and its body) gives that. n8n's "Retry On Fail" re-runs the
		// node inside the same execution with identical input, so the key repeats
		// and the server replays instead of charging twice. A fresh workflow run
		// gets a new execution ID, so it charges normally.
		//
		// The request fingerprint is what makes repeated runs safe: "Loop Over
		// Items" and AI Agent tool calls both execute this node several times
		// within one execution, each time restarting itemIndex at 0. Keyed on
		// position alone, the second run would reuse the first run's key with
		// different text and the API would reject it (422, or 409 while the first
		// is still in flight). The path belongs in the fingerprint for the same
		// reason the body does.
		// The node's identity is HASHED into the key, never written into it raw.
		// Node refuses to send a header value containing anything above U+00FF —
		// verified: `Prüfung` and `Vérification` are accepted (Latin-1 passes),
		// while `Lenz ✅`, `検証` and `Проверка` throw ERR_INVALID_CHAR. So a node
		// named in Cyrillic, Greek, Hebrew, Arabic, any CJK script, or with an
		// emoji failed every billable POST before the request left the machine,
		// with an error naming the header rather than the node.
		//
		// Hashing rather than trusting the id makes that structural: the id is
		// normally a UUID, but it comes from the workflow JSON and a hand-edited
		// or third-party-generated file can carry anything, which would bring the
		// same crash back from a new direction. It also keeps a node named after
		// a customer or project off the wire, and preferring the id means a
		// rename mid-execution no longer changes the key. `||`, not `??`: an
		// empty-string id must fall through to the name, or two nodes would
		// collapse onto one key — the collision 0.2.0 was released to fix.
		const executionId = this.getExecutionId();
		const nodeKey = bodyFingerprint({ node: node.id || node.name });
		// Loop iterations over the same Continue Review node inside one execution
		// share executionId, nodeKey, itemIndex, path, and body (e.g. maxChecks: 20),
		// so include n8n's per-run index on continuations (stable across Retry On Fail
		// of the same run, distinct across successive loop iterations).
		const readRunIndex = (): number | undefined => {
			const fromExecuteData =
				typeof this.getExecuteData === 'function' ? this.getExecuteData()?.runIndex : undefined;
			if (typeof fromExecuteData === 'number' && Number.isInteger(fromExecuteData) && fromExecuteData >= 0) {
				return fromExecuteData;
			}
			if (typeof this.getWorkflowDataProxy === 'function') {
				const proxy = this.getWorkflowDataProxy(0);
				const fromProxy = proxy?.$runIndex ?? proxy?.$thisRunIndex;
				if (typeof fromProxy === 'number' && Number.isInteger(fromProxy) && fromProxy >= 0) {
					return fromProxy;
				}
			}
			return undefined;
		};
		const runIndex = readRunIndex();
		// The fingerprint covers the PATH as well as the body so two different
		// endpoints with similar bodies never share an idempotency key.
		const buildIdempotencyKey = (
			operation: string,
			itemIndex: number,
			path: string,
			body?: IDataObject,
			multipart?: { file: { content: Buffer }; fields: Record<string, string> },
		): string => {
			if (!executionId) return '';
			let bodyPrint: string;
			if (multipart) {
				bodyPrint = bodyFingerprint({
					path,
					file_fnv: fnv1aBytes(multipart.file.content),
					file_size: multipart.file.content.length,
					...multipart.fields,
				});
			} else {
				bodyPrint = bodyFingerprint({ path, body });
			}
			const runSegment = operation === 'continueReview' && runIndex !== undefined ? `:r${runIndex}` : '';
			return `n8n:${executionId}:${nodeKey}:${operation}${runSegment}:${itemIndex}:${bodyPrint}`;
		};

		// A text parameter, trimmed. n8n hands a string field an expression's raw
		// result: {{ $json.claim }} on an item without `claim` gives undefined, and
		// {{ $json.count }} a number. Missing reads as '' so the operation skips
		// with empty_input; a number or boolean is sent as its text; an object or
		// list is refused here rather than failing later as "trim is not a function".
		const readText = (name: string, itemIndex: number, fallback?: string): string => {
			const raw =
				fallback === undefined
					? this.getNodeParameter(name, itemIndex)
					: this.getNodeParameter(name, itemIndex, fallback);
			const text = textOf(raw);
			if (text === undefined) {
				throw new NodeOperationError(
					this.getNode(),
					`"${name}" must be text or a number, but the expression returned ${Array.isArray(raw) ? 'a list' : 'an object'}`,
					{ itemIndex },
				);
			}
			return text;
		};

		// Reads and validates an input file from the item's binary properties.
		// Refuses 0 bytes and files exceeding MAX_UPLOAD_BYTES (10 MiB) before
		// any network request is attempted.
		const readBinaryUpload = async (
			itemIndex: number,
		): Promise<{ filename: string; contentType: string; content: Buffer }> => {
			const binaryPropertyName = readText('binaryPropertyName', itemIndex, 'data') || 'data';
			const binaryMeta = this.helpers.assertBinaryData(itemIndex, binaryPropertyName);
			const buffer = await this.helpers.getBinaryDataBuffer(itemIndex, binaryPropertyName);
			if (buffer.length === 0) {
				throw new NodeOperationError(
					this.getNode(),
					`Binary field "${binaryPropertyName}" is empty (0 bytes)`,
					{ itemIndex },
				);
			}
			if (buffer.length > MAX_UPLOAD_BYTES) {
				throw new NodeOperationError(
					this.getNode(),
					`File in binary field "${binaryPropertyName}" is ${buffer.length} bytes, which exceeds the 10 MB (10,485,760 bytes) limit`,
					{ itemIndex },
				);
			}
			const { filename, contentType } = normalizeUploadFile(binaryMeta.fileName, binaryMeta.mimeType);
			// A .txt or .md link answered with a web page is not the file that was
			// asked for. (For .html the two look the same.) `application/json` is not
			// refused: n8n's own nodes can label plain text that way.
			if (/\.(txt|md|markdown)$/i.test(filename) && /^(text\/html|application\/xhtml\+xml)$/.test(contentType)) {
				throw new NodeOperationError(
					this.getNode(),
					`"${filename}" in binary field "${binaryPropertyName}" is a web page (${contentType}), not a text file. If it was downloaded from a link, the link may have expired or need a sign-in. To review the page itself, name the file .html.`,
					{ itemIndex },
				);
			}
			return { filename, contentType, content: buffer };
		};

		const readOptionText = (options: IDataObject, key: string, itemIndex: number): string => {
			const raw = options[key];
			const text = textOf(raw);
			if (text === undefined) {
				throw new NodeOperationError(
					this.getNode(),
					`"${key}" must be text or a number, but the expression returned ${Array.isArray(raw) ? 'a list' : 'an object'}`,
					{ itemIndex },
				);
			}
			return text;
		};

		const readPdfPageRange = (
			itemIndex: number,
			file: { filename: string; contentType: string },
			options: IDataObject,
		): { start_page?: string; end_page?: string } => {
			const parsePage = (paramName: 'startPage' | 'endPage', label: string): number | undefined => {
				const raw = options[paramName];
				if (raw === undefined || raw === null || String(raw).trim() === '') {
					return undefined;
				}
				const n = Number(raw);
				if (typeof raw === 'boolean' || !Number.isInteger(n) || n < 1 || n > 300) {
					throw new NodeOperationError(
						this.getNode(),
						`${label} must be a whole number from 1 to 300`,
						{ itemIndex },
					);
				}
				return n;
			};
			const startPage = parsePage('startPage', 'Start Page (PDF)');
			const endPage = parsePage('endPage', 'End Page (PDF)');
			if (startPage !== undefined && endPage !== undefined && startPage > endPage) {
				throw new NodeOperationError(
					this.getNode(),
					'Start Page (PDF) must be less than or equal to End Page (PDF)',
					{ itemIndex },
				);
			}
			const isPdf =
				file.contentType === 'application/pdf' || file.filename.toLowerCase().endsWith('.pdf');
			if ((startPage !== undefined || endPage !== undefined) && !isPdf) {
				throw new NodeOperationError(
					this.getNode(),
					'Start Page (PDF) and End Page (PDF) are only supported for PDF (.pdf) files',
					{ itemIndex },
				);
			}
			const out: { start_page?: string; end_page?: string } = {};
			if (startPage !== undefined) out.start_page = String(startPage);
			if (endPage !== undefined) out.end_page = String(endPage);
			return out;
		};

		// Calls the Lenz REST API with the credential's Bearer auth attached by
		// n8n. No third-party SDK — this is the required shape for a verified
		// community node (zero runtime dependencies).
		// Read once: the credential is per node, not per item.
		const credentialType =
			(this.getNodeParameter('authentication', 0, 'apiKey') as string) === 'oAuth2'
				? 'lenzOAuth2Api'
				: 'lenzApi';
		const lenzRequest = async (
			method: IHttpRequestMethods,
			path: string,
			body?: IDataObject,
			extra?: {
				idempotent?: { operation: string; itemIndex: number };
				qs?: IDataObject;
				arrayFormat?: 'indices' | 'brackets' | 'repeat' | 'comma';
				multipart?: {
					file: { filename: string; contentType: string; content: Buffer };
					fields: Record<string, string>;
				};
				encoding?: 'arraybuffer';
				json?: boolean;
				returnFullResponse?: boolean;
			},
		): Promise<IDataObject> => {
			const headers: IDataObject = {
				'User-Agent': USER_AGENT,
				'X-Lenz-API-Version': API_VERSION,
			};
			if (extra?.idempotent) {
				const key = buildIdempotencyKey(
					extra.idempotent.operation,
					extra.idempotent.itemIndex,
					path,
					body,
					extra.multipart,
				);
				if (key) {
					headers['Idempotency-Key'] = key;
				}
			}
			const options: IHttpRequestOptions = {
				method,
				baseURL: BASE_URL,
				url: path,
				json: extra?.json !== undefined ? extra.json : extra?.multipart ? false : true,
				headers,
			};
			if (extra?.multipart) {
				const { body: rawBody, contentType } = buildMultipartBody(
					extra.multipart.file,
					extra.multipart.fields,
				);
				options.body = rawBody;
				headers['Content-Type'] = contentType;
			} else if (body !== undefined) {
				options.body = body;
			}
			if (extra?.qs !== undefined) {
				options.qs = extra.qs;
			}
			if (extra?.arrayFormat !== undefined) {
				options.arrayFormat = extra.arrayFormat;
			}
			if (extra?.encoding !== undefined) {
				options.encoding = extra.encoding;
			}
			if (extra?.returnFullResponse) {
				options.returnFullResponse = true;
			}
			const send = async () => {
				const res = await this.helpers.httpRequestWithAuthentication.call(
					this,
					credentialType,
					options,
				);
				if (extra?.returnFullResponse) {
					return res;
				}
				if (typeof res === 'string' && res.trim().startsWith('{')) {
					try {
						return JSON.parse(res);
					} catch {
						// Fall through to returning raw res
					}
				} else if (Buffer.isBuffer(res)) {
					try {
						return JSON.parse(res.toString('utf8'));
					} catch {
						// Fall through to returning raw res
					}
				}
				return res as IDataObject;
			};
			try {
				return await send();
			} catch (error) {
				hydrateBinaryError(error);
				readErrorAsNodeReads(node, error, method, path);
				// A NodeApiError (what n8n throws here) comes back as itself. A raw
				// transport error (an older n8n build) is wrapped, and its body
				// travels on the wrapper's `context.data`, where responseBodyOf
				// reads it first: the wrapper would otherwise drop it, and with it
				// the wording the error handling below builds from it.
				const wrapped = new NodeApiError(node, error as JsonObject);
				if (wrapped !== error) {
					const body = responseBodyOf(error);
					if (Object.keys(body).length) wrapped.context = { ...(wrapped.context ?? {}), data: body };
				}
				throw wrapped;
			}
		};

		// Max Wait, validated BEFORE anything is submitted: a non-numeric value
		// found after a paid submit leaves a charged job with nowhere to go,
		// and a NaN deadline would poll in a hot loop (see Verify).
		const readWaitSeconds = (itemIndex: number, raw: unknown): number => {
			const requested = Number(raw);
			// For Verify, '' and null read as 0 and land on the 10s floor, as they
			// always did; only a non-numeric value is refused. Review and Check
			// Citations pass their default instead of an empty value (jobWait).
			if (!Number.isFinite(requested)) {
				throw new NodeOperationError(this.getNode(), 'Max Wait (Seconds) must be a number of seconds', {
					itemIndex,
				});
			}
			return Math.min(MAX_WAIT_CEILING_SECONDS, Math.max(MAX_WAIT_FLOOR_SECONDS, requested));
		};

		// A review's Max Wait from Options: empty in any form ('' from an
		// expression, null, never added) means the default, never the 10s floor,
		// which would time out every review.
		const jobWait = (raw: unknown): unknown =>
			raw === undefined || raw === null || String(raw).trim() === '' ? JOB_MAX_WAIT_DEFAULT_SECONDS : raw;

		// Polls a job until its status is one of `opts.terminal` (by default
		// completed, failed or cancelled; Verify passes its own list with
		// needs_input), with the same rules for every caller and for these reasons: the
		// job is already paid for, so a 5xx / 429 / 408 / 425 poll is retried
		// for the window, a status-less failure gets a small bounded number of
		// tries, a stated wait (429 Retry-After, the body's poll_after_seconds)
		// is honoured within limits, and waitForNextPoll ends the loop on a
		// read rather than on a sleep.
		const pollJob = async (
			path: string,
			itemIndex: number,
			waitSeconds: number,
			opts: {
				terminal?: readonly string[];
				pollAfterMs?: (body: IDataObject) => number | undefined;
				statusOf?: (body: IDataObject) => string;
				qs?: IDataObject;
			} = {},
		): Promise<{
			terminal?: IDataObject;
			lastStatus: string;
			lastError?: { message: string; status: number | null };
		}> => {
			// `cancelled` (by Cancel Review / Cancel Check, here or in another
			// workflow) is final too: waiting on it would only end in a false timeout.
			const terminal = opts.terminal ?? ['completed', 'failed', 'cancelled'];
			const pollAfterMs =
				opts.pollAfterMs ??
				((body: IDataObject) => statedPollAfterMs(body) ?? statedPollAfterMs(body.progress));
			const statusOf = opts.statusOf ?? ((body: IDataObject) => (body.status as string) ?? '');
			const reqExtra = opts.qs ? { qs: opts.qs } : undefined;
			const deadline = Date.now() + waitSeconds * 1000;
			let lastStatus = '';
			let pollIdx = 0;
			let unclassifiedRetries = 0;
			let lastError: { message: string; status: number | null } | undefined;
			while (true) {
				let job: IDataObject;
				try {
					job = await lenzRequest('GET', path, undefined, reqExtra);
				} catch (pollError) {
					const code = statusCodeOf(pollError);
					const retryable =
						code === undefined
							? unclassifiedRetries < MAX_UNCLASSIFIED_POLL_RETRIES
							: code >= 500 || code === 429 || code === 408 || code === 425;
					if (!retryable) {
						throw describeApiError(this.getNode(), pollError, itemIndex, {
							message: (pollError as Error).message,
						});
					}
					lastError = { message: (pollError as Error).message, status: code ?? null };
					if (code === undefined) {
						unclassifiedRetries += 1;
					}
					const statedWait =
						code === 429 ? cappedPollWaitMs(statedRetryAfterMs(pollError)) : undefined;
					if (!(await waitForNextPoll(pollIdx, deadline, statedWait))) {
						return { lastStatus, lastError };
					}
					pollIdx += 1;
					continue;
				}
				unclassifiedRetries = 0;
				lastError = undefined;
				const state = statusOf(job);
				lastStatus = state || lastStatus;
				if (terminal.includes(state)) {
					return { terminal: job, lastStatus };
				}
				if (!(await waitForNextPoll(pollIdx, deadline, pollAfterMs(job)))) {
					return { lastStatus, lastError };
				}
				pollIdx += 1;
			}
		};

		// IDs of reviews and citation checks this run has had ACCEPTED (and
		// charged), in order. A later item that fails names them, so a hard
		// failure never takes the earlier, paid-for IDs with it: n8n drops the
		// whole output when execute() throws.
		const acceptedJobs: string[] = [];
		// When execute() throws, n8n drops the output, and this note is the only
		// place the charged IDs survive, so it lists them, up to a bound that
		// keeps a huge run from flooding the error panel and the logs.
		const earlierJobsNote = (current?: string): string => {
			const earlier = acceptedJobs.filter((job) => job !== current);
			if (!earlier.length) return '';
			const shown = earlier.slice(0, EARLIER_JOBS_SHOWN).join(', ');
			const more =
				earlier.length > EARLIER_JOBS_SHOWN
					? ` and ${earlier.length - EARLIER_JOBS_SHOWN} more (turn on Continue On Fail to keep every item's ID on its own output)`
					: '';
			return (
				`Earlier items in this run were already accepted and charged: ${shown}${more}. ` +
				'Some may have finished; fetch them by ID (Get on the Review or Check resource) rather than resubmitting.'
			);
		};

		const parseReviewVerifiers = (
			rawVerifiers: unknown,
			failOption: (message: string) => never,
		): FindingVerifier[] => {
			if (rawVerifiers === undefined || rawVerifiers === null) {
				return [];
			}
			let rawEntries: unknown[];
			if (Array.isArray(rawVerifiers)) {
				rawEntries = rawVerifiers;
			} else if (typeof rawVerifiers === 'string') {
				rawEntries = rawVerifiers.split(',');
			} else {
				failOption('Verifiers must be a list of verifier names');
				rawEntries = [];
			}
			const cleaned: string[] = [];
			for (const entry of rawEntries) {
				if (typeof entry !== 'string') {
					failOption('Verifiers must contain only verifier names');
				}
				const trimmed = (entry as string).trim();
				if (trimmed) cleaned.push(trimmed);
			}
			const invalid = cleaned.filter(
				(v) => !VALID_REVIEW_VERIFIER_SET.has(v as FindingVerifier),
			);
			if (invalid.length > 0) {
				failOption(
					`Invalid Verifiers value(s): ${invalid.join(', ')}. Allowed values: ${VALID_REVIEW_VERIFIERS.join(', ')}`,
				);
			}
			const chosen = new Set(cleaned);
			return VALID_REVIEW_VERIFIERS.filter((v) => chosen.has(v));
		};

		// POST /review, /review/file, /reviews/{review_id}/continue, or /check. Two refusals are retried here because they
		// clear on their own and the request is safe to resend (same
		// Idempotency-Key, nothing charged by a refusal):
		//  - 429 review_in_flight / check_in_flight: three already run on the
		//    account. Wait the stated retry_after_seconds (capped) for a slot,
		//    within IN_FLIGHT_WAIT_BUDGET_MS; a run of four or more items reaches
		//    this as a matter of course.
		//  - 409 idempotency_conflict: the same request is still being created.
		//    When the body names the job, that IS the accepted job; otherwise
		//    retry shortly, a few times.
		const submitJob = async (
			path: string,
			body: IDataObject,
			operation: string,
			itemIndex: number,
			idKey: 'review_id' | 'check_id' | 'run_id',
			multipart?: {
				file: { filename: string; contentType: string; content: Buffer };
				fields: Record<string, string>;
			},
			parentReviewId?: string,
		): Promise<IDataObject> => {
			const slotDeadline = Date.now() + IN_FLIGHT_WAIT_BUDGET_MS;
			let conflicts = 0;
			while (true) {
				try {
					return await lenzRequest('POST', path, body, {
						idempotent: { operation, itemIndex },
						multipart,
					});
				} catch (submitError) {
					const code = statusCodeOf(submitError);
					const errBody = responseBodyOf(submitError);
					if (code === 409 && errBody.code === 'idempotency_conflict') {
						const named = typeof errBody[idKey] === 'string' ? (errBody[idKey] as string) : '';
						if (named) {
							if (idKey === 'run_id') {
								return {
									review_id:
										typeof errBody.review_id === 'string' && errBody.review_id
											? errBody.review_id
											: (parentReviewId ?? ''),
									continuation: { run_id: named, status: 'queued' },
								};
							}
							return { [idKey]: named, status: 'queued' };
						}
						if (conflicts < CONFLICT_MAX_RETRIES) {
							conflicts += 1;
							await sleep(CONFLICT_RETRY_DELAY_MS);
							continue;
						}
						// Marked, then thrown with its HTTP data intact (status 409, code),
						// so the error output still carries code: idempotency_conflict and the
						// item's catch words it through conflictMessageFor, which reads the mark.
						(submitError as { lenzConflictRetried?: boolean }).lenzConflictRetried = true;
						throw describeApiError(this.getNode(), submitError, itemIndex, {
							message: (submitError as Error).message,
						});
					}
					const inFlight =
						errBody.code === 'review_in_flight' ||
						errBody.code === 'citecheck_in_flight' ||
						errBody.code === 'check_in_flight';
					if (code === 429 && inFlight) {
						const left = slotDeadline - Date.now();
						if (left > 0) {
							const stated = (statedWaitSeconds(errBody) ?? 60) * 1000;
							await sleep(Math.min(stated, MAX_STATED_POLL_WAIT_SECONDS * 1000, left));
							continue;
						}
					}
					// Typed, not re-thrown raw (the community-node lint requires it);
					// describeApiError keeps the original NodeApiError and its body,
					// so the item's catch still reads the status and the code.
					throw describeApiError(this.getNode(), submitError, itemIndex, {
						message: (submitError as Error).message,
					});
				}
			}
		};

		// The result of a submitted job the wait gave up on: never an error,
		// since giving up cancels nothing.
		const jobTimeout = (
			idKey: 'review_id' | 'check_id',
			id: string,
			getOperation: string,
			polled: { lastStatus: string; lastError?: { message: string; status: number | null } },
			runId?: string,
		): IDataObject => {
			if (runId) {
				return {
					status: 'timeout',
					passed: null,
					review_id: id,
					run_id: runId,
					last_status: polled.lastStatus || null,
					last_error: polled.lastError?.message ?? null,
					last_error_status: polled.lastError?.status ?? null,
					message:
						'The continuation was still running when Max Wait ran out. The node did not cancel it: fetch it with Get Review using this review_id and run_id, or raise Max Wait (Seconds).',
				};
			}
			const cancelOp = idKey === 'review_id' ? 'Cancel Review' : 'Cancel Check';
			return {
				status: 'timeout',
				passed: null,
				[idKey]: id,
				last_status: polled.lastStatus || null,
				last_error: polled.lastError?.message ?? null,
				last_error_status: polled.lastError?.status ?? null,
				message: `Still running when Max Wait ran out. The node did not cancel it: fetch it with ${getOperation} using this ${idKey}, stop it with ${cancelOp}, or raise Max Wait (Seconds).`,
			};
		};

		for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
			// The ID of a review or check this item has already PAID for, held
			// outside the try so the catch below can still hand it back.
			let pendingJob:
				| { key: 'review_id' | 'check_id'; id: string; runId?: string; receipt: string }
				| undefined;
			try {
				const operation = this.getNodeParameter('operation', itemIndex) as string;

				// List-shaped operations push their own items and `continue`, so this
				// stays undefined for them.
				let responseData: IDataObject;

				if (operation === 'extract') {
					const inputSource = this.getNodeParameter('inputSource', itemIndex, 'text') as string;

					if (inputSource !== 'binary') {
						const text = readText('text', itemIndex);
						if (!text) {
							returnData.push({
								json: { skipped: true, reason: 'empty_input' },
								pairedItem: { item: itemIndex },
							});
							continue;
						}
					}

					const extractOptions = this.getNodeParameter('extractOptions', itemIndex, {}) as IDataObject;
					const language = readOptionText(extractOptions, 'language', itemIndex) || undefined;

					// Collapse the whitespace first and measure that, which is the order
					// the API uses: measuring the raw string would refuse a focus the
					// user correctly counted as short. Over-long is refused rather than
					// trimmed, because a silently shortened focus returns a subset of
					// the statements with nothing to show that it happened. Length is the
					// only rule mirrored here; the API's other rejections still arrive
					// as its own 422.
					const focus = readOptionText(extractOptions, 'focus', itemIndex).replace(/\s+/g, ' ');
					if (focus.length > MAX_FOCUS_CHARS) {
						throw new NodeOperationError(
							this.getNode(),
							`A focus can be at most ${MAX_FOCUS_CHARS} characters, got ${focus.length}`,
							{ itemIndex },
						);
					}

					// Sent only when asked for: off, the request is the one this node has
					// always sent. The API reads the multipart field as the string "true".
					const locate = Boolean(extractOptions.locate ?? false);
					const rawExtractContext = extractOptions.context;
					let extractContext = '';
					if (rawExtractContext !== undefined && rawExtractContext !== null) {
						if (typeof rawExtractContext !== 'string') {
							const kind = Array.isArray(rawExtractContext) ? 'a list' : typeof rawExtractContext;
							throw new NodeOperationError(
								this.getNode(),
								`Context must be text, but the expression returned ${kind}`,
								{ itemIndex },
							);
						}
						extractContext = rawExtractContext.trim();
						const contextLen = Array.from(extractContext).length;
						if (contextLen > REVIEW_CONTEXT_MAX_CHARS) {
							throw new NodeOperationError(
								this.getNode(),
								`Context can be at most ${REVIEW_CONTEXT_MAX_CHARS} characters, got ${contextLen}`,
								{ itemIndex },
							);
						}
					}
					if (extractContext && inputSource === 'binary') {
						throw new NodeOperationError(
							this.getNode(),
							'Context is only supported for text extractions, not uploaded files',
							{ itemIndex },
						);
					}
					// Code points the node trims off the front of the text before sending it,
					// to put Lenz's positions back on the text as the user wrote it.
					let leadingTrimmed = 0;

					if (inputSource === 'binary') {
						const file = await readBinaryUpload(itemIndex);
						const pageRange = readPdfPageRange(itemIndex, file, extractOptions);
						const fields: Record<string, string> = {};
						if (language) fields.language = language;
						if (focus) fields.focus = focus;
						if (locate) fields.locate = 'true';
						if (pageRange.start_page) fields.start_page = pageRange.start_page;
						if (pageRange.end_page) fields.end_page = pageRange.end_page;

						responseData = await lenzRequest('POST', '/extract/file', undefined, {
							idempotent: { operation, itemIndex },
							multipart: { file, fields },
						});
					} else {
						const text = readText('text', itemIndex);
						if (extractContext && isBareHttpUrl(text)) {
							throw new NodeOperationError(
								this.getNode(),
								'Context is only supported for text extractions, not bare URLs',
								{ itemIndex },
							);
						}

						const body: IDataObject = { text };
						if (extractContext) {
							body.context = extractContext;
						}
						if (language) {
							body.language = language;
						}
						// The collapsed form travels, not the raw one, so the body this node
						// fingerprints into its Idempotency-Key is the same string the API
						// hashes into its own — two spellings of one focus stay one request.
						if (focus) {
							body.focus = focus;
						}
						if (locate) {
							body.locate = true;
							const raw = this.getNodeParameter('text', itemIndex, '');
							if (typeof raw === 'string') {
								leadingTrimmed = Array.from(raw).length - Array.from(raw.trimStart()).length;
							}
						}
						responseData = await lenzRequest('POST', '/extract', body, {
							idempotent: { operation, itemIndex },
						});
					}
					// `no_match` means claims were found and the focus excluded all of
					// them. The empty list is the answer rather than a failure, but on
					// its own it is indistinguishable from "nothing here", so name the
					// cause and the way out.
					const nothing = isNoCheckable(responseData.status);
					shiftPositions(responseData.statements, leadingTrimmed);
					fillExtractOutputKeys(responseData, locate);
					responseData.not_a_claim = nothing;
					if (responseData.status === 'no_match') {
						responseData.message =
							'Claims were found, but none fall within the focus. Widen or reword it and run again — the unfocused claims are deliberately not substituted.';
					}
				} else if (operation === 'reviewDraft') {
					const inputSource = this.getNodeParameter('inputSource', itemIndex, 'text') as string;

					if (inputSource !== 'binary') {
						const draft = readText('draft', itemIndex);
						if (!draft) {
							returnData.push({
								json: { skipped: true, reason: 'empty_input' },
								pairedItem: { item: itemIndex },
							});
							continue;
						}
					}

					const options = this.getNodeParameter('reviewOptions', itemIndex, {}) as IDataObject;
					const wait =
						options.waitForCompletion !== undefined ? Boolean(options.waitForCompletion) : true;
					// Everything is validated before the submit: a review is charged
					// when it is accepted.
					const waitSeconds = wait ? readWaitSeconds(itemIndex, jobWait(options.maxWaitSeconds)) : 0;
					const language = readOptionText(options, 'language', itemIndex) || undefined;
					const visibility = readOptionText(options, 'visibility', itemIndex) || 'private';
					const webhookUrl = readOptionText(options, 'webhookUrl', itemIndex);
					const failOption = (message: string): never => {
						throw new NodeOperationError(this.getNode(), message, { itemIndex });
					};
					// Send canonical top-level `max_checks` (when set) and `suggest_edits`,
					// never deprecated `escalate` or `max_citations`.
					const budget = reviewBudget(options, failOption);
					const rawContext = options.context;
					let reviewContext = '';
					if (rawContext !== undefined && rawContext !== null) {
						if (typeof rawContext !== 'string') {
							const kind = Array.isArray(rawContext) ? 'a list' : typeof rawContext;
							throw new NodeOperationError(
								this.getNode(),
								`Context must be text, but the expression returned ${kind}`,
								{ itemIndex },
							);
						}
						reviewContext = rawContext.trim();
						const contextLen = Array.from(reviewContext).length;
						if (contextLen > REVIEW_CONTEXT_MAX_CHARS) {
							failOption(
								`Context can be at most ${REVIEW_CONTEXT_MAX_CHARS} characters, got ${contextLen}`,
							);
						}
					}
					if (reviewContext && inputSource === 'binary') {
						failOption('Context is only supported for text reviews, not uploaded files');
					}
					const rawReviewExclude = options.excludeSources;
					let reviewExcludeSources: string[] = [];
					if (rawReviewExclude !== undefined && rawReviewExclude !== null) {
						if (typeof rawReviewExclude !== 'string') {
							const kind = Array.isArray(rawReviewExclude) ? 'a list' : typeof rawReviewExclude;
							throw new NodeOperationError(
								this.getNode(),
								`Exclude Sources must be text, but the expression returned ${kind}`,
								{ itemIndex },
							);
						}
						reviewExcludeSources = parseExcludeSourcesList(rawReviewExclude);
						if (reviewExcludeSources.length > MAX_EXCLUDE_SOURCES) {
							failOption(
								`Exclude Sources can hold at most ${MAX_EXCLUDE_SOURCES} entries, got ${reviewExcludeSources.length}`,
							);
						}
					}
					const reviewVerifiers = parseReviewVerifiers(options.verifiers, failOption);
					const additionalFields = this.getNodeParameter('additionalFields', itemIndex, {}) as IDataObject;
					const suppliedSources = parseSuppliedSources(
						(additionalFields.supplied_sources as IDataObject | undefined)?.sources,
					);

					let accepted: IDataObject;
					if (inputSource === 'binary') {
						const file = await readBinaryUpload(itemIndex);
						const pageRange = readPdfPageRange(itemIndex, file, options);
						const fields: Record<string, string> = {};
						if (language) fields.language = language;
						if (visibility) fields.visibility = visibility;
						if (webhookUrl) fields.webhook_url = webhookUrl;
						if (budget.max_checks !== undefined) fields.max_checks = String(budget.max_checks);
						if (budget.suggest_edits !== undefined) fields.suggest_edits = String(budget.suggest_edits);
						if (reviewVerifiers.length > 0) fields.verifiers = JSON.stringify(reviewVerifiers);
						if (suppliedSources.length > 0) fields.supplied_sources = JSON.stringify(suppliedSources);
						if (reviewExcludeSources.length > 0) {
							fields.exclude_sources = JSON.stringify(reviewExcludeSources);
						}
						if (pageRange.start_page) fields.start_page = pageRange.start_page;
						if (pageRange.end_page) fields.end_page = pageRange.end_page;

						accepted = await submitJob(
							'/review/file',
							{},
							operation,
							itemIndex,
							'review_id',
							{ file, fields },
						);
					} else {
						const draft = readText('draft', itemIndex);

						const body: IDataObject = { text: draft };
						if (reviewContext) body.context = reviewContext;
						if (language) body.language = language;
						if (visibility) body.visibility = visibility;
						if (webhookUrl) body.webhook_url = webhookUrl;
						Object.assign(body, budget);
						if (reviewVerifiers.length > 0) {
							body.verifiers = reviewVerifiers;
						}
						if (suppliedSources.length > 0) {
							body.supplied_sources = suppliedSources;
						}
						if (reviewExcludeSources.length > 0) {
							body.exclude_sources = reviewExcludeSources;
						}

						accepted = await submitJob('/review', body, operation, itemIndex, 'review_id');
					}
					const reviewId = (accepted.review_id as string) ?? '';
					if (!reviewId) {
						throw new NodeOperationError(
							this.getNode(),
							'Lenz accepted the draft but returned no review_id, so the review cannot be fetched',
							{ itemIndex },
						);
					}
					acceptedJobs.push(`review_id ${reviewId}`);
					pendingJob = {
						key: 'review_id',
						id: reviewId,
						receipt: `The review was accepted and is running: fetch it with Get Review using review_id ${reviewId}.`,
					};
					if (!wait) {
						responseData = {
							status: (accepted.status as string) ?? 'queued',
							review_id: reviewId,
							message: 'Submitted. Fetch it with Get Review using this review_id, or wait for the webhook.',
						};
					} else {
						const polled = await pollJob(
							`/reviews/${encodeURIComponent(reviewId)}`,
							itemIndex,
							waitSeconds,
						);
						responseData = polled.terminal
							? withPassed(polled.terminal)
							: jobTimeout('review_id', reviewId, 'Get Review', polled);
					}
				} else if (operation === 'continueReview') {
					const reviewId = readText('reviewId', itemIndex);
					if (!reviewId) {
						returnData.push({
							json: { skipped: true, reason: 'empty_input' },
							pairedItem: { item: itemIndex },
						});
						continue;
					}
					const options = this.getNodeParameter('continueOptions', itemIndex, {}) as IDataObject;
					const failOption = (message: string): never => {
						throw new NodeOperationError(this.getNode(), message, { itemIndex });
					};
					const wait =
						options.waitForCompletion !== undefined ? Boolean(options.waitForCompletion) : true;
					const waitSeconds = wait ? readWaitSeconds(itemIndex, jobWait(options.maxWaitSeconds)) : 0;

					const rawItemIds = options.itemIds;
					const itemIds: string[] = [];
					if (rawItemIds !== undefined && rawItemIds !== null) {
						let rawEntries: unknown[];
						if (typeof rawItemIds === 'string') {
							rawEntries = rawItemIds.split(/[\r\n,]+/);
						} else if (Array.isArray(rawItemIds)) {
							rawEntries = rawItemIds;
						} else {
							failOption(
								'Item IDs must be text or an array of item_id strings, but the expression returned another type',
							);
							rawEntries = [];
						}
						const seenIds = new Set<string>();
						for (const entry of rawEntries) {
							if (typeof entry !== 'string') {
								failOption(
									'Item IDs must be text or an array of item_id strings, but the expression returned another type',
								);
							}
							const itemId = (entry as string).trim();
							if (!itemId) continue;
							if (itemId.length > MAX_CONTINUE_ITEM_ID_CHARS) {
								failOption(
									`Each entry in Item IDs can be at most ${MAX_CONTINUE_ITEM_ID_CHARS} characters, got ${itemId.length}`,
								);
							}
							if (!seenIds.has(itemId)) {
								seenIds.add(itemId);
								itemIds.push(itemId);
							}
						}
						if (itemIds.length > MAX_CONTINUE_ITEM_IDS) {
							failOption(
								`Item IDs can hold at most ${MAX_CONTINUE_ITEM_IDS} entries, got ${itemIds.length}`,
							);
						}
					}

					const continueVerifiers = parseReviewVerifiers(options.verifiers, failOption);
					if (itemIds.length > 0 && continueVerifiers.length > 0) {
						failOption('Cannot combine Item IDs with Verifiers — set one or the other');
					}

					const maxChecks = parseMaxChecks(options.maxChecks, failOption);

					const body: IDataObject = {};
					if (itemIds.length > 0) body.item_ids = itemIds;
					if (continueVerifiers.length > 0) body.verifiers = continueVerifiers;
					if (maxChecks !== undefined) body.max_checks = maxChecks;

					const accepted = await submitJob(
						`/reviews/${encodeURIComponent(reviewId)}/continue`,
						body,
						operation,
						itemIndex,
						'run_id',
						undefined,
						reviewId,
					);

					// A 200 OK no-op (nothing eligible left) returns the full review directly
					// with top-level `status`; a 202 Accepted receipt carries `{ review_id,
					// continuation, poll_after_seconds }` with no top-level `status`.
					if (typeof accepted.status === 'string') {
						responseData = withPassed(accepted);
					} else {
						const returnedReviewId = asText(accepted.review_id) || reviewId;
						const cont = asObject(accepted.continuation);
						const runId = asText(cont.run_id);
						if (!runId) {
							throw new NodeOperationError(
								this.getNode(),
								'Lenz accepted the continuation but returned no run_id, so its progress cannot be tracked. Fetch the review with Get Review.',
								{ itemIndex },
							);
						}
						acceptedJobs.push(`review_id ${returnedReviewId} (run_id ${runId})`);
						pendingJob = {
							key: 'review_id',
							id: returnedReviewId,
							runId,
							receipt: `The continuation was accepted and is running: fetch it with Get Review using review_id ${returnedReviewId} and run_id ${runId}.`,
						};
						const contStatus = asText(cont.status) || 'queued';
						if (!wait) {
							responseData = {
								status: contStatus,
								review_id: returnedReviewId,
								run_id: runId,
								continuation: cont,
								...(accepted.poll_after_seconds !== undefined
									? { poll_after_seconds: accepted.poll_after_seconds }
									: {}),
								message:
									'Submitted. Fetch it with Get Review using this review_id and run_id, or wait for the webhook if the original review set one.',
							};
						} else {
							const polled = await pollJob(
								`/reviews/${encodeURIComponent(returnedReviewId)}`,
								itemIndex,
								waitSeconds,
								{
									qs: { run_id: runId },
									statusOf: (res) => asText(asObject(res.continuation).status),
								},
							);
							responseData = polled.terminal
								? withPassed(polled.terminal)
								: jobTimeout('review_id', returnedReviewId, 'Get Review', polled, runId);
						}
					}
				} else if (operation === 'getReview') {
					const reviewId = readText('reviewId', itemIndex);
					if (!reviewId) {
						returnData.push({
							json: { skipped: true, reason: 'empty_input' },
							pairedItem: { item: itemIndex },
						});
						continue;
					}
					const getReviewOptions = this.getNodeParameter('getReviewOptions', itemIndex, {}) as IDataObject;
					const issuesOnly = Boolean(getReviewOptions.issuesOnly ?? false);
					const runId = readOptionText(getReviewOptions, 'runId', itemIndex);
					const rawTriage = (getReviewOptions.triage ?? []) as unknown;
					const triageList = (
						Array.isArray(rawTriage)
							? rawTriage
							: typeof rawTriage === 'string' && rawTriage.trim()
								? [rawTriage]
								: []
					)
						.map((v) => String(v).trim())
						.filter(Boolean);
					const uniqueTriage = Array.from(new Set(triageList));
					const invalidTriage = uniqueTriage.filter(
						(v) => !VALID_TRIAGE_VALUES.has(v as FindingTriage),
					);
					if (invalidTriage.length > 0) {
						throw new NodeOperationError(
							this.getNode(),
							`Invalid Triage Filter value(s): ${invalidTriage.join(', ')}. Allowed values: fix, review, ok, not_checked`,
							{ itemIndex },
						);
					}
					if (issuesOnly && uniqueTriage.length > 0) {
						throw new NodeOperationError(
							this.getNode(),
							'Cannot combine Issues Only with Triage Filter — select Triage Filter values without Issues Only',
							{ itemIndex },
						);
					}
					const effectiveTriage =
						uniqueTriage.length > 0
							? uniqueTriage
							: issuesOnly
								? ['fix', 'review', 'not_checked']
								: [];
					const qs: IDataObject = {};
					if (effectiveTriage.length > 0) qs.triage = effectiveTriage;
					if (runId) qs.run_id = runId;
					const getReviewExtra =
						Object.keys(qs).length > 0
							? { qs, ...(effectiveTriage.length > 0 ? { arrayFormat: 'repeat' as const } : {}) }
							: undefined;
					responseData = withPassed(
						await lenzRequest(
							'GET',
							`/reviews/${encodeURIComponent(reviewId)}`,
							undefined,
							getReviewExtra,
						),
					);
				} else if (operation === 'listReviews') {
					const returnAll = this.getNodeParameter('returnAll', itemIndex, false) as boolean;
					const limit = returnAll
						? Number.POSITIVE_INFINITY
						: (this.getNodeParameter('limit', itemIndex, 50) as number);
					const filters = this.getNodeParameter('reviewFilters', itemIndex, {}) as IDataObject;
					const extraQs: IDataObject = {};
					const statusFilter = textOf(filters.status) ?? '';
					if (statusFilter) extraQs.status = statusFilter;
					const createdAfterFilter = textOf(filters.createdAfter) ?? '';
					if (createdAfterFilter) extraQs.created_after = createdAfterFilter;

					let page = 1;
					let collected = 0;
					const pageSize = returnAll ? MAX_PAGE_SIZE : Math.min(MAX_PAGE_SIZE, limit);
					while (collected < limit) {
						const response = await lenzRequest('GET', '/reviews', undefined, {
							qs: { page, page_size: pageSize, ...extraQs },
						});
						const pageItems = (response.items ?? []) as IDataObject[];
						for (const review of pageItems) {
							if (collected >= limit) {
								break;
							}
							returnData.push({
								json: withPassed(review),
								pairedItem: { item: itemIndex },
							});
							collected += 1;
						}
						const total = (response.total as number) ?? 0;
						if (pageItems.length < pageSize || collected >= total) {
							break;
						}
						page += 1;
					}
					continue;
				} else if (operation === 'check') {
					const verifier = (this.getNodeParameter('verifier', itemIndex, 'fact') as string) || 'fact';
					const options = this.getNodeParameter('checkOptions', itemIndex, {}) as IDataObject;
					const reviewId = readOptionText(options, 'reviewId', itemIndex);
					const rawItems = this.getNodeParameter('items', itemIndex, {}) as unknown;
					const rawList: unknown[] = Array.isArray(rawItems)
						? rawItems
						: rawItems && typeof rawItems === 'object'
							? (Array.isArray((rawItems as IDataObject).item)
									? ((rawItems as IDataObject).item as unknown[])
									: Array.isArray((rawItems as IDataObject).items)
										? ((rawItems as IDataObject).items as unknown[])
										: [])
							: [];
					const parsedItems: IDataObject[] = [];
					for (const [n, entry] of rawList.entries()) {
						if (typeof entry === 'string') {
							const statement = entry.trim();
							if (!statement) continue;
							if (verifier === 'citation' && !reviewId) {
								throw new NodeOperationError(
									this.getNode(),
									`Item ${n + 1} needs a statement and at most one direct locator (URL, DOI, or citation), plus at least one source or source_text`,
									{ itemIndex },
								);
							}
							parsedItems.push({ statement });
							continue;
						}
						if (!entry || typeof entry !== 'object') continue;
						const row = entry as IDataObject;
						const statement = textOf(row.statement ?? row.text) ?? '';
						let reviewIdx: number | undefined;
						if (row.review_index !== undefined && row.review_index !== null) {
							const rawReviewIdx = String(row.review_index).trim();
							if (rawReviewIdx !== '') {
								if (!reviewId) {
									throw new NodeOperationError(
										this.getNode(),
										`Item ${n + 1} Review Index requires a Review ID`,
										{ itemIndex },
									);
								}
								const parsedIdx = Number(rawReviewIdx);
								if (!/^\d+$/.test(rawReviewIdx) || !Number.isSafeInteger(parsedIdx)) {
									throw new NodeOperationError(
										this.getNode(),
										`Item ${n + 1} Review Index must be a non-negative whole number, got "${rawReviewIdx}"`,
										{ itemIndex },
									);
								}
								reviewIdx = parsedIdx;
							}
						}
						if (!statement && reviewIdx === undefined) continue;
						const context = textOf(row.context) ?? '';
						const itemObj: IDataObject = {};
						if (statement) itemObj.statement = statement;
						if (reviewIdx !== undefined) itemObj.review_index = reviewIdx;
						if (context && verifier !== 'citation') itemObj.context = context;
						if (verifier === 'citation') {
							const url = textOf(row.url) ?? '';
							const doi = textOf(row.doi) ?? '';
							const cite = textOf(row.cite) ?? '';
							const sourceText = textOf(row.source_text) ?? '';
							const publishedDate = textOf(row.published_date) ?? '';
							const directCount = [url, doi, cite].filter(Boolean).length;
							if (directCount > 1 || (!reviewId && directCount === 0 && !sourceText)) {
								throw new NodeOperationError(
									this.getNode(),
									`Item ${n + 1} needs a statement and at most one direct locator (URL, DOI, or citation), plus at least one source or source_text`,
									{ itemIndex },
								);
							}
							if (url) itemObj.url = url;
							if (doi) itemObj.doi = doi;
							if (cite) itemObj.cite = cite;
							if (sourceText) itemObj.source_text = sourceText;
							if (publishedDate) itemObj.published_date = publishedDate;
						}
						parsedItems.push(itemObj);
					}
					if (parsedItems.length === 0) {
						returnData.push({
							json: { skipped: true, reason: 'empty_input' },
							pairedItem: { item: itemIndex },
						});
						continue;
					}
					const maxItems = 20;
					if (parsedItems.length > maxItems) {
						throw new NodeOperationError(
							this.getNode(),
							`A ${verifier} check can hold at most ${maxItems} items, got ${parsedItems.length}`,
							{ itemIndex },
						);
					}
					const wait =
						options.waitForCompletion !== undefined ? Boolean(options.waitForCompletion) : true;
					const waitSeconds = wait ? readWaitSeconds(itemIndex, jobWait(options.maxWaitSeconds)) : 0;

					const body: IDataObject = {
						verifier,
						items: parsedItems,
					};
					if (reviewId) {
						body.review_id = reviewId;
					}
					if (!wait) {
						body.wait = false;
					}
					const suggestRewrite = Boolean(options.suggestRewrite ?? false);
					if (suggestRewrite) {
						body.suggest_edits = true;
					}
					if (verifier !== 'citation') {
						const sharedContext = readOptionText(options, 'context', itemIndex);
						if (sharedContext) {
							body.context = sharedContext;
						}
					}
					if (verifier === 'fact') {
						const rawExclude = readOptionText(options, 'excludeSources', itemIndex);
						if (rawExclude) {
							const excludeList = parseExcludeSourcesList(rawExclude);
							if (excludeList.length > MAX_EXCLUDE_SOURCES) {
								throw new NodeOperationError(
									this.getNode(),
									`Exclude Sources can hold at most ${MAX_EXCLUDE_SOURCES} entries, got ${excludeList.length}`,
									{ itemIndex },
								);
							}
							if (excludeList.length > 0) {
								body.exclude_sources = excludeList;
							}
						}
					}
					const language = readOptionText(options, 'language', itemIndex) || undefined;
					if (language) {
						body.language = language;
					}
					const visibility = readOptionText(options, 'visibility', itemIndex) || 'private';
					body.visibility = visibility;
					const webhookUrl = readOptionText(options, 'webhookUrl', itemIndex);
					if (webhookUrl) {
						body.webhook_url = webhookUrl;
					}
					const additionalFields = this.getNodeParameter('additionalFields', itemIndex, {}) as IDataObject;
					const suppliedSources = parseSuppliedSources(
						(additionalFields.supplied_sources as IDataObject | undefined)?.sources,
					);
					if (suppliedSources.length > 0) {
						body.supplied_sources = suppliedSources;
					}

					const accepted = await submitJob('/check', body, operation, itemIndex, 'check_id');
					const checkId = (accepted.check_id as string) ?? '';
					if (!checkId) {
						throw new NodeOperationError(
							this.getNode(),
							'Lenz accepted the statements but returned no check_id, so the check cannot be fetched',
							{ itemIndex },
						);
					}
					acceptedJobs.push(`check_id ${checkId}`);
					pendingJob = {
						key: 'check_id',
						id: checkId,
						receipt: `The check was accepted and is running: fetch it with Get Check using check_id ${checkId}.`,
					};
					const state = accepted.status as string | undefined;
					if (!wait && state !== 'completed' && state !== 'failed' && state !== 'cancelled') {
						responseData = {
							status: state ?? 'queued',
							check_id: checkId,
							message:
								'Submitted. Fetch it with Get Check using this check_id, or wait for the webhook.',
						};
					} else if (state === 'completed' || state === 'failed' || state === 'cancelled') {
						responseData = withPassed(accepted);
					} else {
						const polled = await pollJob(
							`/checks/${encodeURIComponent(checkId)}`,
							itemIndex,
							waitSeconds,
						);
						responseData = polled.terminal
							? withPassed(polled.terminal)
							: jobTimeout('check_id', checkId, 'Get Check', polled);
					}
				} else if (operation === 'getCheck') {
					const checkId = readText('checkId', itemIndex);
					if (!checkId) {
						returnData.push({
							json: { skipped: true, reason: 'empty_input' },
							pairedItem: { item: itemIndex },
						});
						continue;
					}
					responseData = withPassed(
						await lenzRequest('GET', `/checks/${encodeURIComponent(checkId)}`),
					);
				} else if (operation === 'cancelCheck') {
					const checkId = readText('checkId', itemIndex);
					if (!checkId) {
						returnData.push({
							json: { skipped: true, reason: 'empty_input' },
							pairedItem: { item: itemIndex },
						});
						continue;
					}
					responseData = withPassed(
						await lenzRequest('POST', `/checks/${encodeURIComponent(checkId)}/cancel`),
					);
				} else if (operation === 'deleteCheck') {
					const checkId = readText('checkId', itemIndex);
					if (!checkId) {
						returnData.push({
							json: { skipped: true, reason: 'empty_input' },
							pairedItem: { item: itemIndex },
						});
						continue;
					}
					responseData = await lenzRequest('DELETE', `/checks/${encodeURIComponent(checkId)}`);
				} else if (operation === 'listChecks') {
					const returnAll = this.getNodeParameter('returnAll', itemIndex, false) as boolean;
					const limit = returnAll
						? Number.POSITIVE_INFINITY
						: (this.getNodeParameter('limit', itemIndex, 50) as number);
					const filters = this.getNodeParameter('checkFilters', itemIndex, {}) as IDataObject;
					const extraQs: IDataObject = {};
					const verifierFilter = textOf(filters.verifier) ?? '';
					if (verifierFilter) extraQs.verifier = verifierFilter;
					const reviewIdFilter = textOf(filters.reviewId) ?? '';
					if (reviewIdFilter) extraQs.review_id = reviewIdFilter;
					const statusFilter = textOf(filters.status) ?? '';
					if (statusFilter) extraQs.status = statusFilter;
					const createdAfterFilter = textOf(filters.createdAfter) ?? '';
					if (createdAfterFilter) extraQs.created_after = createdAfterFilter;

					let page = 1;
					let collected = 0;
					const pageSize = returnAll ? MAX_PAGE_SIZE : Math.min(MAX_PAGE_SIZE, limit);
					while (collected < limit) {
						const response = await lenzRequest('GET', '/checks', undefined, {
							qs: { page, page_size: pageSize, ...extraQs },
						});
						const pageItems = (response.items ?? []) as IDataObject[];
						for (const checkItem of pageItems) {
							if (collected >= limit) {
								break;
							}
							returnData.push({
								json: withPassed(checkItem),
								pairedItem: { item: itemIndex },
							});
							collected += 1;
						}
						const total = (response.total as number) ?? 0;
						if (pageItems.length < pageSize || collected >= total) {
							break;
						}
						page += 1;
					}
					continue;
				} else if (operation === 'listCertificates') {
					const returnAll = this.getNodeParameter('returnAll', itemIndex, false) as boolean;
					const limit = returnAll
						? Number.POSITIVE_INFINITY
						: (this.getNodeParameter('limit', itemIndex, 50) as number);
					const filters = this.getNodeParameter('certificateFilters', itemIndex, {}) as IDataObject;
					const extraQs: IDataObject = {};
					const statusFilter = textOf(filters.status) ?? '';
					if (statusFilter) extraQs.status = statusFilter;
					const reviewIdFilter = textOf(filters.reviewId) ?? '';
					if (reviewIdFilter) extraQs.review_id = reviewIdFilter;
					const checkIdFilter = textOf(filters.checkId) ?? '';
					if (checkIdFilter) extraQs.check_id = checkIdFilter;
					const createdAfterFilter = textOf(filters.createdAfter) ?? '';
					if (createdAfterFilter) extraQs.created_after = createdAfterFilter;

					let page = 1;
					let collected = 0;
					const pageSize = returnAll ? MAX_PAGE_SIZE : Math.min(MAX_PAGE_SIZE, limit);
					while (collected < limit) {
						const response = await lenzRequest('GET', '/certificates', undefined, {
							qs: { page, page_size: pageSize, ...extraQs },
						});
						const pageItems = (response.items ?? []) as IDataObject[];
						for (const certificate of pageItems) {
							if (collected >= limit) {
								break;
							}
							returnData.push({
								json: certificate,
								pairedItem: { item: itemIndex },
							});
							collected += 1;
						}
						const total = (response.total as number) ?? 0;
						if (pageItems.length < pageSize || collected >= total) {
							break;
						}
						page += 1;
					}
					continue;
				} else if (operation === 'getCertificate') {
					const certificateId = readText('certificateId', itemIndex);
					if (!certificateId) {
						returnData.push({
							json: { skipped: true, reason: 'empty_input' },
							pairedItem: { item: itemIndex },
						});
						continue;
					}
					responseData = await lenzRequest('GET', `/certificates/${encodeURIComponent(certificateId)}`);
				} else if (operation === 'cancelReview') {
					const reviewId = readText('reviewId', itemIndex);
					if (!reviewId) {
						returnData.push({
							json: { skipped: true, reason: 'empty_input' },
							pairedItem: { item: itemIndex },
						});
						continue;
					}
					const cancelled = await lenzRequest('POST', `/reviews/${encodeURIComponent(reviewId)}/cancel`);
					responseData = withPassed(cancelled);
				} else if (operation === 'exportReview') {
					const reviewId = readText('reviewId', itemIndex);
					if (!reviewId) {
						returnData.push({
							json: { skipped: true, reason: 'empty_input' },
							pairedItem: { item: itemIndex },
						});
						continue;
					}
					const binaryPropertyName = readText('binaryPropertyName', itemIndex, 'data') || 'data';
					const exportFormat = readText('exportFormat', itemIndex, 'docx').toLowerCase() || 'docx';
					if (!Object.keys(EXPORT_MIME).includes(exportFormat)) {
						throw new NodeOperationError(this.getNode(), 'Export Format must be docx or pdf', { itemIndex });
					}
					const response = (await lenzRequest(
						'GET',
						`/reviews/${encodeURIComponent(reviewId)}/export`,
						undefined,
						{
							qs: { format: exportFormat },
							encoding: 'arraybuffer',
							json: false,
							returnFullResponse: true,
						},
					)) as unknown as { body: unknown; headers?: Record<string, unknown> };

					const rawBody = response.body;
					let buffer: Buffer;
					if (Buffer.isBuffer(rawBody)) {
						buffer = rawBody;
					} else if (rawBody instanceof ArrayBuffer) {
						buffer = Buffer.from(rawBody);
					} else if (ArrayBuffer.isView(rawBody)) {
						buffer = Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
					} else if (typeof rawBody === 'string') {
						buffer = Buffer.from(rawBody, 'binary');
					} else {
						buffer = Buffer.from([]);
					}

					if (buffer.length === 0) {
						throw new NodeOperationError(this.getNode(), 'Lenz returned an empty document export.', {
							itemIndex,
						});
					}

					const filename = parseExportFilename(response.headers?.['content-disposition'], reviewId, exportFormat);
					const exportSourceHeader = response.headers?.['x-lenz-export-source'];
					const exportSource =
						typeof exportSourceHeader === 'string' && exportSourceHeader
							? exportSourceHeader
							: exportFormat === 'docx'
								? 'original'
								: null;

					const binaryData = await this.helpers.prepareBinaryData(
						buffer,
						filename,
						EXPORT_MIME[exportFormat],
					);

					returnData.push({
						json: {
							review_id: reviewId,
							format: exportFormat,
							file_name: filename,
							export_source: exportSource,
						},
						binary: { [binaryPropertyName]: binaryData },
						pairedItem: { item: itemIndex },
					});
					continue;
				} else if (operation === 'usage') {
					responseData = fillUsageOutputKeys(await lenzRequest('GET', '/me/usage'));
				} else if (operation === 'webhookSecret') {
					// Lenz mints an OAuth connection's signing secret on this first
					// read and refuses a webhook_url until then; an API key's secret
					// is never served over the API (403 oauth_only), so say where it is.
					if (credentialType !== 'lenzOAuth2Api') {
						throw new NodeOperationError(
							this.getNode(),
							"An API key's webhook secret is set and shown on https://lenz.io/api-credentials, not over the API. Get Webhook Secret is for OAuth connections.",
							{ itemIndex },
						);
					}
					responseData = await lenzRequest('GET', '/me/webhook-secret');
				} else {
					throw new NodeOperationError(this.getNode(), 'Unknown operation: ' + operation, {
						itemIndex,
					});
				}

				returnData.push({
					json: responseData,
					pairedItem: { item: itemIndex },
				});
			} catch (error) {
				hydrateBinaryError(error);
				// This item's own job, left out of the "earlier items" note.
				const currentJob = pendingJob
					? pendingJob.runId
						? `${pendingJob.key} ${pendingJob.id} (run_id ${pendingJob.runId})`
						: `${pendingJob.key} ${pendingJob.id}`
					: undefined;
				// n8n's own words for an OAuth credential that was created but never
				// connected ("Unable to sign without access token") name a mechanism,
				// not a fix. The request never left n8n: nothing reached Lenz and
				// nothing was charged.
				if (
					credentialType === 'lenzOAuth2Api' &&
					/unable to sign without access token|oauth credentials not connected/i.test(
						(error as Error)?.message ?? '',
					)
				) {
					const notConnected = 'The Lenz OAuth2 credential is not connected yet';
					const fix =
						'Open the credential and click Connect my account, then sign in to Lenz and click Allow. Nothing was sent to Lenz.';
					if (this.continueOnFail()) {
						returnData.push({
							json: { error: notConnected, error_description: fix, code: 'oauth_not_connected' },
							pairedItem: { item: itemIndex },
						});
						continue;
					}
					throw new NodeOperationError(this.getNode(), notConnected, { description: fix, itemIndex });
				}
				if (this.continueOnFail()) {
					// This is the branch the capacity recovery pattern runs on:
					// "On Error -> Continue (using error output)" into a Wait node
					// set to the stated seconds. A bare message string gives that
					// Wait node nothing to read, so the typed fields travel with
					// it. `error` keeps its original value — existing workflows
					// reading it are unaffected.
					const json: IDataObject = { error: (error as Error).message };
					// A verification that was submitted before this threw is
					// running and already charged. Without the id the caller
					// cannot fetch it, retry it, or even prove it happened — so
					// the receipt travels on the error output too, not only on
					// the success paths.
					if (pendingJob) {
						json[pendingJob.key] = pendingJob.id;
						if (pendingJob.runId) {
							json.run_id = pendingJob.runId;
						}
					}
					const status = statusCodeOf(error);
					if (status !== undefined) {
						json.status_code = status;
					}
					const body = responseBodyOf(error);
					if (typeof body.code === 'string' && body.code) {
						json.code = body.code;
					}
					// The review to cancel instead, or continuation conflict metadata, when Lenz names it.
					if (
						(body.code === 'use_review_cancel' || body.code === 'review_running') &&
						typeof body.review_id === 'string' &&
						body.review_id
					) {
						json.review_id = body.review_id;
					}
					if (body.code === 'review_running' && typeof body.run_id === 'string' && body.run_id) {
						json.run_id = body.run_id;
					}
					if (body.code === 'item_not_continuable' && Array.isArray(body.item_ids)) {
						json.item_ids = body.item_ids;
					}
					// Both spellings, via the shared parser. This used to read
					// `body.retry_after` alone — a key a 429 does not carry, so
					// the documented Wait-node recovery got `undefined` on the
					// one refusal a free, daily-capped operation produces most.
					//
					// `retry_after` keeps its documented meaning: a wait you can
					// actually put in a Wait node. A daily-cap reset hours away
					// is NOT that, and emitting it here would silently change
					// what deployed workflows do — one already wired to the
					// documented pattern got `undefined` on a 429 and failed
					// fast, and would now park for most of a day with no
					// warning and nothing to branch on. Docs cannot reach a
					// workflow already saved on someone's instance; the field
					// shape can. A long reset travels as `resets_in_seconds`
					// instead, so the information is still there for anyone who
					// wants it and absent for anyone who would misuse it.
					//
					// The split is for 429s ONLY. A 503 has always emitted
					// `retry_after` unconditionally, its message tells the user to
					// set a Wait node to it, and a capacity wait is never a day-long
					// cap reset — so splitting it would hand that documented Wait
					// node `undefined` while the description still said "set to N
					// seconds". This used to split every status.
					const statedWait = statedWaitSeconds(body);
					if (statedWait !== undefined) {
						if (status !== 429 || statedWait <= WAIT_NODE_VIABLE_SECONDS) {
							json.retry_after = statedWait;
						} else {
							json.resets_in_seconds = statedWait;
						}
					}
					// The same two numbers the 402 message quotes, carried as
					// fields rather than prose. A workflow that tops up
					// automatically, or routes a small shortfall differently
					// from an empty balance, should not have to parse the
					// description to find them — that is the parsing 0.2.1
					// removed for failure_class and retryable. Checked with
					// typeof, not truthiness: a credits_remaining of 0 is the
					// case that matters most and the one truthiness drops.
					if (typeof body.cost === 'number') {
						json.cost = body.cost;
					}
					if (typeof body.credits_remaining === 'number') {
						json.credits_remaining = body.credits_remaining;
					}
					// Rate-limit facts, carried as fields rather than left in the
					// prose. Without them a 45-second burst limit and a nine-hour
					// daily cap are indistinguishable to a workflow: same
					// status_code, same code, and a retry_after that differs only
					// in magnitude. `limit` names which cap was hit and
					// `upgrade_url` is where it is raised.
					//
					// To tell "wait and loop" from "come back tomorrow", branch on
					// which key is present: `retry_after` means a wait worth
					// sitting through, `resets_in_seconds` means a cap reset too
					// long for that. (Not on `retry_after > 300`: a long reset
					// never reaches `retry_after`, so that condition cannot be
					// true.) No boolean is emitted for the threshold: it is this
					// node's judgement about Wait nodes, not a fact the API
					// stated, and baking it into the output would freeze it into
					// the contract.
					// Gated on the same answer the message uses, not copied from any
					// body that happens to carry the key. A proxy 429, or some other
					// error whose body holds a numeric `limit`, would otherwise hand a
					// workflow a limit or an upgrade link that is not Lenz's.
					// `upgrade_url` also travels on an out-of-credits 402, where
					// topping up is exactly the remedy.
					const lenzRateLimit = status === 429 && isLenzRateLimit(body);
					if (lenzRateLimit && typeof body.limit === 'number') {
						json.limit = body.limit;
					}
					if (
						(lenzRateLimit || status === 402) &&
						typeof body.upgrade_url === 'string' &&
						body.upgrade_url
					) {
						json.upgrade_url = body.upgrade_url;
					}
					const typed =
						quotaMessageFor(error) ??
						capacityMessageFor(error) ??
						rateLimitMessageFor(error) ??
						conflictMessageFor(error);
					if (typed) {
						json.error_message = typed.message;
						json.error_description = typed.description;
					}
					returnData.push({
						json,
						pairedItem: { item: itemIndex },
					});
					continue;
				}

				// A NodeOperationError is one of OUR validation failures — an
				// over-long focus, an empty batch, a missing task_id — thrown
				// before any request was made. It must leave as the type it
				// arrived as. Everything below this line reshapes an error into
				// a NodeApiError, and describeApiError's fallback branch wraps
				// whatever it is handed; routed through that, a validation error
				// reached the user as an "API error" with no HTTP code, which is
				// both the wrong category and the wrong advice.
				if (error instanceof NodeOperationError) {
					// The receipt rides this path too. Every validation the node
					// performs now runs before the submit, so `pendingTaskId` should
					// always be empty here — but "should" is what the poll-loop bug
					// was built on. If a validation is ever added below the submit,
					// this is what stops it silently repeating that bug: the rethrow
					// constructs a FRESH error, so anything not copied across is
					// lost, and the task id is the one thing that cannot be
					// reconstructed afterwards.
					const opReceipt = [pendingJob?.receipt ?? '', earlierJobsNote(currentJob)]
						.filter(Boolean)
						.join(' ');
					throw new NodeOperationError(this.getNode(), error.message, {
						itemIndex,
						description:
							[error.description ?? '', opReceipt].filter(Boolean).join(' ') || undefined,
					});
				}

				// Out of credits (HTTP 402) is a billing state, not a broken
				// request. Name it explicitly so the user is told to top up
				// rather than left reading a generic API failure.
				//
				// The task_id receipt is deliberately NOT appended to this or to
				// the 503 below. Both carry their own carefully-worded prose —
				// 503's opens "Nothing was charged" — and gluing "was submitted
				// and charged" onto that produces a message that contradicts
				// itself in the same breath. The two statements are each true of
				// a different request, which is exactly why they must not share a
				// sentence. The receipt still reaches the caller as `task_id` on
				// the error output, unconditionally.
				// Earlier items' accepted jobs ride every typed message: unlike this
				// item's own receipt (left off below, since "nothing was charged"
				// and "submitted and charged" would contradict each other), they
				// say nothing about this refusal, and n8n is about to drop the
				// whole output that carried them.
				const earlier = earlierJobsNote(currentJob);
				const withEarlier = (text: { message: string; description: string }) =>
					earlier ? { ...text, description: `${text.description} ${earlier}` } : text;
				const quota = quotaMessageFor(error);
				if (quota) {
					throw describeApiError(this.getNode(), error, itemIndex, withEarlier(quota), '402');
				}

				// At capacity / providers down (HTTP 503 with a typed code) is
				// transient by contract: say so and name the stated wait, rather
				// than leaving n8n's stock 503 text — which recommends the
				// automatic retry that cannot clear a 90-120s window.
				const capacity = capacityMessageFor(error);
				if (capacity) {
					throw describeApiError(this.getNode(), error, itemIndex, withEarlier(capacity), '503');
				}

				// Rate limited (HTTP 429). Left to n8n's stock text this read
				// "Request failed with status code 429", which names neither
				// the cap that was hit, nor when it clears, nor the fact that
				// nothing was charged for the refusal.
				const rateLimit = rateLimitMessageFor(error);
				if (rateLimit) {
					throw describeApiError(this.getNode(), error, itemIndex, withEarlier(rateLimit), '429');
				}
				const conflict = conflictMessageFor(error);
				if (conflict) {
					throw describeApiError(this.getNode(), error, itemIndex, withEarlier(conflict), '409');
				}

				// Pass the ORIGINAL error object through. NodeApiError derives
				// httpCode by searching the object it is handed, so the old
				// `{ message: ... }` wrapper — which carries no status — made
				// httpCode permanently null and left the node structurally
				// blind to 402 vs 403 vs 429. n8n's own status table (which
				// already contains '402': 'Payment required') was dead code.
				// Most workflows never switch on the error output, so a task_id
				// that rides only `continueOnFail` is invisible to them. Append
				// it here — APPEND, because NodeApiError has already put the
				// server's own detail in `description` and describeApiError
				// replaces whatever it is handed. Passing a bare receipt would
				// throw that detail away, so a 422's "task_id malformed" would
				// vanish behind our own sentence.
				const existingDescription =
					error instanceof NodeApiError ? (error.description ?? '') : '';
				const receipt = [pendingJob?.receipt ?? '', earlier].filter(Boolean).join(' ');
				throw describeApiError(this.getNode(), error, itemIndex, {
					message: (error as Error).message,
					...(receipt
						? { description: [existingDescription, receipt].filter(Boolean).join(' ') }
						: {}),
				});
			}
		}

		return [returnData];
	}
}
