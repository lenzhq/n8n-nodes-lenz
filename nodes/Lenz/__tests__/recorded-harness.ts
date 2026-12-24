// Runs one recorded response through the node and returns what the workflow
// receives: the items' json, or, for a 4xx/5xx, the error output of a node set
// to continue on fail. Shared by the frozen-output tests.
import { NodeApiError } from 'n8n-workflow';
import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';
import { Lenz } from '../Lenz.node';

/** A recorded response, with the operation and parameters that produce it. */
export interface RecordedCase {
	operation: string;
	params: Record<string, unknown>;
	status: number;
	body: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

function apiError(statusCode: number, body: Record<string, unknown>, describeFromBody = false) {
	const transport = Object.assign(new Error(`Request failed with status code ${statusCode}`), {
		statusCode,
		response: { status: statusCode, data: body },
	});
	const node = { name: 'Lenz', type: 'lenz', typeVersion: 1, position: [0, 0] } as never;
	const error = new NodeApiError(node, transport as never);
	// n8n can describe a failed request by the JSON body it got back (its
	// `detail`, a list's messages, ...): the description a user then sees.
	if (describeFromBody) {
		error.description = new NodeApiError(node, { ...body } as never, {
			httpCode: String(statusCode),
		}).description;
	}
	return error;
}

// Map recorded flat parameters from historical fixtures onto the v3 options
// collections so canonical response compatibility tests keep exercising the
// real node without needing to rewrite 100+ fixture entries.
function adaptRecordedParams(operation: string, raw: Record<string, unknown>): Record<string, unknown> {
	const params: Record<string, unknown> = { ...raw };
	if (operation === 'reviewDraft') {
		const opts: Record<string, unknown> = { ...((params.reviewOptions as Record<string, unknown>) ?? {}) };
		for (const k of ['waitForCompletion', 'visibility', 'language', 'startPage', 'endPage']) {
			if (k in params) {
				opts[k] = params[k];
				delete params[k];
			}
		}
		if (Object.keys(opts).length > 0) params.reviewOptions = opts;
	} else if (operation === 'extract') {
		const opts: Record<string, unknown> = { ...((params.extractOptions as Record<string, unknown>) ?? {}) };
		for (const k of ['focus', 'locate', 'context', 'language', 'startPage', 'endPage']) {
			if (k in params) {
				opts[k] = params[k];
				delete params[k];
			}
		}
		if (Object.keys(opts).length > 0) params.extractOptions = opts;
	} else if (operation === 'getReview') {
		const opts: Record<string, unknown> = { ...((params.getReviewOptions as Record<string, unknown>) ?? {}) };
		for (const k of ['issuesOnly', 'triage']) {
			if (k in params) {
				opts[k] = params[k];
				delete params[k];
			}
		}
		if (Object.keys(opts).length > 0) params.getReviewOptions = opts;
	}
	return params;
}

// `typeVersion`: the node version to run as (default 3). `sent` collects the
// API version header of every request the node made.
export async function runRecordedCase(
	recorded: RecordedCase,
	typeVersion = 3,
	sent: string[] = [],
	// false: run with Continue On Fail off, so a refusal throws as it does in a
	// workflow; the error's description is then the one n8n builds from the body.
	continueOnFail = true,
): Promise<IDataObject[]> {
	// A copy: the node fills its own keys into the body it is handed, and the
	// same recorded case runs at every node version.
	const c: RecordedCase = JSON.parse(JSON.stringify(recorded));
	const adaptedParams = adaptRecordedParams(c.operation, c.params);
	const failing = c.status >= 400;
	const ctx = {
		getInputData: jest.fn(() => [{ json: {} }]),
		getNodeParameter: jest.fn((name: string, _i: number, fallback?: unknown) =>
			name === 'operation' ? c.operation : name in adaptedParams ? adaptedParams[name] : fallback,
		),
		getNode: jest.fn(() => ({ name: 'Lenz', type: 'lenz', typeVersion, position: [0, 0] })),
		getExecutionId: jest.fn(() => 'exec-1'),
		continueOnFail: jest.fn(() => failing && continueOnFail),
		helpers: {
			httpRequestWithAuthentication: jest.fn(async (_credential: string, options: { headers?: IDataObject }) => {
				sent.push(String(options.headers?.['X-Lenz-API-Version']));
				if (failing) throw apiError(c.status, c.body, !continueOnFail);
				return c.body;
			}),
		},
	} as unknown as IExecuteFunctions;
	// Waits for an in-flight slot run on the real clock; jump it past the budget.
	let now = Date.now();
	const spy = jest.spyOn(Date, 'now').mockImplementation(() => (now += 120000));
	try {
		const result = await new Lenz().execute.call(ctx);
		return result[0].map((item) => item.json as IDataObject);
	} finally {
		spy.mockRestore();
	}
}

/**
 * What a workflow shows for a refusal with Continue On Fail off, or null when
 * the node handles the refusal itself and returns an item.
 */
export async function thrownBy(
	c: RecordedCase,
	typeVersion: number,
): Promise<{ message: string; description: string | null; httpCode: string | null } | null> {
	try {
		await runRecordedCase(c, typeVersion, [], false);
	} catch (error) {
		const e = error as { message: string; description?: string | null; httpCode?: string | null };
		return { message: e.message, description: e.description ?? null, httpCode: e.httpCode ?? null };
	}
	return null;
}
