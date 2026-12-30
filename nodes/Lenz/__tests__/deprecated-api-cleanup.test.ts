import type { IDataObject, IExecuteFunctions, IHttpRequestOptions } from 'n8n-workflow';
import { sleep } from 'n8n-workflow';

jest.mock('n8n-workflow', () => ({
	...jest.requireActual('n8n-workflow'),
	sleep: jest.fn(async () => {}),
}));

import { API_VERSION, Lenz } from '../Lenz.node';

void sleep;

type Responder = (options: IHttpRequestOptions) => unknown;

async function runNode(
	params: Record<string, unknown>,
	responder: Responder,
	typeVersion = 4,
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
		getExecutionId: jest.fn(() => 'exec-2027'),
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

describe('Canonical 2027-02-01 protocol tests', () => {
	describe('reviewDraft outgoing requests omit escalate and max_citations and pin 2027-02-01', () => {
		it('POST /review omits max_checks when blank (and sends suggest_edits) with X-Lenz-API-Version 2027-02-01', async () => {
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

			expect(API_VERSION).toBe('2027-02-01');
			expect(calls[0].headers?.['X-Lenz-API-Version']).toBe('2027-02-01');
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
				4,
				[{ file: { buffer: Buffer.from('%PDF-1.4 x'), fileName: 'doc.pdf', mimeType: 'application/pdf' } }],
			);

			const bodyString = (calls[0].body as Buffer).toString('utf8');
			expect(bodyString).not.toContain('name="max_checks"');
			expect(bodyString).toContain('name="suggest_edits"\r\n\r\ntrue');
			expect(bodyString).not.toContain('name="escalate"');
			expect(bodyString).not.toContain('name="max_citations"');
		});
	});

	describe('reviewDraft / getReview canonical 2027-02-01 outputs', () => {
		it.each([
			['clean', true],
			['needs_review', false],
			['issues_found', false],
			['incomplete', false],
			['unchecked', false],
		])('result=%s produces passed=%s strictly from canonical result without legacy compat keys', async (resultValue, expectedPassed) => {
			const payload: IDataObject = {
				review_id: `rev_${resultValue}`,
				status: 'completed',
				result: resultValue,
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
			};

			const { output } = await runNode(
				{ operation: 'getReview', reviewId: `rev_${resultValue}` },
				() => payload,
			);
			expect(output[0].result).toBe(resultValue);
			expect(output[0].passed).toBe(expectedPassed);
			expect(output[0]).not.toHaveProperty('claim_limit_reached');
			expect(output[0]).not.toHaveProperty('citation_limit_reached');
		});
	});

	describe('check / getCheck canonical 2027-02-01 outputs with unified 5-verdict scale', () => {
		it.each([
			['clean', 'Supported', 'ok', true],
			['needs_review', 'Partly supported', 'review', false],
			['needs_review', 'Insufficient evidence', 'review', false],
			['issues_found', 'Partly contradicted', 'fix', false],
			['issues_found', 'Contradicted', 'fix', false],
			['unchecked', 'Not checked', 'not_checked', false],
		])(
			'result=%s verdict=%s triage=%s produces passed=%s',
			async (resultValue, verdict, triage, expectedPassed) => {
				const payload: IDataObject = {
					check_id: `chk_${resultValue}`,
					verifier: 'fact',
					status: 'completed',
					result: resultValue,
					stats: {
						completed: 1,
						failed: 0,
						unchecked: 0,
						triage: {
							fix: triage === 'fix' ? 1 : 0,
							review: triage === 'review' ? 1 : 0,
							ok: triage === 'ok' ? 1 : 0,
							not_checked: triage === 'not_checked' ? 1 : 0,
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
							status: 'completed',
							verdict,
							confidence: 'high',
							triage,
							rationale: 'Test.',
						},
					],
					credits: { charged: 1 },
				};

				const { output } = await runNode({ operation: 'getCheck', checkId: `chk_${resultValue}` }, () => payload);
				expect(output[0].result).toBe(resultValue);
				expect(output[0].passed).toBe(expectedPassed);
				expect((output[0].findings as IDataObject[])[0]).toMatchObject({ verdict, triage });
			},
		);
	});

	describe('extract returns canonical 2027-02-01 statements[] without legacy keys', () => {
		it('passes through canonical statements[] without synthesizing claims or not_a_claim', async () => {
			const payload: IDataObject = {
				status: 'ready',
				statements: [
					{ statement: 'First statement.', positions: [{ start: 0, end: 16, text: 'First statement.' }] },
					{ statement: 'Second statement.', positions: [{ start: 17, end: 34, text: 'Second statement.' }] },
				],
				language: 'en',
			};

			const { output } = await runNode(
				{ operation: 'extract', text: 'First statement. Second statement.', extractOptions: { locate: true } },
				() => payload,
			);
			expect(output[0]).toEqual(payload);
			expect(output[0]).not.toHaveProperty('claims');
			expect(output[0]).not.toHaveProperty('claim');
			expect(output[0]).not.toHaveProperty('identified_claims');
			expect(output[0]).not.toHaveProperty('candidate_claims');
			expect(output[0]).not.toHaveProperty('locations');
			expect(output[0]).not.toHaveProperty('not_a_claim');
		});
	});

	describe('usage returns canonical 2027-02-01 payload without legacy projection blocks', () => {
		it('passes through credits, costs, and extract without quota_resets_at, bonus, verify, or assess blocks', async () => {
			const payload: IDataObject = {
				plan: 'pro',
				plan_label: 'Pro',
				credits: { total: 500, used: 100, remaining: 400, extra: 50, resets_at: '2027-03-01T00:00:00Z' },
				costs: { fact: 1, citation: 1, extract: 1 },
				extract: { calls_today: 2, daily_limit: 1000, unlimited: false },
				has_webhook_secret: true,
			};

			const { output } = await runNode({ operation: 'usage' }, () => payload);
			expect(output[0]).toEqual(payload);
			expect(output[0]).not.toHaveProperty('quota_resets_at');
			expect(output[0]).not.toHaveProperty('verify');
			expect(output[0]).not.toHaveProperty('assess');
			expect(output[0].credits as IDataObject).not.toHaveProperty('bonus');
		});
	});
});

