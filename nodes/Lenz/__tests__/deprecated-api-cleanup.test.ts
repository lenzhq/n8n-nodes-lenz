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
	typeVersion = 3,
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
	describe('reviewDraft outgoing requests omit escalate and max_citations', () => {
		it('POST /review omits max_checks when blank (and sends suggest_edits) and never escalate or max_citations', async () => {
			const { calls } = await runNode(
				{
					operation: 'reviewDraft',
					draft: 'Sample draft.',
					reviewOptions: {
						waitForCompletion: false,
						suggestEdits: true,
					},
				},
				() => ({ review_id: 'rev_canon', status: 'queued' }),
			);

			const body = calls[0].body as IDataObject;
			expect(body).not.toHaveProperty('max_checks');
			expect(body.suggest_edits).toBe(true);
			expect(body.visibility).toBe('private');
			expect(body).not.toHaveProperty('escalate');
			expect(body).not.toHaveProperty('max_citations');
		});

		it('POST /review/file omits max_checks when blank and sends suggest_edits without escalate or max_citations', async () => {
			const { calls } = await runNode(
				{
					operation: 'reviewDraft',
					inputSource: 'binary',
					binaryPropertyName: 'file',
					reviewOptions: { waitForCompletion: false, suggestEdits: true },
				},
				() => ({ review_id: 'rev_file_canon', status: 'queued' }),
				3,
				[{ file: { buffer: Buffer.from('%PDF-1.4 x'), fileName: 'doc.pdf', mimeType: 'application/pdf' } }],
			);

			const bodyString = (calls[0].body as Buffer).toString('utf8');
			expect(bodyString).not.toContain('name="max_checks"');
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
				{ operation: 'extract', text: 'First statement. Second statement.', extractOptions: { locate: true } },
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

describe('Canonical API capabilities (v3)', () => {
	it('reviewDraft sends optional verifiers on POST /review and POST /review/file', async () => {
		const jsonRun = await runNode(
			{
				operation: 'reviewDraft',
				draft: 'Sample draft.',
				reviewOptions: { waitForCompletion: false, verifiers: ['citation', 'fact'] },
			},
			() => ({ review_id: 'rev_vf', status: 'queued' }),
			3,
		);
		expect((jsonRun.calls[0].body as IDataObject).verifiers).toEqual(['fact', 'citation']);

		const fileRun = await runNode(
			{
				operation: 'reviewDraft',
				inputSource: 'binary',
				binaryPropertyName: 'file',
				reviewOptions: { waitForCompletion: false, verifiers: ['math', 'visual'] },
			},
			() => ({ review_id: 'rev_file_vf', status: 'queued' }),
			3,
			[{ file: { buffer: Buffer.from('%PDF-1.4 x'), fileName: 'doc.pdf', mimeType: 'application/pdf' } }],
		);
		const bodyString = (fileRun.calls[0].body as Buffer).toString('utf8');
		expect(bodyString).toContain('name="verifiers"\r\n\r\n["math","visual"]');
	});

	it('canonical listChecks, deleteCheck, listCertificates, and getCertificate hit their canonical endpoints', async () => {
		const checksRes = await runNode(
			{
				operation: 'listChecks',
				limit: 5,
				checkFilters: { verifier: 'fact', status: 'completed', reviewId: 'rev_1', createdAfter: '2026-10-01T00:00:00Z' },
			},
			() => ({
				items: [{ check_id: 'chk_10', verifier: 'fact', status: 'completed', result: 'clean', review_id: 'rev_1' }],
				total: 1,
				page: 1,
				page_size: 5,
			}),
			3,
		);
		expect(checksRes.calls[0].url).toBe('/checks');
		expect(checksRes.calls[0].qs).toEqual({
			page: 1,
			page_size: 5,
			verifier: 'fact',
			status: 'completed',
			review_id: 'rev_1',
			created_after: '2026-10-01T00:00:00Z',
		});
		expect(checksRes.output[0]).toMatchObject({ check_id: 'chk_10', passed: true });
		expect(checksRes.output[0]).not.toHaveProperty('claim_limit_reached');

		const delRes = await runNode(
			{ operation: 'deleteCheck', checkId: 'chk_10' },
			() => ({ ok: true }),
			3,
		);
		expect(delRes.calls[0].method).toBe('DELETE');
		expect(delRes.calls[0].url).toBe('/checks/chk_10');
		expect(delRes.output[0]).toEqual({ ok: true });

		const certsRes = await runNode(
			{
				operation: 'listCertificates',
				limit: 10,
				certificateFilters: { status: 'covered', reviewId: 'rev_1', checkId: 'chk_10', createdAfter: '2026-10-01T00:00:00Z' },
			},
			() => ({
				items: [{ certificate_id: 'cert_1', status: 'covered', verdict: 'Accurate' }],
				total: 1,
				page: 1,
				page_size: 10,
			}),
			3,
		);
		expect(certsRes.calls[0].url).toBe('/certificates');
		expect(certsRes.calls[0].qs).toEqual({
			page: 1,
			page_size: 10,
			status: 'covered',
			review_id: 'rev_1',
			check_id: 'chk_10',
			created_after: '2026-10-01T00:00:00Z',
		});
		expect(certsRes.output[0]).toEqual({ certificate_id: 'cert_1', status: 'covered', verdict: 'Accurate' });

		const certRes = await runNode(
			{ operation: 'getCertificate', certificateId: 'cert_1' },
			() => ({ certificate_id: 'cert_1', signature: 'sig_abc', verdict: 'Accurate' }),
			3,
		);
		expect(certRes.calls[0].method).toBe('GET');
		expect(certRes.calls[0].url).toBe('/certificates/cert_1');
		expect(certRes.output[0]).toEqual({ certificate_id: 'cert_1', signature: 'sig_abc', verdict: 'Accurate' });
	});

	it('getReview issuesOnly sends repeatable triage array (fix, review, not_checked) with arrayFormat=repeat and never view=issues', async () => {
		const { calls } = await runNode(
			{ operation: 'getReview', reviewId: 'rev_issues', getReviewOptions: { issuesOnly: true } },
			() => ({
				review_id: 'rev_issues',
				status: 'completed',
				result: 'issues_found',
				findings: [],
			}),
			3,
		);
		expect(calls[0].url).toBe('/reviews/rev_issues');
		expect(calls[0].qs).toEqual({ triage: ['fix', 'review', 'not_checked'] });
		expect(calls[0].qs).not.toHaveProperty('view');
		expect(calls[0].arrayFormat).toBe('repeat');
	});

	it('canonical check sends suggest_edits (never suggest_rewrite) and defaults visibility to private', async () => {
		const { calls } = await runNode(
			{
				operation: 'check',
				verifier: 'fact',
				items: { item: [{ statement: 'Water boils at 100C.' }] },
				checkOptions: { suggestRewrite: true, waitForCompletion: false },
			},
			() => ({ check_id: 'chk_edits', status: 'queued' }),
			3,
		);
		expect(calls[0].url).toBe('/check');
		expect(calls[0].body).toEqual({
			verifier: 'fact',
			items: [{ statement: 'Water boils at 100C.' }],
			wait: false,
			suggest_edits: true,
			visibility: 'private',
		});
		expect(calls[0].body).not.toHaveProperty('suggest_rewrite');
	});

	it('listReviews forwards optional status and created_after filters from reviewFilters', async () => {
		const { calls, output } = await runNode(
			{
				operation: 'listReviews',
				limit: 10,
				reviewFilters: { status: 'failed', createdAfter: '2026-10-11T00:00:00Z' },
			},
			() => ({
				items: [{ review_id: 'rev_fail', status: 'failed', result: null }],
				total: 1,
				page: 1,
				page_size: 10,
			}),
			3,
		);
		expect(calls[0].url).toBe('/reviews');
		expect(calls[0].qs).toEqual({
			page: 1,
			page_size: 10,
			status: 'failed',
			created_after: '2026-10-11T00:00:00Z',
		});
		expect(output[0]).toMatchObject({ review_id: 'rev_fail', passed: null });
	});

	it('continueReview calls POST /reviews/{review_id}/continue and polls GET /reviews/{review_id}?run_id= with stripped-deprecated responses', async () => {
		let polls = 0;
		const { calls, output } = await runNode(
			{
				operation: 'continueReview',
				reviewId: 'rev_cont_1',
				continueOptions: {
					itemIds: 'itm_a, itm_b',
					maxChecks: 5,
					waitForCompletion: true,
				},
			},
			(opts) => {
				if (opts.method === 'POST' && opts.url === '/reviews/rev_cont_1/continue') {
					return {
						review_id: 'rev_cont_1',
						continuation: {
							run_id: 'rev_run_1',
							status: 'queued',
							progress: { total: 2, completed: 0, failed: 0, remaining: 2 },
							credits: { charged: 0 },
							failure: null,
						},
						poll_after_seconds: 2,
					};
				}
				polls += 1;
				return stripReviewDeprecated({
					review_id: 'rev_cont_1',
					status: 'completed',
					result: polls === 1 ? 'clean' : 'issues_found',
					continuation: {
						run_id: 'rev_run_1',
						status: polls === 1 ? 'running' : 'completed',
						progress: { total: 2, completed: polls === 1 ? 1 : 2, failed: 0, remaining: polls === 1 ? 1 : 0 },
						credits: { charged: polls === 1 ? 1 : 2 },
						failure: null,
					},
					pending_verifiers: [],
					stats: {
						completed: 2,
						failed: 0,
						unchecked: 0,
						triage: { fix: polls === 1 ? 0 : 1, review: 0, ok: 1, not_checked: 0 },
						sources: 4,
						domains: 2,
					},
					warnings: [],
					unchecked: [],
					findings: [
						{
							item_id: 'itm_a',
							index: 0,
							verifier: 'fact',
							status: 'completed',
							triage: 'fix',
							statement: 'Test.',
							verdict: 'Inaccurate',
							confidence: 'high',
							rationale: 'Refuted.',
						},
					],
					credits: { charged: 2 },
				});
			},
			3,
		);

		expect(calls[0].method).toBe('POST');
		expect(calls[0].url).toBe('/reviews/rev_cont_1/continue');
		expect(calls[0].body).toEqual({ item_ids: ['itm_a', 'itm_b'], max_checks: 5 });
		expect(calls[1].method).toBe('GET');
		expect(calls[1].url).toBe('/reviews/rev_cont_1');
		expect(calls[1].qs).toEqual({ run_id: 'rev_run_1' });
		expect(polls).toBe(2);
		expect(output[0]).toMatchObject({
			review_id: 'rev_cont_1',
			passed: false,
			result: 'issues_found',
			continuation: { run_id: 'rev_run_1', status: 'completed' },
		});
	});

	it('getReview forwards optional runId as query parameter run_id', async () => {
		const { calls } = await runNode(
			{
				operation: 'getReview',
				reviewId: 'rev_r1',
				getReviewOptions: { runId: '  rev_run_9  ', triage: ['fix'] },
			},
			() =>
				stripReviewDeprecated({
					review_id: 'rev_r1',
					status: 'completed',
					result: 'issues_found',
					continuation: { run_id: 'rev_run_9', status: 'completed', progress: { total: 1, completed: 1, failed: 0, remaining: 0 }, credits: { charged: 1 }, failure: null },
					stats: { completed: 1, failed: 0, unchecked: 0, triage: { fix: 1, review: 0, ok: 0, not_checked: 0 }, sources: 2, domains: 1 },
					warnings: [],
					unchecked: [],
					findings: [],
					credits: { charged: 1 },
				}),
			3,
		);

		expect(calls[0].url).toBe('/reviews/rev_r1');
		expect(calls[0].qs).toEqual({ triage: ['fix'], run_id: 'rev_run_9' });
		expect(calls[0].arrayFormat).toBe('repeat');
	});
});
