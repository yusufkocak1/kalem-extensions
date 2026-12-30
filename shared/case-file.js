/**
 * Test cases as a file for someone else, and a file as a patch to the test cases one has: what differs,
 * who changed it since the two were last the same, and each change on its own. Pure.
 */

import { linksOf } from "./suite-links.js";

export const FORMAT = "kalem-test-cases";
const VERSION = 1;
const REFERENCE = /\$\{|\{\{/;
const SECRET_NAME = /pass(word|wd|phrase)?$|parola|[sş]ifre|secret|token$|api[-_]?key|authorization|cookie|credential/iu;
const SECRET_AUTH = ["password", "token", "value"];
const WSSE_PASSWORD = /(<(?:[\w.-]+:)?Password(?:\s[^>]*)?>)([^<]*)(<\/(?:[\w.-]+:)?Password>)/g;
const URL_PASSWORD = /^(\w+:\/\/[^/?#:@]*:)([^/?#@]*)(@)/;
const URL_VALUE = /([?&])([^=&#]+)=([^&#]*)/g;

const list = (value) => (Array.isArray(value) ? value.filter((each) => each !== null && typeof each === "object") : []);
const isSecret = (value) => typeof value === "string" && value !== "" && !REFERENCE.test(value);

// --- Secrets -----------------------------------------------------------------------------

/** Runs `blank(value)` over each password, token and key written in a value of a test case. */
const rowsWithout = (rows, blank) => list(rows).map((row) => (SECRET_NAME.test(row.key ?? "") && isSecret(row.value) ? { ...row, value: blank(row.value) } : row));
const urlWithout = (url, blank) =>
	String(url ?? "")
		.replace(URL_PASSWORD, (all, before, value, after) => (isSecret(value) ? before + blank(value) + after : all))
		.replace(URL_VALUE, (all, mark, key, value) => (SECRET_NAME.test(key) && isSecret(value) ? `${mark}${key}=${blank(value)}` : all));
const WITHOUT = {
	headers: rowsWithout,
	properties: rowsWithout,
	url: urlWithout,
	endpoint: urlWithout,
	envelope: (text, blank) => String(text ?? "").replace(WSSE_PASSWORD, (all, open, value, close) => (isSecret(value) ? open + blank(value) + close : all)),
	auth: (auth, blank) =>
		auth === null || typeof auth !== "object" ? auth : Object.fromEntries(Object.entries(auth).map(([key, value]) => [key, SECRET_AUTH.includes(key) && isSecret(value) ? blank(value) : value])),
	body: (body, blank) => (body === null || typeof body !== "object" ? body : { ...body, form: rowsWithout(body.form, blank) }),
};
const without = (item, blank) => Object.fromEntries(Object.entries(item).map(([key, value]) => [key, WITHOUT[key] ? WITHOUT[key](value, blank) : value]));
const caseWithout = (testCase, blank) => ({ ...without(testCase, blank), steps: list(testCase.steps).map((step) => without(step, blank)) });
const EMPTY = () => "";

/** A part of a test case as it may be shown: its passwords and tokens left out. */
export function shown(part, value) {
	if (value === undefined || value === null) return value;
	if (part === "property" || part === "suiteProperty") return rowsWithout([value], EMPTY)[0];
	if (part === "step") return without(value, EMPTY);
	return WITHOUT[part] && part !== "auth" ? WITHOUT[part](value, EMPTY) : value;
}

/** The passwords left out of `incoming` are the ones `mine` has there. */
function refill(key, incoming, mine) {
	if (key === "auth") {
		if (incoming?.type !== mine?.type) return incoming;
		return Object.fromEntries(Object.entries(incoming).map(([name, value]) => [name, SECRET_AUTH.includes(name) && value === "" ? (mine[name] ?? "") : value]));
	}
	const rows = (theirs, own) =>
		list(theirs).map((row) => (row.value === "" && SECRET_NAME.test(row.key) ? { ...row, value: list(own).find((each) => each.key === row.key)?.value ?? "" } : row));
	if (key === "headers" || key === "properties") return rows(incoming, mine);
	if (key === "body") return { ...incoming, form: rows(incoming?.form, mine?.form) };
	if (key === "envelope") {
		const own = [...String(mine ?? "").matchAll(WSSE_PASSWORD)].map((each) => each[2]);
		return String(incoming).replace(WSSE_PASSWORD, (all, open, value, close) => (value === "" ? open + (own.shift() ?? "") + close : all));
	}
	if (key === "url" || key === "endpoint") {
		const own = new Map([...String(mine ?? "").matchAll(URL_VALUE)].map((each) => [each[2], each[3]]));
		const password = URL_PASSWORD.exec(String(mine ?? ""))?.[2] ?? "";
		return String(incoming)
			.replace(URL_PASSWORD, (all, before, value, after) => (value === "" ? before + password + after : all))
			.replace(URL_VALUE, (all, mark, name, value) => (value === "" && SECRET_NAME.test(name) ? `${mark}${name}=${own.get(name) ?? ""}` : all));
	}
	return incoming;
}

// --- The file ----------------------------------------------------------------------------

const bare = ({ base: _base, ...testCase }) => testCase;
const snapshot = (testCase, properties) => ({ ...caseWithout(bare(testCase), EMPTY), suiteProperties: rowsWithout(properties, EMPTY) });

/** The text of a file with test cases of a suite, and how many passwords and tokens it leaves out. */
export function writeCases(client, suite, cases, { secrets = false } = {}) {
	let hidden = 0;
	const blank = (value) => {
		if (secrets) return value;
		hidden += 1;
		return "";
	};
	const file = {
		format: FORMAT,
		version: VERSION,
		client,
		secrets,
		suite: { id: suite.id, name: suite.name, properties: rowsWithout(suite.properties, blank) },
		cases: cases.map((each) => caseWithout(bare(each), blank)),
		bases: Object.fromEntries(cases.filter((each) => each.base).map((each) => [each.id, each.base])),
	};
	return { text: `${JSON.stringify(file, null, 2)}\n`, hidden };
}

export const isCaseFile = (text) => /^\uFEFF?\s*\{\s*"format"\s*:\s*"kalem-test-cases"/.test(String(text ?? "").slice(0, 200));

const text = (value) => (typeof value === "string" ? value : value === undefined || value === null ? "" : String(value));
const rowsOf = (rows) => list(rows).map((row) => ({ key: text(row.key), value: text(row.value), on: row.on !== false }));

function cleanCase(source, { stepTypes, assertionTypes }) {
	const testCase = { ...bare(source), id: text(source.id), name: text(source.name) || "TestCase", properties: rowsOf(source.properties) };
	const links = linksOf(source.links);
	if (links.length > 0) testCase.links = links;
	else delete testCase.links;
	testCase.steps = list(source.steps)
		.filter((step) => stepTypes.includes(step.type) && text(step.id) !== "")
		.map((step) => {
			const clean = { ...step, id: text(step.id), name: text(step.name) || step.type };
			if (step.type === "transfer") clean.transfers = list(step.transfers).map((each) => ({ ...each, id: text(each.id) }));
			if (step.type === "groovy") clean.script = text(step.script);
			if (step.type === "request") {
				clean.headers = rowsOf(step.headers);
				clean.assertions = list(step.assertions)
					.filter((each) => assertionTypes.includes(each.type))
					.map((each) => ({ ...each, id: text(each.id) }));
				for (const key of ["url", "endpoint", "method", "action", "envelope", "version"]) if (key in step) clean[key] = text(step[key]);
			}
			return clean;
		});
	return testCase;
}

/** What a file holds. Throws what is wrong with it, in words. */
export function readCases(source, client, types) {
	let file;
	try {
		file = JSON.parse(String(source).replace(/^\uFEFF/, ""));
	} catch {
		throw new Error("The file is not whole: it cannot be read.");
	}
	if (file?.format !== FORMAT) throw new Error("This is not a file of test cases from Kalem.");
	if (file.version > VERSION) throw new Error("The file is from a newer version of the extension: update it first.");
	if (file.client !== client) throw new Error(file.client === "soap" ? "The file is from the SOAP client: open it there." : "The file is from the REST client: open it there.");
	const cases = list(file.cases).map((each) => cleanCase(each, types)).filter((each) => each.id !== "");
	if (cases.length === 0) throw new Error("There is no test case in the file.");
	const bases = new Map(
		Object.entries(file.bases ?? {})
			.filter(([, base]) => base !== null && typeof base === "object")
			.map(([id, base]) => [id, { ...cleanCase(base, types), suiteProperties: rowsOf(base.suiteProperties) }]),
	);
	return {
		secrets: file.secrets === true,
		suite: { id: text(file.suite?.id), name: text(file.suite?.name) || "TestSuite", properties: rowsOf(file.suite?.properties) },
		cases,
		bases,
	};
}

// --- Pairing -----------------------------------------------------------------------------

/** Which of `mine` each of `theirs` is: by id, else the first left that `alike` says. */
function pair(theirs, mine, alike) {
	const found = new Map();
	const left = new Set(mine);
	const take = (each, own) => {
		if (own === undefined) return;
		found.set(each.id, own.id);
		left.delete(own);
	};
	for (const each of theirs) take(each, mine.find((own) => own.id === each.id));
	for (const each of theirs) if (!found.has(each.id)) take(each, [...left].find((own) => !theirs.some((other) => other.id === own.id) && alike(each, own)));
	return found;
}

/** The ids of the file's steps, assertions and transfers as the ones here have them, for test cases made apart. */
function idsOf(incoming, mine) {
	const steps = pair(incoming.steps, mine.steps, (a, b) => a.type === b.type && a.name === b.name);
	const parts = new Map();
	for (const step of incoming.steps) {
		const own = mine.steps.find((each) => each.id === steps.get(step.id));
		if (!own || own.id === step.id) continue;
		for (const [from, to] of pair(step.assertions ?? [], own.assertions ?? [], (a, b) => a.type === b.type)) parts.set(from, to);
		for (const [from, to] of pair(step.transfers ?? [], own.transfers ?? [], (a, b) => a.property === b.property && a.target === b.target)) parts.set(from, to);
	}
	return { steps, parts };
}
function withIds(testCase, { steps, parts }) {
	const step = (id) => steps.get(id) ?? id;
	const part = (each) => ({ ...each, id: parts.get(each.id) ?? each.id });
	return {
		...testCase,
		steps: testCase.steps.map((each) => ({
			...each,
			id: step(each.id),
			...(each.assertions ? { assertions: each.assertions.map(part) } : {}),
			...(each.transfers
				? { transfers: each.transfers.map((one) => ({ ...part(one), source: step(one.source), ...(one.targetStep ? { targetStep: step(one.targetStep) } : {}) })) }
				: {}),
		})),
	};
}

/** The test case with ids of its own, as a new one beside those here. */
export function withNewIds(testCase, newId) {
	const parts = testCase.steps.flatMap((step) => [...(step.assertions ?? []), ...(step.transfers ?? [])]);
	const fresh = (items) => new Map(items.map((each) => [each.id, newId()]));
	return { ...withIds(testCase, { steps: fresh(testCase.steps), parts: fresh(parts) }), id: newId() };
}

// --- Changes -----------------------------------------------------------------------------

/** A value as a text that is the same for what means the same: an absent field is an empty one. */
export function canon(value) {
	const tidy = (each, key) => {
		if (each === undefined || each === null || each === "" || (each === false && key !== "on") || (each === true && key === "on")) return undefined;
		if (Array.isArray(each)) return each.length === 0 ? undefined : each.map((one) => tidy(one) ?? null);
		if (typeof each !== "object") return String(each);
		if (key === "auth" && (each.type ?? "none") === "none") return undefined;
		const entries = Object.keys(each)
			.sort()
			.map((name) => [name, tidy(each[name], name)])
			.filter(([name, one]) => one !== undefined && name !== "id" && !(name === "mode" && one === "none"));
		return entries.length === 0 ? undefined : Object.fromEntries(entries);
	};
	return JSON.stringify(tidy(value.value, value.key)) ?? "";
}
const APART = new Set(["id", "type", "assertions", "transfers", "steps", "properties", "suiteProperties", "propertySteps", "base", "project"]);
const fieldsOf = (...items) => [...new Set(items.flatMap((each) => Object.keys(each ?? {})))].filter((key) => !APART.has(key) && key !== "__proto__");
const withDefaults = (testCase) => ({ ...testCase, stopOnFailure: testCase.stopOnFailure === false ? "no" : "yes" });

/**
 * The changes that make `mine` what the file has. Each is
 * `{ id, kind: "change" | "add" | "remove" | "order", part, step, name, from, to, state, apply(testCase, suite) }`, where `state` is
 * "take" (changed there only, or nothing is known of it), "yours" (changed here only) or "both".
 */
export function compareCases(file, incomingCase, suite, mine) {
	const ids = idsOf(incomingCase, mine);
	const incoming = withIds(incomingCase, ids);
	const sent = file.bases.get(incomingCase.id);
	const bases = [sent && withIds(sent, ids), mine.base].filter(Boolean);
	const [first] = bases;
	const known = mine.base ?? first;
	const strip = file.secrets ? (key, value) => value : (key, value) => (WITHOUT[key] ? WITHOUT[key](value, EMPTY) : value);
	const same = (key, a, b) => canon({ key, value: strip(key, a) }) === canon({ key, value: strip(key, b) });
	const open = (key, value) => canon({ key, value: WITHOUT[key] ? WITHOUT[key](value, EMPTY) : value });
	/** Who changed a value: `read` takes it from a test case. */
	const stateOf = (key, theirs, own, read) => {
		if (first === undefined) return "take";
		const was = open(key, read(first));
		if (open(key, theirs) === was) return open(key, own) === was ? "take" : "yours";
		if (open(key, own) === was || (mine.base && open(key, own) === open(key, read(mine.base)))) return "take";
		return "both";
	};
	const changes = [];
	const add = (change) => changes.push({ id: `c${changes.length}`, ...change });
	const stepIn = (testCase, id) => testCase?.steps.find((each) => each.id === id);

	/** Rows, assertions and transfers: each one on its own. `at(testCase, suite)` is the list. */
	const compareItems = ({ part, step, key, theirs, own, nameOf, at, was }) => {
		const find = (items, one) => list(items).find((each) => each[key] === one[key]);
		for (const each of theirs) {
			const have = find(own, each);
			const about = { part, step, name: nameOf(each) };
			const wrapped = (value) => (value === undefined ? undefined : part === "property" || part === "suiteProperty" ? { value: rowsWithout([value], file.secrets ? (one) => one : EMPTY)[0] } : { value });
			if (!have) {
				add({ ...about, kind: "add", to: each, state: known && find(was(known), each) ? "yours" : "take", apply: (testCase, target) => at(testCase, target)?.push(structuredClone(each)) });
			} else if (canon({ value: wrapped(each) }) !== canon({ value: wrapped(have) }))
				add({
					...about,
					kind: "change",
					from: have,
					to: each,
					state: stateOf("properties", [each], [have], (one) => [find(was(one), each)].filter(Boolean)),
					apply: (testCase, target) => {
						const items = at(testCase, target);
						const index = items?.findIndex((one) => one[key] === each[key]) ?? -1;
						if (index >= 0) items[index] = part === "property" || part === "suiteProperty" ? refill("properties", [structuredClone(each)], [items[index]])[0] : structuredClone(each);
					},
				});
		}
		if (part === "suiteProperty") return;
		for (const each of own) {
			if (find(theirs, each)) continue;
			const before = first && find(was(first), each);
			add({
				part,
				step,
				name: nameOf(each),
				kind: "remove",
				from: each,
				state: !before ? "yours" : canon({ value: before }) === canon({ value: each }) ? "take" : "both",
				apply: (testCase, target) => {
					const items = at(testCase, target);
					const index = items?.findIndex((one) => one[key] === each[key]) ?? -1;
					if (index >= 0) items.splice(index, 1);
				},
			});
		}
	};
	const compareFields = (theirs, own, read, step) => {
		for (const key of fieldsOf(theirs, own)) {
			if (same(key, theirs[key], own[key])) continue;
			add({
				kind: "change",
				part: key,
				step: step?.name,
				name: "",
				from: own[key],
				to: theirs[key],
				state: stateOf(key, theirs[key], own[key], (testCase) => read(testCase)?.[key]),
				apply: (testCase) => {
					const target = step ? stepIn(testCase, step.id) : testCase;
					if (!target) return;
					if (key === "stopOnFailure") target.stopOnFailure = theirs.stopOnFailure !== "no";
					else if (theirs[key] === undefined) delete target[key];
					else target[key] = file.secrets ? structuredClone(theirs[key]) : refill(key, structuredClone(theirs[key]), target[key]);
				},
			});
		}
	};

	compareFields(withDefaults(incoming), withDefaults(mine), withDefaults);
	const rows = { key: "key", nameOf: (row) => row.key };
	compareItems({ ...rows, part: "suiteProperty", theirs: file.suite.properties, own: list(suite.properties), at: (_testCase, target) => target.properties, was: (one) => one.suiteProperties });
	compareItems({ ...rows, part: "property", theirs: incoming.properties, own: list(mine.properties), at: (testCase) => testCase.properties, was: (one) => one.properties });

	incoming.steps.forEach((step, index) => {
		const own = stepIn(mine, step.id);
		if (!own) {
			add({
				kind: "add",
				part: "step",
				step: step.name,
				name: step.name,
				to: step,
				state: known && stepIn(known, step.id) ? "yours" : "take",
				apply: (testCase) => {
					const before = incoming.steps.slice(0, index).findLast((each) => stepIn(testCase, each.id));
					testCase.steps.splice(before ? testCase.steps.findIndex((each) => each.id === before.id) + 1 : 0, 0, structuredClone(step));
				},
			});
			return;
		}
		compareFields(step, own, (testCase) => stepIn(testCase, step.id), own);
		for (const [part, field] of [["assertion", "assertions"], ["transfer", "transfers"]])
			compareItems({
				part,
				step: own.name,
				key: "id",
				theirs: list(step[field]),
				own: list(own[field]),
				nameOf: () => "",
				at: (testCase) => {
					const target = stepIn(testCase, step.id);
					if (target && !Array.isArray(target[field])) target[field] = [];
					return target?.[field];
				},
				was: (testCase) => stepIn(testCase, step.id)?.[field],
			});
	});
	for (const own of mine.steps) {
		if (stepIn(incoming, own.id)) continue;
		const before = stepIn(first, own.id);
		add({
			kind: "remove",
			part: "step",
			step: own.name,
			name: own.name,
			from: own,
			state: !before ? "yours" : canon({ value: caseWithout({ steps: [before] }, EMPTY) }) === canon({ value: caseWithout({ steps: [own] }, EMPTY) }) ? "take" : "both",
			apply: (testCase) => {
				testCase.steps = testCase.steps.filter((each) => each.id !== own.id);
			},
		});
	}
	const orderIn = (testCase, other) => testCase.steps.filter((each) => stepIn(other, each.id)).map((each) => each.id);
	const theirOrder = orderIn(incoming, mine);
	const ownOrder = orderIn(mine, incoming);
	if (theirOrder.join() !== ownOrder.join()) {
		const names = (order) => order.map((id) => stepIn(mine, id).name);
		const was = first && orderIn(first, mine).filter((id) => stepIn(incoming, id)).join();
		add({
			kind: "order",
			part: "order",
			name: "",
			from: names(ownOrder),
			to: names(theirOrder),
			state: was === undefined || was === ownOrder.join() ? "take" : was === theirOrder.join() ? "yours" : "both",
			apply: (testCase) => {
				const place = new Map(incoming.steps.map((each, index) => [each.id, index]));
				let last = -1;
				const keyed = testCase.steps.map((step) => ({ step, at: (last = place.get(step.id) ?? last) }));
				testCase.steps = keyed.sort((a, b) => a.at - b.at).map((each) => each.step);
			},
		});
	}
	return { incoming, changes };
}

/** The test case with the chosen changes made; the file's is remembered, for the next time. */
export function patchCase(file, { incoming, changes }, chosen, suite, mine) {
	const testCase = structuredClone(mine);
	if (!Array.isArray(testCase.properties)) testCase.properties = [];
	if (!Array.isArray(suite.properties)) suite.properties = [];
	for (const change of changes) if (chosen.has(change.id)) change.apply(testCase, suite);
	const propertySteps = [...new Set([...(mine.propertySteps ?? []), ...(incoming.propertySteps ?? [])])];
	if (propertySteps.length > 0) testCase.propertySteps = propertySteps;
	testCase.base = snapshot(incoming, file.suite.properties);
	return testCase;
}

/** A test case of the file as one of `suite`'s, its properties that the suite lacks added. */
export function newCaseFrom(file, incoming, suite) {
	if (!Array.isArray(suite.properties)) suite.properties = [];
	for (const row of file.suite.properties) if (!suite.properties.some((each) => each.key === row.key)) suite.properties.push({ ...row });
	return { ...structuredClone(incoming), base: snapshot(incoming, file.suite.properties) };
}

/** The test case here that one of the file's is: by its id, else by the names of it and its suite. */
export function findCase(suites, file, incoming) {
	for (const suite of suites) {
		const testCase = suite.cases.find((each) => each.id === incoming.id);
		if (testCase) return { suite, testCase };
	}
	const suite = suites.find((each) => each.name === file.suite.name && each.cases.some((one) => one.name === incoming.name));
	return suite ? { suite, testCase: suite.cases.find((each) => each.name === incoming.name) } : null;
}
export const findSuite = (suites, file) => suites.find((each) => each.id === file.suite.id) ?? suites.find((each) => each.name === file.suite.name) ?? null;
