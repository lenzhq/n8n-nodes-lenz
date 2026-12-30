// Source-scanning ratchet for Lenz.node.ts. It needs the node's source text,
// but n8n's community-package scanner rejects fs, path and __dirname in any
// TypeScript file (eslint-disable comments do not exempt them), so
// jest.config.js reads the file and passes it in as the LENZ_NODE_SOURCE global.
import { API_VERSION, Lenz } from '../nodes/Lenz/Lenz.node';

declare const LENZ_NODE_SOURCE: string;

describe('Canonical 2027-02-01 protocol ratchet', () => {
	const src = LENZ_NODE_SOURCE;

	it('received the node source from jest.config.js', () => {
		expect(src).toContain('export class Lenz implements INodeType');
	});

	it('pins X-Lenz-API-Version to 2027-02-01 with no references to retired protocol dates', () => {
		expect(API_VERSION).toBe('2027-02-01');
		expect(src).not.toMatch(/2026-10-11|2026-08-05|2026-05-13/);
	});

	const CANONICAL_OPERATIONS = new Set([
		'reviewDraft',
		'continueReview',
		'getReview',
		'listReviews',
		'cancelReview',
		'exportReview',
		'check',
		'getCheck',
		'listChecks',
		'cancelCheck',
		'deleteCheck',
		'listCertificates',
		'getCertificate',
		'extract',
		'usage',
		'webhookSecret',
	]);

	it('never calls any deprecated API endpoint anywhere in Lenz.node.ts', () => {
		expect(src).not.toMatch(/['"`]\/assess\b/);
		expect(src).not.toMatch(/['"`]\/verify\b/);
		expect(src).not.toMatch(/['"`]\/verifications\b/);
		expect(src).not.toMatch(/['"`]\/citecheck\b/);
		expect(src).not.toMatch(/['"`]\/citechecks\b/);
		expect(src).not.toMatch(/withLegacyCitecheckPassed/);
	});

	it('never builds or sends deprecated request fields anywhere in Lenz.node.ts', () => {
		expect(src).not.toMatch(/\bescalate\b/);
		expect(src).not.toMatch(/\bmax_citations\b/);
		expect(src).not.toMatch(/\bsuggest_rewrite\b/);
		expect(src).not.toMatch(/\bsuggestRewrite\b/);
		expect(src).not.toMatch(/\ballow_without_supplied\b/);
		expect(src).not.toMatch(/\breview_index\b/);
		expect(src).not.toMatch(/body\.review_id\s*=(?!=)/);
		expect(src).not.toMatch(/view\s*:\s*['"`]issues['"`]/);
		expect(src).not.toMatch(/function reviewPolicy\b/);
	});

	it('never reads or synthesizes deprecated response fields or legacy compat shims', () => {
		expect(src).not.toMatch(/\.outcome\b/);
		expect(src).not.toMatch(/\.is_issue\b/);
		expect(src).not.toMatch(/\.summary\b/);
		expect(src).not.toMatch(/fillReviewOutputKeys/);
		expect(src).not.toMatch(/fillExtractOutputKeys/);
		expect(src).not.toMatch(/fillUsageOutputKeys/);
		expect(src).not.toMatch(/errorBodyAsNodeReads/);
		expect(src).not.toMatch(/citecheck_in_flight/);
		expect(src).not.toMatch(/use_review_cancel/);
		expect(src).not.toMatch(/\bmore_claims\b/);
		expect(src).not.toMatch(/\bnot_a_claim\b/);
		expect(src).not.toMatch(/\bquota_resets_at\b/);
		expect(src).not.toMatch(/\bidentified_claims\b/);
		expect(src).not.toMatch(/\bcandidate_claims\b/);
		expect(src).not.toMatch(/\bfailure_reason\b/);
		expect(src).not.toMatch(/\bclaim_limit_reached\b/);
		expect(src).not.toMatch(/\bcitation_limit_reached\b/);
		expect(src).not.toMatch(/\breset_in_seconds\b/);
		expect(src).not.toMatch(/\bretry_after_seconds\b/);
		expect(src).not.toMatch(/\bisPassingVerdict\b/);
	});

	it('uses only the unified 5-verdict scale with zero legacy verdict labels', () => {
		expect(src).not.toMatch(/['"`](Accurate|Mostly accurate|Mostly inaccurate|Inaccurate|No Public Record|Unsupported|No evidence|True|Mostly True|Mostly False|False|Mixed)['"`]/);
	});

	it('every operation in Lenz.node.ts is canonical (zero legacy operations remain)', () => {
		const desc = new Lenz().description;
		const opProps = desc.properties.filter((p) => p.name === 'operation');
		const seen = new Set<string>();
		for (const prop of opProps) {
			const options = (prop.options ?? []) as Array<{ value: string; description?: string }>;
			for (const opt of options) {
				expect({ op: opt.value, canonical: CANONICAL_OPERATIONS.has(opt.value) }).toEqual({
					op: opt.value,
					canonical: true,
				});
				seen.add(opt.value);
			}
		}
		expect(seen.size).toBe(CANONICAL_OPERATIONS.size);
	});
});
