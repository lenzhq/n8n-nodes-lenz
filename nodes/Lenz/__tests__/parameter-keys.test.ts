import type { INodeProperties, INodePropertyCollection } from 'n8n-workflow';

import { Lenz } from '../Lenz.node';

describe('Lenz v3 canonical parameter schema', () => {
	const desc = new Lenz().description;
	const props = desc.properties;
	const forOperation = (op: string): INodeProperties[] =>
		props.filter((p) => ((p.displayOptions?.show?.operation as string[] | undefined) ?? []).includes(op));
	const names = (op: string) => forOperation(op).map((p) => p.name);
	const collectionKeys = (name: string) =>
		((props.find((p) => p.name === name)?.options as INodeProperties[] | undefined) ?? [])
			.map((o) => o.name)
			.sort();

	it('publishes a single clean node version 3 with OAuth default authentication', () => {
		expect(desc.version).toBe(3);
		const authProps = props.filter((p) => p.name === 'authentication');
		expect(authProps).toHaveLength(1);
		expect(authProps[0].default).toBe('oAuth2');
	});

	it('has zero non-required top-level optional fields (n8n community-node lint ratchet)', () => {
		const exemptNames = new Set(['authentication', 'resource', 'operation', 'returnAll', 'limit']);
		const exemptTypes = new Set(['collection', 'fixedCollection', 'notice']);
		const violations = props
			.filter((p) => !exemptNames.has(p.name) && !exemptTypes.has(p.type) && p.required !== true)
			.map((p) => p.name);
		expect(violations).toEqual([]);
	});

	it.each([
		['reviewDraft', ['inputSource', 'binaryPropertyName', 'draft', 'reviewOptions', 'additionalFields']],
		['continueReview', ['reviewId', 'continueOptions']],
		['getReview', ['reviewId', 'getReviewOptions']],
		['listReviews', ['returnAll', 'limit', 'reviewFilters']],
		['cancelReview', ['reviewId']],
		['exportReview', ['reviewId', 'exportFormat', 'binaryPropertyName']],
		['check', ['verifier', 'items', 'checkOptions', 'additionalFields']],
		['getCheck', ['checkId']],
		['listChecks', ['returnAll', 'limit', 'checkFilters']],
		['cancelCheck', ['checkId']],
		['deleteCheck', ['checkId']],
		['extract', ['inputSource', 'binaryPropertyName', 'text', 'extractOptions']],
		['listCertificates', ['returnAll', 'limit', 'certificateFilters']],
		['getCertificate', ['certificateId']],
	])('%s exposes its canonical top-level keys', (op, keys) => {
		expect(names(op)).toEqual(expect.arrayContaining(keys));
	});

	it('nests optional settings cleanly in operation collections with Max Wait default 600', () => {
		expect(collectionKeys('checkOptions')).toEqual([
			'context',
			'excludeSources',
			'language',
			'maxWaitSeconds',
			'reviewId',
			'suggestRewrite',
			'visibility',
			'waitForCompletion',
			'webhookUrl',
		]);
		expect(collectionKeys('reviewOptions')).toEqual([
			'context',
			'endPage',
			'excludeSources',
			'language',
			'maxChecks',
			'maxWaitSeconds',
			'startPage',
			'suggestEdits',
			'verifiers',
			'visibility',
			'waitForCompletion',
			'webhookUrl',
		]);
		expect(collectionKeys('continueOptions')).toEqual([
			'itemIds',
			'maxChecks',
			'maxWaitSeconds',
			'verifiers',
			'waitForCompletion',
		]);
		expect(collectionKeys('extractOptions')).toEqual([
			'context',
			'endPage',
			'focus',
			'language',
			'locate',
			'startPage',
		]);
		expect(collectionKeys('getReviewOptions')).toEqual(['issuesOnly', 'runId', 'triage']);
		expect(collectionKeys('reviewFilters')).toEqual(['createdAfter', 'status']);
		expect(collectionKeys('checkFilters')).toEqual(['createdAfter', 'reviewId', 'status', 'verifier']);
		expect(collectionKeys('certificateFilters')).toEqual([
			'checkId',
			'createdAfter',
			'reviewId',
			'status',
		]);

		for (const name of ['reviewOptions', 'continueOptions', 'checkOptions']) {
			const wait = (props.find((p) => p.name === name)?.options as INodeProperties[]).find(
				(o) => o.name === 'maxWaitSeconds',
			);
			expect(wait?.default).toBe(600);
		}
	});

	it('supplied_sources is available under additionalFields on reviewDraft and check', () => {
		const additional = props.find((p) => p.name === 'additionalFields');
		expect(additional?.type).toBe('collection');
		const ops = (additional?.displayOptions?.show?.operation as string[] | undefined) ?? [];
		expect(ops.sort()).toEqual(['check', 'reviewDraft']);

		const options = additional?.options as INodeProperties[];
		const supplied = options.find((o) => o.name === 'supplied_sources');
		expect(supplied?.type).toBe('fixedCollection');
		const sourceCollection = (supplied?.options as INodePropertyCollection[])[0];
		const fieldNames = sourceCollection.values.map((v) => v.name).sort();
		expect(fieldNames).toEqual(['cite', 'doi', 'published_date', 'text', 'title', 'url']);
	});

	it('check exposes fact and citation verifiers, omits depth, and preserves backwards-compat review_index + reviewId keys', () => {
		const checkProps = forOperation('check');
		const verifierProp = checkProps.find((p) => p.name === 'verifier');
		const verifierValues = ((verifierProp?.options as Array<{ value: string }>) ?? []).map((o) => o.value);
		expect(verifierValues).toEqual(['citation', 'fact']);
		expect(checkProps.some((p) => p.name === 'depth')).toBe(false);
		expect(checkProps.some((p) => p.name === 'citationIndexes')).toBe(false);
		const itemsProp = checkProps.find((p) => p.name === 'items');
		const itemFieldNames = ((itemsProp?.options as INodePropertyCollection[])[0]?.values ?? []).map(
			(v) => v.name,
		);
		expect(itemFieldNames).toContain('review_index');
	});

	it('reviewOptions and extractOptions use root-relative displayOptions for inputSource and verifier', () => {
		const reviewOpts = props.find((p) => p.name === 'reviewOptions')?.options as INodeProperties[];
		expect(reviewOpts.find((o) => o.name === 'context')?.displayOptions).toEqual({
			hide: { '/inputSource': ['binary'] },
		});
		expect(reviewOpts.find((o) => o.name === 'startPage')?.displayOptions).toEqual({
			show: { '/inputSource': ['binary'] },
		});
		expect(reviewOpts.find((o) => o.name === 'endPage')?.displayOptions).toEqual({
			show: { '/inputSource': ['binary'] },
		});
		expect(reviewOpts.find((o) => o.name === 'excludeSources')?.displayOptions).toBeUndefined();

		const extractOpts = props.find((p) => p.name === 'extractOptions')?.options as INodeProperties[];
		expect(extractOpts.find((o) => o.name === 'context')?.displayOptions).toEqual({
			hide: { '/inputSource': ['binary'] },
		});
		expect(extractOpts.find((o) => o.name === 'startPage')?.displayOptions).toEqual({
			show: { '/inputSource': ['binary'] },
		});

		const checkOpts = props.find((p) => p.name === 'checkOptions')?.options as INodeProperties[];
		expect(checkOpts.find((o) => o.name === 'context')?.displayOptions).toEqual({
			hide: { '/verifier': ['citation'] },
		});
		expect(checkOpts.find((o) => o.name === 'excludeSources')?.displayOptions).toEqual({
			show: { '/verifier': ['fact'] },
		});
	});
});
