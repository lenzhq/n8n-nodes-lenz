/* eslint-disable @n8n/community-nodes/no-restricted-imports, @n8n/community-nodes/no-restricted-globals */
import * as fs from 'fs';
import * as path from 'path';
import type { IDataObject, IExecuteFunctions, IHttpRequestOptions } from 'n8n-workflow';
import { sleep } from 'n8n-workflow';

jest.mock('n8n-workflow', () => ({
	...jest.requireActual('n8n-workflow'),
	sleep: jest.fn(async () => {}),
}));

import { Lenz } from '../Lenz.node';

void sleep;

const DEPRECATED_REVIEW_KEYS = [
	'outcome',
	'summary',
	'issues',
	'failures',
	'citation_issues',
	'citation_failures',
	'claims',
	'citations',
	'more_claims',
	'more_claim_locations',
	'more_citations',
	'activity',
];
const DEPRECATED_FINDING_KEYS = ['is_issue'];
const DEPRECATED_STATS_KEYS = ['checked', 'issues'];
const DEPRECATED_EXTRACT_KEYS = ['claims'];
const DEPRECATED_USAGE_KEYS = ['quota_resets_at', 'cost_options'];

function stripKeys<T extends IDataObject>(obj: T, keys: string[]): IDataObject {
	const copy = JSON.parse(JSON.stringify(obj)) as IDataObject;
	for (const k of keys) delete copy[k];
	return copy;
}

function stripReviewDeprecated(review: IDataObject): IDataObject {
	const clean = stripKeys(review, DEPRECATED_REVIEW_KEYS);
	if (clean.stats && typeof clean.stats === 'object') {
		for (const k of DEPRECATED_STATS_KEYS) delete (clean.stats as IDataObject)[k];
	}
	if (Array.isArray(clean.findings)) {
		clean.findings = (clean.findings as IDataObject[]).map((f) =>
			stripKeys(f, DEPRECATED_FINDING_KEYS),
		);
	}
	return clean;
}

function stripCheckDeprecated(check: IDataObject): IDataObject {
	const clean = stripKeys(check, ['outcome', 'activity']);
	if (clean.stats && typeof clean.stats === 'object') {
		for (const k of DEPRECATED_STATS_KEYS) delete (clean.stats as IDataObject)[k];
	}
	if (Array.isArray(clean.findings)) {
		clean.findings = (clean.findings as IDataObject[]).map((f) =>
			stripKeys(f, DEPRECATED_FINDING_KEYS),
		);
	}
	return clean;
}

type Responder = (options: IHttpRequestOptions) => unknown;

async function runNode(
	params: Record<string, unknown>,
	responder: Responder,
	typeVersion = 2,
	binaryItems?: Array<Record<string, { buffer: Buffer; fileName?: string; mimeType?: string }>>,
) {
	const calls: IHttpRequestOptions[] = [];
	const inputData = binaryItems
		? binaryItems.map((bin) => ({
				json: {},
				binary: Object.fromEntries(
					Object.entries(bin).map(([k, v]) => [k, { fileName: v.fileName, mimeType: v.mimeType }]),
				),
			}))
		: [{ json: {} }];

	const ctx = {
		getInputData: jest.fn(() => inputData),
		getNodeParameter: jest.fn((name: string, _i: number, fallback?: unknown) =>
			name in params ? params[name] : fallback,
		),
		getNode: jest.fn(() => ({ name: 'Lenz', type: 'lenz', typeVersion, position: [0, 0] })),
		getExecutionId: jest.fn(() => 'exec-phase4'),
		continueOnFail: jest.fn(() => false),
		helpers: {
			httpRequestWithAuthentication: jest.fn(async (_cred: string, options: IHttpRequestOptions) => {
				calls.push(options);
				return responder(options);
			}),
			assertBinaryData: jest.fn((itemIndex: number, propName: string) => {
				const entry = binaryItems?.[itemIndex]?.[propName];
				return { fileName: entry?.fileName, mimeType: entry?.mimeType };
			}),
			getBinaryDataBuffer: jest.fn(async (itemIndex: number, propName: string) => {
				return binaryItems?.[itemIndex]?.[propName]?.buffer ?? Buffer.alloc(0);
			}),
		},
	} as unknown as IExecuteFunctions;

	const result = await new Lenz().execute.call(ctx);
	return { output: result[0].map((item) => item.json as IDataObject), calls };
}