describe('Canonical API capabilities (v4, 2027-02-01)', () => {
	it('reviewDraft sends optional verifiers on POST /review and POST /review/file', async () => {
		const jsonRun = await runNode(
			{
				operation: 'reviewDraft',
				draft: 'Sample draft.',
				reviewOptions: { waitForCompletion: false, verifiers: ['citation', 'fact'] },
			},
			() => ({ review_id: 'rev_vf', status: 'queued' }),
			4,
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
			4,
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
				checkFilters: { verifier: 'fact', status: 'completed', createdAfter: '2027-02-01T00:00:00Z' },
			},
			() => ({
				items: [{ check_id: 'chk_10', verifier: 'fact', status: 'completed', result: 'clean' }],
				total: 1,
				page: 1,
				page_size: 5,
			}),
			4,
		);
		expect(checksRes.calls[0].url).toBe('/checks');
		expect(checksRes.calls[0].qs).toEqual({
			page: 1,
			page_size: 5,
			verifier: 'fact',
			status: 'completed',
			created_after: '2027-02-01T00:00:00Z',
		});
		expect(checksRes.output[0]).toMatchObject({ check_id: 'chk_10', passed: true });

		const delRes = await runNode(
			{ operation: 'deleteCheck', checkId: 'chk_10' },
			() => ({ ok: true }),
			4,
		);
		expect(delRes.calls[0].method).toBe('DELETE');
		expect(delRes.calls[0].url).toBe('/checks/chk_10');
		expect(delRes.output[0]).toEqual({ ok: true });

		const certsRes = await runNode(
			{
				operation: 'listCertificates',
				limit: 10,
				certificateFilters: { status: 'covered', reviewId: 'rev_1', checkId: 'chk_10', createdAfter: '2027-02-01T00:00:00Z' },
			},
			() => ({
				items: [{ certificate_id: 'cert_1', status: 'covered', verdict: 'Supported' }],
				total: 1,
				page: 1,
				page_size: 10,
			}),
			4,
		);
		expect(certsRes.calls[0].url).toBe('/certificates');
		expect(certsRes.calls[0].qs).toEqual({
			page: 1,
			page_size: 10,
			status: 'covered',
			review_id: 'rev_1',
			check_id: 'chk_10',
			created_after: '2027-02-01T00:00:00Z',
		});
		expect(certsRes.output[0]).toEqual({ certificate_id: 'cert_1', status: 'covered', verdict: 'Supported' });

		const certRes = await runNode(
			{ operation: 'getCertificate', certificateId: 'cert_1' },
			() => ({ certificate_id: 'cert_1', signature: 'sig_abc', verdict: 'Supported' }),
			4,
		);
		expect(certRes.calls[0].method).toBe('GET');
		expect(certRes.calls[0].url).toBe('/certificates/cert_1');
		expect(certRes.output[0]).toEqual({ certificate_id: 'cert_1', signature: 'sig_abc', verdict: 'Supported' });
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
			4,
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
				checkOptions: { suggestEdits: true, waitForCompletion: false },
			},
			() => ({ check_id: 'chk_edits', status: 'queued' }),
			4,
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
		expect(calls[0].body).not.toHaveProperty('review_id');
	});

	it('listReviews forwards optional status and created_after filters from reviewFilters', async () => {
		const { calls, output } = await runNode(
			{
				operation: 'listReviews',
				limit: 10,
				reviewFilters: { status: 'failed', createdAfter: '2027-02-01T00:00:00Z' },
			},
			() => ({
				items: [{ review_id: 'rev_fail', status: 'failed', result: null }],
				total: 1,
				page: 1,
				page_size: 10,
			}),
			4,
		);
		expect(calls[0].url).toBe('/reviews');
		expect(calls[0].qs).toEqual({
			page: 1,
			page_size: 10,
			status: 'failed',
			created_after: '2027-02-01T00:00:00Z',
		});
		expect(output[0]).toMatchObject({ review_id: 'rev_fail', passed: null });
	});

	it('continueReview calls POST /reviews/{review_id}/continue and polls GET /reviews/{review_id}?run_id=', async () => {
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
				return {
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
							verdict: 'Contradicted',
							confidence: 'high',
							rationale: 'Refuted.',
						},
					],
					credits: { charged: 2 },
				};
			},
			4,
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
			() => ({
				review_id: 'rev_r1',
				status: 'completed',
				result: 'issues_found',
				continuation: {
					run_id: 'rev_run_9',
					status: 'completed',
					progress: { total: 1, completed: 1, failed: 0, remaining: 0 },
					credits: { charged: 1 },
					failure: null,
				},
				stats: { completed: 1, failed: 0, unchecked: 0, triage: { fix: 1, review: 0, ok: 0, not_checked: 0 }, sources: 2, domains: 1 },
				warnings: [],
				unchecked: [],
				findings: [],
				credits: { charged: 1 },
			}),
			4,
		);

		expect(calls[0].url).toBe('/reviews/rev_r1');
		expect(calls[0].qs).toEqual({ triage: ['fix'], run_id: 'rev_run_9' });
		expect(calls[0].arrayFormat).toBe('repeat');
	});
});
