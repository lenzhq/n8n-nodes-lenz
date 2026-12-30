// Canonical 2027-02-01 Lenz API responses (./api-shapes.fixtures.ts) run through
// the real node: every output key carries the expected canonical value.
import { NodeApiError, sleep } from 'n8n-workflow';
import type { IDataObject, IExecuteFunctions, IHttpRequestOptions } from 'n8n-workflow';

jest.mock('n8n-workflow', () => ({
	...jest.requireActual('n8n-workflow'),
	sleep: jest.fn(async () => {}),
}));

import { Lenz } from '../Lenz.node';
import { shapes } from './api-shapes.fixtures';

void sleep;

type Responder = (options: IHttpRequestOptions) => unknown;

function apiError(statusCode: number, body: Record<string, unknown>) {
	const transport = Object.assign(new Error(`Request failed with status code ${statusCode}`), {
		statusCode,
		response: { status: statusCode, data: body },
	});
	return new NodeApiError(
		{ name: 'Lenz', type: 'lenz', typeVersion: 4, position: [0, 0] } as never,
		transport as never,
	);
}

async function run(params: Record<string, unknown>, responder: Responder, continueOnFail = false) {
	const ctx = {
		getInputData: jest.fn(() => [{ json: {} }]),
		getNodeParameter: jest.fn((name: string, _i: number, fallback?: unknown) =>
			name in params ? params[name] : fallback,
		),
		getNode: jest.fn(() => ({ name: 'Lenz', type: 'lenz', typeVersion: 4, position: [0, 0] })),
		getExecutionId: jest.fn(() => 'exec-1'),
		continueOnFail: jest.fn(() => continueOnFail),
		helpers: {
			httpRequestWithAuthentication: jest.fn(async (_cred: string, options: IHttpRequestOptions) =>
				responder(options),
			),
		},
	} as unknown as IExecuteFunctions;
	const result = await new Lenz().execute.call(ctx);
	return result[0].map((item) => item.json as IDataObject);
}

describe('canonical 2027-02-01 API responses', () => {
	describe('Extract', () => {
		const extractBody = (status: string, statements: IDataObject[]): IDataObject => ({
			status,
			statements,
			language: 'en',
		});

		it('returns canonical no_checkable_claim status without legacy keys', async () => {
			const [json] = await run({ operation: 'extract', text: 'x' }, () =>
				extractBody('no_checkable_claim', []),
			);
			expect(json.status).toBe('no_checkable_claim');
			expect(json.statements).toEqual([]);
			expect(json).not.toHaveProperty('not_a_claim');
			expect(json).not.toHaveProperty('claims');
		});

		it('returns canonical statements[] on ready', async () => {
			const [json] = await run({ operation: 'extract', text: 'x' }, () =>
				extractBody('ready', [{ statement: 'The Earth is round.', positions: null }]),
			);
			expect(json.status).toBe('ready');
			expect(json.statements).toEqual([{ statement: 'The Earth is round.', positions: null }]);
		});
	});

	describe('refusals on the error output', () => {
		const refuse = (statusCode: number, body: unknown, params: Record<string, unknown>) =>
			run(
				params,
				() => {
					throw apiError(statusCode, body as Record<string, unknown>);
				},
				true,
			);

		it('a 429 states its wait', async () => {
			const [json] = await refuse(429, shapes.extractRateLimited, {
				operation: 'extract',
				text: 'Some text',
			});
			expect(json.status_code).toBe(429);
			expect(json.code).toBe('extract_daily_limit');
			expect(json.resets_in_seconds).toBe(900);
			expect(json.limit).toBe(1000);
		});

		it('a 503 states retry_after', async () => {
			const [json] = await refuse(503, shapes.capacity503, {
				operation: 'check',
				verifier: 'fact',
				items: { item: [{ statement: 'x' }] },
				checkOptions: { waitForCompletion: false },
			});
			expect(json.code).toBe('capacity');
			expect(json.retry_after).toBe(60);
			expect(String(json.error_message)).toContain('~60s');
		});

		it('an in-flight 429 states its wait', async () => {
			let now = Date.now();
			const spy = jest.spyOn(Date, 'now').mockImplementation(() => (now += 120000));
			try {
				const [json] = await refuse(429, shapes.reviewInFlight429, {
					operation: 'reviewDraft',
					draft: 'A draft.',
					reviewOptions: { waitForCompletion: false },
				});
				expect(json.code).toBe('review_in_flight');
				expect(json.retry_after).toBe(60);
			} finally {
				spy.mockRestore();
			}
		});

		it('a 402 carries cost and credits_remaining', async () => {
			const [json] = await refuse(402, shapes.noCredits402, {
				operation: 'check',
				verifier: 'fact',
				items: { item: [{ statement: 'x' }] },
				checkOptions: { waitForCompletion: false },
			});
			expect(json.code).toBe('no_credits');
			expect(json.cost).toBe(1);
			expect(json.credits_remaining).toBe(0);
			expect(String(json.error_message)).toContain('No remaining');
		});
	});

	describe('Review and Check', () => {
		it('hands on the canonical review body and adds passed', async () => {
			const [json] = await run({ operation: 'getReview', reviewId: 'rev_1' }, () => shapes.reviewCompletedClean);
			expect(json.status).toBe('completed');
			expect(json.result).toBe('clean');
			expect(json.passed).toBe(true);
			expect(json.review_id).toEqual(expect.any(String));
			expect(json).not.toHaveProperty('outcome');
			expect(json).not.toHaveProperty('claim_limit_reached');
			expect(json).not.toHaveProperty('citation_limit_reached');
		});

		it('hands on unified 5-verdict check findings and sets passed=false on issues_found', async () => {
			const [json] = await run(
				{ operation: 'getCheck', checkId: 'chk_scale_1' },
				() => shapes.checkCompletedWithScale,
			);
			expect(json.status).toBe('completed');
			expect(json.result).toBe('issues_found');
			expect(json.passed).toBe(false);
			expect((json.findings as IDataObject[]).map((f) => [f.verdict, f.triage])).toEqual([
				['Supported', 'ok'],
				['Partly supported', 'review'],
				['Insufficient evidence', 'review'],
				['Partly contradicted', 'fix'],
				['Contradicted', 'fix'],
			]);
		});
	});
});
