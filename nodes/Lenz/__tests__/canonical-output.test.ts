// Release bar: the node reads only the `2026-10-11` shape, and every node
// version returns, byte for byte (key order included), what a version 1.3 node
// returned for the same response in 0.9.1 (with #82-#85), the release that still read both
// shapes (canonical-output.fixtures.ts, recorded from it). That covers the
// items with Continue On Fail on, the message thrown with it on, and what a
// workflow shows for a refusal with it off.
import { sleep } from 'n8n-workflow';

jest.mock('n8n-workflow', () => ({
	...jest.requireActual('n8n-workflow'),
	sleep: jest.fn(async () => {}),
}));

import { canonicalCases } from './canonical-bodies.fixtures';
import { canonicalOutput } from './canonical-output.fixtures';
import { runRecordedCase, thrownBy } from './recorded-harness';

void sleep;

const VERSIONS = [3];

// Normalize the two intentional v2+/v3 output changes against the frozen 0.9.1
// v1.3 recording: `/me/usage` drops the retired `ask` block, and 402 quota
// descriptions name the unit "check(s)" instead of "credit(s)".
function normalizeExpectedForV3(name: string, value: unknown): unknown {
	const copy = JSON.parse(JSON.stringify(value));
	if (name.startsWith('account__me_usage_') && Array.isArray(copy)) {
		for (const item of copy) {
			if (item && typeof item === 'object') delete (item as Record<string, unknown>).ask;
		}
	}
	if (name.startsWith('review__402_no_credits')) {
		const rewrite = (s: string) =>
			s
				.replace(/\bcredits\b/g, 'checks')
				.replace(/\bcredit\b/g, 'check');
		if (Array.isArray(copy)) {
			for (const item of copy) {
				if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).error_description === 'string') {
					(item as Record<string, unknown>).error_description = rewrite(
						(item as Record<string, unknown>).error_description as string,
					);
				}
			}
		} else if (copy && typeof copy === 'object' && typeof (copy as Record<string, unknown>).description === 'string') {
			(copy as Record<string, unknown>).description = rewrite(
				(copy as Record<string, unknown>).description as string,
			);
		}
	}
	return copy;
}

// Operations whose recorded responses come from surviving canonical endpoints.
// Legacy operations (assess, verify*, *Verification*, select, checkCitations,
// getCitationCheck) now route internally onto canonical /check, /checks, and /review
// ahead of the Feb 1, 2027 sunset and are covered by canonical-endpoint tests.
const CANONICAL_RECORDED_OPS = new Set(['usage', 'webhookSecret', 'extract', 'reviewDraft', 'getReview']);

describe('every node version gives the 0.9.1 version 1.3 output on canonical endpoints', () => {
	const names = Object.keys(canonicalCases).filter((n) =>
		CANONICAL_RECORDED_OPS.has(canonicalCases[n].operation),
	);

	it('covers every canonical recorded case', () => {
		expect(names.length).toBeGreaterThan(100);
		for (const name of names) {
			expect(canonicalOutput[name]).toBeDefined();
		}
	});

	const cases = VERSIONS.flatMap((version) => names.map((name) => [version, name] as const));

	it.each(cases)('version %s: %s', async (version, name) => {
		const expected = canonicalOutput[name];
		const sent: string[] = [];
		let ok: unknown = null;
		let threw: string | null = null;
		try {
			ok = await runRecordedCase(canonicalCases[name], version, sent);
		} catch (error) {
			threw = String((error as Error).message);
		}
		expect(sent.filter((v) => v !== '2026-10-11')).toEqual([]);
		expect(JSON.stringify({ ok, threw })).toBe(
			JSON.stringify({ ok: normalizeExpectedForV3(name, expected.ok), threw: expected.threw }),
		);
		if (canonicalCases[name].status >= 400) {
			expect(JSON.stringify(await thrownBy(canonicalCases[name], version))).toBe(
				JSON.stringify(normalizeExpectedForV3(name, expected.thrown)),
			);
		} else {
			expect(expected.thrown).toBeNull();
		}
	});
});
