/**
 * The tests of a Postman collection as test suites: a folder becomes a test case, and what its scripts check and
 * set become assertions, transfers and Groovy steps. The scripts are read, never run; what is not understood is told.
 */

import { postmanRequest } from "./import.js";
import { childPath } from "./json-path.js";
import { fromImported, newId } from "./requests.js";
import { requestFields } from "./test-edits.js";
import { defaultAssertion, fill } from "./testing.js";

const DYNAMIC = {
	$guid: "java.util.UUID.randomUUID().toString()",
	$randomUUID: "java.util.UUID.randomUUID().toString()",
	$timestamp: "(long) (System.currentTimeMillis() / 1000)",
	$isoTimestamp: "new Date().format(\"yyyy-MM-dd'T'HH:mm:ss.SSS'Z'\", TimeZone.getTimeZone('UTC'))",
	$randomInt: "new Random().nextInt(1001)",
};
const dynamic = (text) => String(text ?? "").replace(/\{\{\s*(\$\w+)\s*\}\}/g, (all, name) => (DYNAMIC[name] ? `\${=${DYNAMIC[name]}}` : all));
const quote = (text) => `'${String(text).replace(/[\\']/g, "\\$&").replace(/\n/g, "\\n").replace(/\r/g, "\\r")}'`;

// --- Reading JavaScript ------------------------------------------------------------------

/** Walks `source` from `from` past strings, templates, comments and brackets; `at(index, depth)` returning true stops there. */
function scan(source, from, at) {
	let depth = 0;
	for (let i = from; i < source.length; i++) {
		const char = source[i];
		if (at(i, depth)) return i;
		if (char === '"' || char === "'" || char === "`") {
			for (i += 1; i < source.length && source[i] !== char; i++) if (source[i] === "\\") i += 1;
		} else if ("([{".includes(char)) depth += 1;
		else if (")]}".includes(char)) depth -= 1;
	}
	return source.length;
}
function withoutComments(source) {
	let out = "";
	for (let i = 0; i < source.length; i++) {
		const char = source[i];
		if (char === '"' || char === "'" || char === "`") {
			const start = i;
			for (i += 1; i < source.length && source[i] !== char; i++) if (source[i] === "\\") i += 1;
			out += source.slice(start, i + 1);
		} else if (source.startsWith("//", i)) {
			while (i < source.length && source[i] !== "\n") i += 1;
			out += "\n";
		} else if (source.startsWith("/*", i)) {
			i = Math.max(i + 1, source.indexOf("*/", i + 2) + 1);
			if (i < 2) break;
		} else out += char;
	}
	return out;
}
function statementsOf(source) {
	const out = [];
	let from = 0;
	while (from < source.length) {
		const end = scan(source, from, (i, depth) => {
			if (depth > 0) return false;
			if (source[i] === ";") return true;
			if (source[i] !== "\n") return false;
			const before = source.slice(from, i).trimEnd();
			return before !== "" && !/[=+\-*/%&|?:,.<>!({[]$/.test(before) && !/^\s*[.?:)\]}]/.test(source.slice(i)) && !/^\s*(&&|\|\||else\b)/.test(source.slice(i));
		});
		const statement = source.slice(from, end).trim();
		if (statement !== "") out.push(statement);
		from = end + 1;
	}
	return out;
}
const splitTop = (source, separator) => {
	const parts = [];
	let from = 0;
	while (from <= source.length) {
		const end = scan(source, from, (i, depth) => depth === 0 && source[i] === separator);
		parts.push(source.slice(from, end).trim());
		from = end + 1;
	}
	return parts;
};
/** `name(args)` and what follows; null when the text does not start with it. */
function callOf(source, name) {
	const start = name.exec(source);
	if (!start || start.index !== 0) return null;
	const open = start[0].length;
	const end = scan(source, open, (i, depth) => depth === 0 && source[i] === ")");
	if (end >= source.length) return null;
	const inside = source.slice(open, end).trim();
	return { name: start, args: inside === "" ? [] : splitTop(inside, ","), rest: source.slice(end + 1).trim() };
}
const blockOf = (source) => {
	const found = /^(?:async\s*)?(?:function\s*\w*\s*\([^)]*\)|\([^)]*\)\s*=>|\w+\s*=>)\s*/.exec(source);
	if (!found) return null;
	const body = source.slice(found[0].length).trim();
	return body.startsWith("{") && body.endsWith("}") ? body.slice(1, -1) : body;
};

// --- Values ------------------------------------------------------------------------------