describe('Phase 4: stripped-deprecated behavioral tests (canonical operations)', () => {
	describe('reviewDraft outgoing requests omit escalate and max_citations across all node versions', () => {
		it.each([1, 1.4, 2])(
			'version %s POST /review sends top-level max_checks (and suggest_edits) and never escalate or max_citations',
			async (typeVersion) => {
				const { calls } = await runNode(
					{
						operation: 'reviewDraft',
						draft: 'Sample draft.',
						waitForCompletion: false,
						reviewOptions: {
							maxVerifications: 2,
							maxCitations: 0,
							depth: 'low',
							suggestEdits: true,
						},
					},
					() => ({ review_id: 'rev_canon', status: 'queued' }),
					typeVersion,
				);

				const body = calls[0].body as IDataObject;
				// Legacy maxCitations: 0 MUST NOT map to max_checks: 0
				expect(body.max_checks).toBe(30);
				expect(body.suggest_edits).toBe(true);
				expect(body).not.toHaveProperty('escalate');
				expect(body).not.toHaveProperty('max_citations');
			},
		);

		it('POST /review/file sends max_checks and suggest_edits without escalate or max_citations', async () => {
			const { calls } = await runNode(
				{
					operation: 'reviewDraft',
					inputSource: 'binary',
					binaryPropertyName: 'file',
					waitForCompletion: false,
					reviewOptions: { maxCitations: 0, maxVerifications: 3, suggestEdits: true },
				},
				() => ({ review_id: 'rev_file_canon', status: 'queued' }),
				1.4,
				[{ file: { buffer: Buffer.from('%PDF-1.4 x'), fileName: 'doc.pdf', mimeType: 'application/pdf' } }],
			);

			const bodyString = (calls[0].body as Buffer).toString('utf8');
			expect(bodyString).toContain('name="max_checks"\r\n\r\n30');
			expect(bodyString).toContain('name="suggest_edits"\r\n\r\ntrue');
			expect(bodyString).not.toContain('name="escalate"');
			expect(bodyString).not.toContain('name="max_citations"');
		});
	});

	describe('reviewDraft / getReview with all deprecated keys stripped', () => {
		it.each([
			['clean', true],
			['needs_review', false],
			['issues_found', false],
			['incomplete', false],
			['unchecked', false],
		])('result=%s produces passed=%s strictly from canonical result', async (resultValue, expectedPassed) => {
			const payload = stripReviewDeprecated({
				review_id: `rev_${resultValue}`,
				status: 'completed',
				result: resultValue,
				outcome: resultValue === 'needs_review' ? 'clean' : resultValue,
				stats: {
					completed: 2,
					failed: resultValue === 'incomplete' ? 1 : 0,
					unchecked: 0,
					triage: {
						fix: resultValue === 'issues_found' ? 1 : 0,
						review: resultValue === 'needs_review' ? 1 : 0,
						ok: resultValue === 'clean' ? 2 : 0,
						not_checked: resultValue === 'incomplete' ? 1 : 0,
					},
					sources: 6,
					domains: 3,
				},
				warnings: [],
				unchecked: [],
				findings: [],
				credits: { charged: 2 },
			});

			const { output } = await runNode(
				{ operation: 'getReview', reviewId: `rev_${resultValue}` },
				() => payload,
			);
			expect(output[0].result).toBe(resultValue);
			expect(output[0].passed).toBe(expectedPassed);
		});

		it('derives claim_limit_reached and citation_limit_reached strictly from warnings and unchecked', async () => {
			const payload = stripReviewDeprecated({
				review_id: 'rev_limits',
				status: 'completed',
				result: 'clean',
				stats: { completed: 2, failed: 0, unchecked: 1, triage: { fix: 0, review: 0, ok: 2, not_checked: 0 }, sources: 4, domains: 2 },
				warnings: [{ code: 'limit_exceeded', verifier: 'citation', message: 'Citation budget reached.' }],
				unchecked: [{ verifier: 'fact', index: 4, statement: 'Extra statement.', citation: null }],
				findings: [],
				credits: { charged: 2 },
			});

			const { output } = await runNode({ operation: 'getReview', reviewId: 'rev_limits' }, () => payload);
			expect(output[0].passed).toBe(true);
			expect(output[0].claim_limit_reached).toBe(true);
			expect(output[0].citation_limit_reached).toBe(true);
		});
	});

	describe('check / getCheck with all deprecated keys stripped', () => {
		it.each([
			['clean', true],
			['needs_review', false],
			['issues_found', false],
			['incomplete', false],
			['unchecked', false],
		])('result=%s produces passed=%s strictly from canonical result', async (resultValue, expectedPassed) => {
			const payload = stripCheckDeprecated({
				check_id: `chk_${resultValue}`,
				verifier: 'fact',
				status: 'completed',
				result: resultValue,
				stats: {
					completed: 1,
					failed: resultValue === 'incomplete' ? 1 : 0,
					unchecked: 0,
					triage: {
						fix: resultValue === 'issues_found' ? 1 : 0,
						review: resultValue === 'needs_review' ? 1 : 0,
						ok: resultValue === 'clean' ? 1 : 0,
						not_checked: resultValue === 'incomplete' ? 1 : 0,
					},
					sources: 4,
					domains: 2,
				},
				warnings: [],
				findings: [
					{
						index: 0,
						verifier: 'fact',
						statement: 'Test statement.',
						status: resultValue === 'incomplete' ? 'failed' : 'completed',
						verdict: resultValue === 'clean' ? 'Accurate' : 'No Public Record',
						confidence: 'high',
						triage: resultValue === 'clean' ? 'ok' : resultValue === 'needs_review' ? 'review' : resultValue === 'issues_found' ? 'fix' : 'not_checked',
						rationale: 'Test.',
					},
				],
				credits: { charged: 1 },
			});

			const { output } = await runNode({ operation: 'getCheck', checkId: `chk_${resultValue}` }, () => payload);
			expect(output[0].result).toBe(resultValue);
			expect(output[0].passed).toBe(expectedPassed);
		});
	});

	describe('extract with ExtractOut.claims stripped', () => {
		it('reads strictly canonical statements[] and computes compat keys', async () => {
			const payload = stripKeys(
				{
					status: 'ready',
					statements: [
						{ statement: 'First statement.', positions: [{ start: 0, end: 16, text: 'First statement.' }] },
						{ statement: 'Second statement.', positions: [{ start: 17, end: 34, text: 'Second statement.' }] },
					],
					claims: [{ claim: 'Should not be read', positions: null }],
					language: 'en',
				},
				DEPRECATED_EXTRACT_KEYS,
			);

			const { output } = await runNode(
				{ operation: 'extract', text: 'First statement. Second statement.', locate: true },
				() => payload,
			);
			expect(output[0]).toMatchObject({
				status: 'ready',
				statement: 'First statement.',
				claim: 'First statement.',
				identified_claims: ['First statement.', 'Second statement.'],
				not_a_claim: false,
			});
			expect(output[0].locations).toHaveLength(2);
		});
	});

	describe('usage with quota_resets_at and cost_options stripped', () => {
		it('computes quota_resets_at and capability blocks strictly from canonical credits and costs', async () => {
			const payload = stripKeys(
				{
					plan: 'pro',
					plan_label: 'Pro',
					credits: { total: 500, used: 100, remaining: 400, extra: 50, resets_at: '2026-11-01T00:00:00Z' },
					costs: { verify: 1, assess: 1, citation: 1, extract: 1 },
					extract: { calls_today: 2, daily_limit: 1000, unlimited: false },
					has_webhook_secret: true,
				},
				DEPRECATED_USAGE_KEYS,
			);

			const { output } = await runNode({ operation: 'usage' }, () => payload);
			expect(output[0].quota_resets_at).toBe('2026-11-01T00:00:00Z');
			expect((output[0].credits as IDataObject).bonus).toBe(50);
			expect((output[0].verify as IDataObject).remaining).toBe(400);
		});
	});
});

