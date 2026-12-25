#!/usr/bin/env node
/**
 * Generates the "node facts" half of the Lenz workflow-building prompt from the
 * node itself, so the prompt cannot drift away from the code.
 *
 * The prompt tells an agent how to emit an n8n workflow JSON that a user pastes
 * onto their canvas. That JSON must name the node type, typeVersion, resource
 * and operation values, and parameter names *exactly* — a wrong string pastes
 * as a broken node, and the user has no way to tell which string was wrong.
 * Hand-maintaining that list is how docs rot; this reads it from the built node
 * description instead.
 *
 * Judgment (when to use Review vs Extract + Check, where the check belongs, how
 * to wire the branches) stays hand-written in the template — it is the part that
 * does not change when a parameter is renamed.
 *
 *   node scripts/generate-workflow-prompt.mjs           # write the prompt
 *   node scripts/generate-workflow-prompt.mjs --check   # fail if stale (CI)
 */
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const TEMPLATE = resolve(root, 'scripts/workflow-prompt.template.md');
const OUTPUT = resolve(root, 'docs/n8n-workflow-prompt.md');
const BEGIN = '<!-- BEGIN GENERATED: node-facts -->';
const END = '<!-- END GENERATED -->';

const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
let Lenz;
try {
	({ Lenz } = require(resolve(root, 'dist/nodes/Lenz/Lenz.node.js')));
} catch {
	console.error('Could not load dist/nodes/Lenz/Lenz.node.js — run `npm run build` first.');
	process.exit(1);
}

const description = new Lenz().description;
const properties = description.properties;

// New workflows always get the highest node version, so the prompt describes
// the node's current `typeVersion`.
const versions = Array.isArray(description.version) ? description.version : [description.version];
const typeVersion = Math.max(...versions);
const nodeType = `${pkg.name}.${description.name}`;
// The credential a node at `typeVersion` asks for when its workflow JSON sets
// no `authentication`: the default of the authentication copy shown at that
// version, mapped through the credentials' displayOptions. Taking the first
// credential named the API-key one while a new node defaults to OAuth.
const authCopy = properties.find(
	(p) =>
		p.name === 'authentication' &&
		(p.displayOptions?.show?.['@version'] === undefined ||
			p.displayOptions.show['@version'].includes(typeVersion)),
);
const credentialFor = (value) =>
	(description.credentials ?? []).find((c) => (c.displayOptions?.show?.authentication ?? []).includes(value))
		?.name ?? '';
const defaultAuthentication = authCopy?.default ?? '';
const credentialName = authCopy ? credentialFor(defaultAuthentication) : (description.credentials ?? [])[0]?.name ?? '';
const otherAuthentication = authCopy?.options?.find((o) => o.value !== defaultAuthentication);

const show = (p) => p.displayOptions?.show ?? {};
const isResourceScoped = (p) => Array.isArray(show(p).resource);

// Whether a parameter copy is shown on a node at `typeVersion`. Some keys have
// one copy per version range (Language is free text before 1.4 and a dropdown
// from 1.4), and the prompt describes only what a new node shows.
const CND = {
	eq: (v, t) => v === t,
	lt: (v, t) => v < t,
	lte: (v, t) => v <= t,
	gt: (v, t) => v > t,
	gte: (v, t) => v >= t,
};
const shownAtTypeVersion = (p) => {
	const conditions = show(p)['@version'];
	if (conditions === undefined) return true;
	return conditions.some((c) => {
		if (typeof c === 'number') return c === typeVersion;
		return Object.entries(c._cnd).every(([op, target]) => {
			if (!CND[op]) throw new Error(`Unhandled @version condition on ${p.name}: ${JSON.stringify(c)}`);
			return CND[op](typeVersion, target);
		});
	});
};

const resourceProp = properties.find((p) => p.name === 'resource' && shownAtTypeVersion(p));
const operationProps = properties.filter(
	(p) => p.name === 'operation' && isResourceScoped(p) && shownAtTypeVersion(p),
);

/** Parameters a given operation actually shows, in the order the node lists them. */
function parametersFor(operationValue) {
	return properties
		.filter((p) => p.name !== 'resource' && p.name !== 'operation')
		.filter((p) => (show(p).operation ?? []).includes(operationValue))
		.filter(shownAtTypeVersion)
		.map((p) => ({
			name: p.name,
			type: p.type,
			required: p.required === true,
			default: p.default,
			showInputSource: show(p).inputSource,
			hideInputSource: p.displayOptions?.hide?.inputSource,
			children:
				p.type === 'collection' && Array.isArray(p.options)
					? p.options.map((child) => ({
							name: child.name,
							showInputSource: child.displayOptions?.show?.['/inputSource'],
							hideInputSource: child.displayOptions?.hide?.['/inputSource'],
							showVerifier: child.displayOptions?.show?.['/verifier'],
							hideVerifier: child.displayOptions?.hide?.['/verifier'],
						}))
					: [],
		}));
}