function literalOf(source) {
	const string = /^(["'`])((?:\\.|(?!\1)[\s\S])*)\1$/.exec(source);
	if (string) {
		if (string[1] === "`" && string[2].includes("${")) return null;
		return { kind: "literal", value: string[2].replace(/\\(u[\da-f]{4}|[\s\S])/gi, (_, code) => (code.length > 1 ? String.fromCharCode(Number.parseInt(code.slice(1), 16)) : ({ n: "\n", t: "\t", r: "\r" }[code] ?? code))) };
	}
	if (/^-?\d+(\.\d+)?$/.test(source)) return { kind: "literal", value: Number(source) };
	if (["true", "false", "null"].includes(source)) return { kind: "literal", value: JSON.parse(source) };
	return null;
}

const GET = /^pm\.(?:environment|globals|collectionVariables|variables|iterationData)\.get\s*\(/;
const REPLACE = /^pm\.variables\.replaceIn\s*\(/;
const HEADER = /^(?:pm\.response\.headers\.get|postman\.getResponseHeader|pm\.response\.headers\.one)\s*\(/;

/** What an expression of a script is: `{ kind, … }`, or null when it is not understood. */
function valueOf(source, names) {
	const text = source.trim();
	const literal = literalOf(text);
	if (literal) return literal;
	const wrapped = callOf(text, /^\(/);
	if (wrapped && wrapped.rest === "" && wrapped.args.length === 1) return valueOf(wrapped.args[0], names);
	for (const [pattern, make] of [
		[GET, (name) => ({ kind: "literal", value: `{{${name}}}` })],
		[REPLACE, (value) => ({ kind: "literal", value: dynamic(value) })],
		[HEADER, (name) => ({ kind: "header", name })],
	]) {
		const call = callOf(text, pattern);
		const name = call && call.rest === "" && call.args.length === 1 ? literalOf(call.args[0]) : null;
		if (name) return make(name.value);
	}
	const roots = [
		[/^(?:pm\.response\.json\(\)|JSON\.parse\(\s*(?:responseBody|pm\.response\.text\(\))\s*\))/, { kind: "path", keys: [] }],
		[/^(?:pm\.response\.text\(\)|responseBody\b)/, { kind: "text" }],
		[/^(?:pm\.response\.code\b|responseCode\.code\b)/, { kind: "code" }],
		[/^(?:pm\.response\.responseTime\b|responseTime\b)/, { kind: "time" }],
		[/^[\p{L}_$][\p{L}\p{N}_$]*/u, null],
	];
	for (const [pattern, root] of roots) {
		const found = pattern.exec(text);
		if (!found) continue;
		const base = root ?? names.get(found[0]);
		if (!base) return null;
		const rest = text.slice(found[0].length);
		return rest === "" ? base : base.kind === "path" ? inside(base, rest) : null;
	}
	return null;
}
function inside(base, source) {
	const keys = [...base.keys];
	let rest = source;
	while (rest !== "") {
		const found = /^\s*\??\.?\[\s*(\d+)\s*\]/.exec(rest) ?? /^\s*\??\.?\[\s*(["'])(.*?)\1\s*\]/.exec(rest) ?? /^\s*\??\.\s*([\p{L}_$][\p{L}\p{N}_$]*)(?!\s*\()/u.exec(rest);
		if (!found) return null;
		if (found.length === 3) keys.push(found[2]);
		else keys.push(/^\d+$/.test(found[1]) ? Number(found[1]) : found[1]);
		rest = rest.slice(found[0].length);
	}
	if (keys.at(-1) === "length") return { kind: "size", keys: keys.slice(0, -1) };
	return { kind: "path", keys };
}
const pathOf = (keys) => keys.reduce(childPath, "$");
const inGroovy = (keys) =>
	`new groovy.json.JsonSlurper().parseText(messageExchange.responseContent)${keys.map((key) => (typeof key === "number" ? `[${key}]` : `[${quote(key)}]`)).join("")}`;
const asGroovy = (value) => (typeof value === "string" ? quote(value) : String(value));

// --- Checks ------------------------------------------------------------------------------

const NOISE = new Set(["to", "be", "been", "is", "that", "which", "and", "has", "have", "with", "at", "of", "same", "but", "does", "still", "also", "deep"]);
const assertion = (type, fields) => ({ ...defaultAssertion(type), ...fields });
const script = (code) => assertion("script", { script: `${code}\n` });
const TYPES = { array: "List", string: "String", number: "Number", boolean: "Boolean", object: "Map" };

/** `.to.not.eql(1)` as `{ not, name, args }`; null when there is more to it. */
function chainOf(source, names) {
	let rest = source;
	let not = false;
	while (rest !== "") {
		const word = /^\s*\.\s*(\w+)/.exec(rest);
		if (!word) return null;
		rest = rest.slice(word[0].length);
		if (word[1] === "not") not = !not;
		else if (!NOISE.has(word[1]) || /^\s*\(/.test(rest)) {
			const call = callOf(rest.trim(), /^\(/);
			if ((call ? call.rest : rest.trim()) !== "") return null;
			return { not, name: word[1], args: (call?.args ?? []).map((each) => (each.startsWith("[") && each.endsWith("]") ? { kind: "list", items: splitTop(each.slice(1, -1), ",").map((one) => valueOf(one, names)) } : valueOf(each, names))) };
		}
	}
	return null;
}

function checkOf(subject, { not, name, args }) {
	const [first, second] = args;
	if (args.some((each) => each === null) && !["exist", "undefined", "null"].includes(name)) return null;
	const value = first?.kind === "literal" ? first.value : undefined;
	const equals = ["eql", "equal", "equals", "eq", "eqls"].includes(name);
	const includes = ["include", "includes", "contain", "contains", "string"].includes(name);
	const below = { below: "<", lessThan: "<", lt: "<", most: "<=", lte: "<=" }[name];
	const above = { above: ">", greaterThan: ">", gt: ">", least: ">=", gte: ">=" }[name];
	if (subject.kind === "code") {
		if (not) return null;
		if (equals && typeof value === "number") return assertion("status", { codes: String(value) });
		if (name === "oneOf" && first?.kind === "list" && first.items.every((each) => typeof each?.value === "number")) return assertion("status", { codes: first.items.map((each) => each.value).join(", ") });
		return null;
	}
	if (subject.kind === "time") return !not && below && typeof value === "number" ? assertion("sla", { ms: below === "<" ? value - 1 : value }) : null;
	if (subject.kind === "text") return includes && value !== undefined ? assertion(not ? "notContains" : "contains", { token: String(value) }) : null;
	if (subject.kind === "header") return !not && value !== undefined && (includes || equals) ? assertion("header", { name: subject.name, expected: String(value) }) : !not && name === "exist" ? assertion("header", { name: subject.name }) : null;
	if (subject.kind !== "path" && subject.kind !== "size") return null;
	const code = inGroovy(subject.keys);
	const number = typeof value === "number";
	if (subject.kind === "size" || ["lengthOf", "length"].includes(name)) {
		const operator = equals || name === "lengthOf" || name === "length" ? (not ? "!=" : "==") : not ? null : (below ?? above);
		return number && operator ? script(`assert ${code}.size() ${operator} ${value}`) : null;
	}
	const path = pathOf(subject.keys);
	if (name === "exist" || (name === "undefined" && not) || (name === "ok" && !not)) return not && name === "exist" ? null : assertion("exists", { expression: path });
	if (["true", "false", "null"].includes(name)) return not ? script(`assert ${code} != ${name}`) : assertion("path", { expression: path, expected: name });
	if (equals && first?.kind === "literal") {
		if (!not) return value === "" ? script(`assert ${code} == ''`) : assertion("path", { expression: path, expected: String(value) });
		return /\{\{|\$\{/.test(String(value)) ? null : script(`assert ${code} != ${asGroovy(value)}`);
	}
	if (name === "property" && !not && typeof value === "string") {
		const expression = childPath(path, value);
		if (second === undefined) return assertion("exists", { expression });
		return second.kind === "literal" ? assertion("path", { expression, expected: String(second.value) }) : null;
	}
	if (includes && first?.kind === "literal" && !/\{\{|\$\{/.test(String(value))) return script(`assert ${not ? "!" : ""}${code}.contains(${asGroovy(value)})`);
	if ((below || above) && number && !not) return script(`assert ${code} ${below ?? above} ${value}`);
	if (["a", "an"].includes(name) && !not && TYPES[value]) return script(`assert ${code} instanceof ${TYPES[value]}`);
	if (name === "empty") return script(`assert ${not ? "!" : ""}${code}.isEmpty()`);
	return null;
}

/** `pm.response.to.have.status(200)` and the like. */
function responseCheck(source, names) {
	const chain = chainOf(source, names);
	if (!chain || chain.not) return null;
	const [first, second] = chain.args;
	const value = first?.kind === "literal" ? first.value : undefined;
	if (chain.name === "status" && typeof value === "number") return assertion("status", { codes: String(value) });
	if (["ok", "success"].includes(chain.name)) return assertion("status", { codes: chain.name === "ok" ? "200" : "2xx" });
	const named = { notFound: "404", unauthorized: "401", forbidden: "403", badRequest: "400", accepted: "202", clientError: "4xx", serverError: "5xx" }[chain.name];
	if (named) return assertion("status", { codes: named });
	if (chain.name === "header" && typeof value === "string") return assertion("header", { name: value, expected: second?.kind === "literal" ? String(second.value) : "" });
	if (chain.name === "json" && chain.args.length === 0) return assertion("exists", { expression: "$" });
	if (chain.name === "body" && typeof value === "string") return assertion("contains", { token: value });
	return null;
}

const SET = /^(?:pm\.(?:environment|globals|collectionVariables|variables)\.set|postman\.set(?:Environment|Global)Variable)\s*\(/;
const OLD_TEST = /^tests\s*\[[\s\S]*?\]\s*=\s*/;

/** What a script checks (`assertions`) and sets (`sets`), and the statements that are not understood. */
export function readScript(source) {
	const out = { assertions: [], sets: [], unknown: [] };
	const names = new Map();
	const read = (text) => {
		for (const statement of statementsOf(text)) {
			const test = callOf(statement, /^(?:await\s+)?pm\.test\s*\(/);
			const block = test && test.args.length > 1 ? blockOf(test.args.slice(1).join(", ")) : null;
			if (block !== null) {
				read(block);
				continue;
			}
			if (/^console\.\w+\s*\(/.test(statement) || /^["']use strict["']$/.test(statement)) continue;
			if (!readOne(statement)) out.unknown.push(statement.replace(/\s+/g, " "));
		}
	};
	const readOne = (statement) => {
		const declared = /^(?:(?:var|let|const)\s+)?([\p{L}_$][\p{L}\p{N}_$]*)\s*=(?!=)\s*([\s\S]+)$/u.exec(statement);
		if (declared) {
			const value = valueOf(declared[2], names);
			if (value === null) return false;
			names.set(declared[1], value);
			return true;
		}
		const set = callOf(statement, SET);
		if (set && set.rest === "") {
			const name = literalOf(set.args[0] ?? "");
			const value = valueOf(set.args[1] ?? "", names);
			if (!name || !value || !["literal", "path", "header", "text"].includes(value.kind)) return false;
			out.sets.push({ name: String(name.value), value });
			return true;
		}
		let made = null;
		const expected = callOf(statement, /^(?:pm\.)?expect\s*\(/);
		if (expected) {
			const subject = valueOf(expected.args[0] ?? "", names);
			const chain = chainOf(expected.rest, names);
			made = subject && chain && checkOf(subject, chain);
		} else if (statement.startsWith("pm.response.")) made = responseCheck(statement.slice("pm.response".length), names);
		else if (OLD_TEST.test(statement)) {
			const check = statement.replace(OLD_TEST, "");
			const has = callOf(check, /^responseBody\.has\s*\(/);
			const token = has && has.rest === "" ? literalOf(has.args[0] ?? "") : null;
			const [, left, operator, right] = /^([^=<>!]+?)\s*(===?|<=?)\s*([^=<>!]+)$/.exec(check) ?? [];
			const subject = left && valueOf(left, names);
			if (token) made = assertion("contains", { token: String(token.value) });
			else if (subject) made = checkOf(subject, { not: false, name: operator === "<" ? "below" : operator === "<=" ? "most" : "eql", args: [valueOf(right, names)] });
		}
		if (!made) return false;
		out.assertions.push(made);
		return true;
	};
	read(withoutComments(String(source ?? "")));
	return out;
}

// --- The collection ----------------------------------------------------------------------

const scriptsOf = (item, listen) =>
	(Array.isArray(item?.event) ? item.event : [])
		.filter((each) => each?.listen === listen && !each.disabled)
		.map((each) => [].concat(each.script?.exec ?? []).join("\n"))
		.filter((each) => each.trim() !== "");
const hasScripts = (item) => scriptsOf(item, "test").length + scriptsOf(item, "prerequest").length > 0 || (item?.item ?? []).some(hasScripts);

/** The suites of a collection with tests, `{ suites: [], … }` when it has none. */
export function parsePostmanTests(collection, t = (text) => text) {
	const skipped = [];
	if (!hasScripts(collection)) return { suites: [], skipped, checks: 0 };
	const name = String(collection.info?.name ?? "") || "Postman";
	const suite = {
		id: newId(),
		name,
		properties: (Array.isArray(collection.variable) ? collection.variable : []).filter((each) => each?.key).map((each) => ({ key: String(each.key), value: dynamic(each.value), on: each.disabled !== true })),
		cases: [],
	};
	let checks = 0;
	const unique = (base, items) => {
		let out = base;
		for (let n = 2; items.some((each) => each.name === out); n++) out = `${base} ${n}`;
		return out;
	};
	const tell = (where, unknown) => {
		for (const each of unknown) skipped.push(`${where}: ${each.length > 160 ? `${each.slice(0, 160)}…` : each}`);
	};
	/** A step that sets what a script sets before the request; null when it sets nothing. */
	const before = (scripts, where, steps, label) => {
		const lines = [];
		for (const source of scripts) {
			const { sets, unknown, assertions } = readScript(source);
			tell(where, [...unknown, ...assertions.map(() => t("a check before the request"))]);
			for (const { name: key, value } of sets) {
				if (value.kind !== "literal") tell(where, [`${key}: ${t("it is read from a response, before there is one")}`]);
				else lines.push(`testRunner.testCase.testSuite.setPropertyValue(${quote(key)}, context.expand(${quote(value.value)}))`);
			}
		}
		return lines.length === 0 ? null : { id: newId(), type: "groovy", name: unique(label, steps), script: `${lines.join("\n")}\n` };
	};

	const addCase = (caseName, items, above) => {
		const testCase = { id: newId(), name: unique(caseName, suite.cases), properties: [], stopOnFailure: false, steps: [] };
		const first = before(above.flatMap((each) => scriptsOf(each, "prerequest")), `${name} › ${caseName}`, [], t("Prepare"));
		if (first) testCase.steps.push(first);
		for (const item of items) {
			const found = postmanRequest(item, above.map((each) => each.auth));
			if (!found) continue;
			const stepName = unique(String(item.name ?? "") || found.name, testCase.steps);
			const where = `${name} › ${caseName} › ${stepName}`;
			const setup = before(scriptsOf(item, "prerequest"), where, testCase.steps, fill(t("Before {name}"), { name: stepName }));
			if (setup) testCase.steps.push(setup);
			const request = requestFields(fromImported(found, { browserHeaders: true }));
			const rows = (list) => list.map((row) => ({ ...row, value: dynamic(row.value) }));
			const step = {
				id: newId(),
				type: "request",
				name: stepName,
				...request,
				url: dynamic(request.url),
				headers: rows(request.headers),
				body: { ...request.body, text: dynamic(request.body.text), form: rows(request.body.form) },
				assertions: [],
			};
			testCase.steps.push(step);
			const transfers = [];
			const constants = [];
			for (const source of [...above, item].flatMap((each) => scriptsOf(each, "test"))) {
				const { assertions, sets, unknown } = readScript(source);
				step.assertions.push(...assertions);
				tell(where, unknown);
				for (const { name: property, value } of sets) {
					if (value.kind === "literal") constants.push(`testRunner.testCase.testSuite.setPropertyValue(${quote(property)}, context.expand(${quote(value.value)}))`);
					else if (value.kind === "text") constants.push(`testRunner.testCase.testSuite.setPropertyValue(${quote(property)}, context.expand(${quote(`\${${stepName}#Response}`)}))`);
					else transfers.push({ id: newId(), source: step.id, expression: value.kind === "header" ? `header:${value.name}` : pathOf(value.keys), target: "TestSuite", property });
				}
			}
			checks += step.assertions.length;
			if (transfers.length > 0) testCase.steps.push({ id: newId(), type: "transfer", name: unique(fill(t("Transfer {name}"), { name: transfers[0].property }), testCase.steps), transfers });
			if (constants.length > 0) testCase.steps.push({ id: newId(), type: "groovy", name: unique(fill(t("After {name}"), { name: stepName }), testCase.steps), script: `${constants.join("\n")}\n` });
		}
		if (testCase.steps.some((each) => each.type === "request")) suite.cases.push(testCase);
	};
	const walk = (folder, path, above) => {
		const items = Array.isArray(folder.item) ? folder.item : [];
		const chain = [...above, folder];
		const requests = items.filter((each) => each?.request);
		if (requests.length > 0) addCase(path.join(" / ") || name, requests, chain);
		for (const each of items) if (Array.isArray(each?.item)) walk(each, [...path, String(each.name ?? "")], chain);
	};
	walk(collection, [], []);
	return { suites: suite.cases.length === 0 ? [] : [suite], skipped, checks };
}