describe('Phase 4: repo-local endpoint ratchet (targeting n8n 1.0)', () => {
	const NODE_FILE = path.join(__dirname, '..', 'Lenz.node.ts');
	const src = fs.readFileSync(NODE_FILE, 'utf8');

	// Explicit, enumerated allowlist of legacy operations targeting n8n 1.0 removal.
	// Do NOT add new operations here.
	const LEGACY_OPERATIONS = new Set([
		'assess',
		'verify',
		'verifyStatus',
		'cancelVerification',
		'verifyBatch',
		'select',
		'getVerification',
		'deleteVerification',
		'listVerifications',
		'listRelated',
		'checkCitations',
		'getCitationCheck',
		'cancelCitationCheck',
	]);

	const CANONICAL_OPERATIONS = new Set([
		'reviewDraft',
		'getReview',
		'listReviews',
		'cancelReview',
		'exportReview',
		'check',
		'getCheck',
		'cancelCheck',
		'extract',
		'usage',
		'webhookSecret',
	]);

	it('never builds or sends escalate on POST /review or POST /review/file', () => {
		expect(src).not.toMatch(/body\.escalate\s*=/);
		expect(src).not.toMatch(/fields\.escalate\s*=/);
		expect(src).not.toMatch(/function reviewPolicy\b/);
	});

	it('canonical withPassed and fillReviewOutputKeys never read deprecated outcome, is_issue, summary, or claims', () => {
		const withPassedBlock = src.slice(
			src.indexOf('function withPassed('),
			src.indexOf('function withLegacyCitecheckPassed('),
		);
		expect(withPassedBlock).not.toMatch(/\.outcome\b/);
		expect(withPassedBlock).not.toMatch(/\.is_issue\b/);

		const fillReviewBlock = src.slice(
			src.indexOf('export function fillReviewOutputKeys('),
			src.indexOf('function shiftPositions('),
		);
		expect(fillReviewBlock).not.toMatch(/body\.summary\b/);
		expect(fillReviewBlock).not.toMatch(/body\.claims\b/);
		expect(fillReviewBlock).not.toMatch(/more_claims\b/);
	});

	it('canonical fillExtractOutputKeys never reads deprecated ExtractOut.claims', () => {
		const fillExtractBlock = src.slice(
			src.indexOf('export function fillExtractOutputKeys('),
			src.indexOf('const USAGE_BLOCKS'),
		);
		expect(fillExtractBlock).not.toMatch(/Array\.isArray\(body\.claims\)/);
		expect(fillExtractBlock).not.toMatch(/s\.claim\b/);
	});

	it('every operation in Lenz.node.ts is either canonical or in the explicit legacy allowlist, and legacy operations carry deprecation notes', () => {
		const desc = new Lenz().description;
		const opProps = desc.properties.filter((p) => p.name === 'operation');
		const seenLegacy = new Set<string>();
		for (const prop of opProps) {
			const options = (prop.options ?? []) as Array<{ value: string; description?: string }>;
			for (const opt of options) {
				const isCanonical = CANONICAL_OPERATIONS.has(opt.value);
				const isLegacy = LEGACY_OPERATIONS.has(opt.value);
				expect({ op: opt.value, known: isCanonical || isLegacy }).toEqual({
					op: opt.value,
					known: true,
				});
				if (isLegacy) {
					seenLegacy.add(opt.value);
					expect(opt.description ?? '').toMatch(/^Deprecated:/);
				}
			}
		}
		expect(seenLegacy.size).toBe(LEGACY_OPERATIONS.size);
	});
});