const lines = [];
lines.push('| Field | Value |');
lines.push('|---|---|');
lines.push(`| Node type | \`${nodeType}\` |`);
lines.push(`| \`typeVersion\` | \`${typeVersion}\` |`);
lines.push(`| Credential type | \`${credentialName}\` — **omit the \`credentials\` block entirely** (see rules) |`);
if (otherAuthentication) {
	lines.push(
		`| \`authentication\` | Omit it: the node defaults to \`${defaultAuthentication}\` (\`${credentialName}\`). Set \`"${otherAuthentication.value}"\` only if asked to use \`${credentialFor(otherAuthentication.value)}\` |`,
	);
}
lines.push(`| Inputs / outputs | ${description.inputs.length} main in, ${description.outputs.length} main out |`);
lines.push('');
// Deliberately no version here. `prompt:check` compares this block byte-for-
// byte and runs in CI, while `npm run release` bumps package.json, commits and
// pushes without ever calling `prompt:build` — so embedding the version made
// every release commit fail CI over a doc that was not stale about the node at
// all. Nothing in the prompt depends on the package version: what the agent
// needs is the node's `typeVersion`, which is in the table above and is a fact
// about the node rather than an artifact of releasing it. If you want to know
// which release a given doc came from, git knows.
lines.push(`Generated from \`${pkg.name}\`. Do not hand-edit.`);
lines.push('');

for (const opProp of operationProps) {
	const resourceValue = show(opProp).resource[0];
	const resourceLabel =
		resourceProp.options.find((o) => o.value === resourceValue)?.name ?? resourceValue;

	lines.push(`### \`resource: "${resourceValue}"\` — ${resourceLabel}`);
	lines.push('');
	lines.push('| `operation` | What it does | Parameters |');
	lines.push('|---|---|---|');

	for (const op of opProp.options) {
		const params = parametersFor(op.value);
		const rendered = params.length
			? params
					.map((p) => {
						const req = p.required ? '**\\***' : '';
						if (Array.isArray(p.showInputSource) && p.showInputSource.includes('binary')) {
							return `\`${p.name}\`${req} *(when \`inputSource: "binary"\`)*`;
						}
						if (Array.isArray(p.hideInputSource) && p.hideInputSource.includes('binary')) {
							return `\`${p.name}\`${req} *(when \`inputSource: "text"\`)*`;
						}
						if (p.children.length > 0) {
							const childList = p.children
								.map((c) => {
									if (Array.isArray(c.showInputSource) && c.showInputSource.includes('binary')) {
										return `\`${c.name}\` *(binary only)*`;
									}
									if (Array.isArray(c.hideInputSource) && c.hideInputSource.includes('binary')) {
										return `\`${c.name}\` *(text only)*`;
									}
									if (Array.isArray(c.showVerifier) && c.showVerifier.length > 0) {
										return `\`${c.name}\` *(${c.showVerifier.join('/')} only)*`;
									}
									if (Array.isArray(c.hideVerifier) && c.hideVerifier.length > 0) {
										const verifierProp = properties.find(
											(prop) =>
												prop.name === 'verifier' &&
												(show(prop).operation ?? []).includes(op.value) &&
												shownAtTypeVersion(prop),
										);
										const visibleVerifiers = (verifierProp?.options ?? [])
											.map((o) => o.value)
											.filter((v) => !c.hideVerifier.includes(v));
										if (visibleVerifiers.length > 0) {
											return `\`${c.name}\` *(${visibleVerifiers.join('/')} only)*`;
										}
									}
									return `\`${c.name}\``;
								})
								.join(', ');
							return `\`${p.name}\` (${childList})`;
						}
						return `\`${p.name}\`${req}`;
					})
					.join(', ')
			: '—';
		const what = (op.description ?? op.action ?? op.name).replace(/\s+/g, ' ').trim();
		lines.push(`| \`${op.value}\` | ${what} | ${rendered} |`);
	}
	lines.push('');
}

lines.push('`*` = required. Parameters not listed for an operation are not shown by the node and');
lines.push('must not appear in the workflow JSON for it.');

// The `language` values a new node accepts, read from the dropdown shown at
// `typeVersion` (whether top-level or inside an Options collection), so the
// prompt cannot name a code the node would flag.
const languageProps = properties.filter(shownAtTypeVersion).flatMap((p) => {
	if (p.name === 'language' && p.type === 'options') return [p];
	if (p.type === 'collection' && Array.isArray(p.options)) {
		return p.options.filter((c) => c.name === 'language' && c.type === 'options');
	}
	return [];
});
const languageCodes = [
	...new Set(
		languageProps
			.flatMap((p) => p.options.map((o) => o.value))
			.filter((v) => v !== '' && v !== 'auto'),
	),
].sort();
if (languageCodes.length > 0) {
	lines.push('');
	lines.push(
		`\`language\` codes (lowercase, exactly as listed): ${languageCodes.map((c) => `\`${c}\``).join(', ')}.`,
	);
}

const generated = lines.join('\n');
const template = readFileSync(TEMPLATE, 'utf8');
if (!template.includes(BEGIN) || !template.includes(END)) {
	console.error(`Template is missing the ${BEGIN} / ${END} markers.`);
	process.exit(1);
}

const next =
	template.slice(0, template.indexOf(BEGIN) + BEGIN.length) +
	'\n\n' +
	generated +
	'\n\n' +
	template.slice(template.indexOf(END));

if (process.argv.includes('--check')) {
	let current = '';
	try {
		current = readFileSync(OUTPUT, 'utf8');
	} catch {
		console.error(`${OUTPUT} does not exist. Run: npm run prompt:build`);
		process.exit(1);
	}
	if (current !== next) {
		console.error(
			'docs/n8n-workflow-prompt.md is out of date with the node.\nRun: npm run prompt:build',
		);
		process.exit(1);
	}
	console.log('Workflow prompt is up to date with the node.');
	process.exit(0);
}

writeFileSync(OUTPUT, next);
console.log(`Wrote ${OUTPUT} from ${pkg.name}@${pkg.version}`);
