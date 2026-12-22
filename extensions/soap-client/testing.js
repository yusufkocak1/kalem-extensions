/** Test suites as SoapUI has them: suites of test cases, each a list of steps, run in order. */

import { mapAuth, normalizeAuth } from "./auth.js";
import { ENVELOPE } from "./wsdl.js";

export const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

export const ASSERTION_TYPES = [
	"notFault",
	"fault",
	"contains",
	"notContains",
	"xpath",
	"status",
	"sla",
];

export const STEP_TYPES = ["request", "transfer", "delay"];

export function defaultAssertion(type) {
	switch (type) {
		case "contains":
		case "notContains":
			return { id: newId(), type, token: "", ignoreCase: false };
		case "xpath":
			return { id: newId(), type, expression: "", expected: "" };
		case "status":
			return { id: newId(), type, codes: "200" };
		case "sla":
			return { id: newId(), type, ms: 1000 };
		default:
			return { id: newId(), type };
	}
}

export const valuesOf = (rows) =>
	Object.fromEntries(
		(Array.isArray(rows) ? rows : [])
			.filter((row) => row.on !== false && row.key !== "")
			.map((row) => [row.key, String(row.value ?? "")]),
	);

const PROPERTY = /\$\{(?:#(TestCase|TestSuite|Env)#)?([^}#]+)\}/g;

/** `${name}`, `${#TestCase#name}`, `${#TestSuite#name}` and `${#Env#name}`; an unknown one stays as written. */
export function expand(text, scope) {
	return String(text ?? "").replace(PROPERTY, (whole, level, name) => {
		const key = name.trim();
		const from =
			level === "TestSuite"
				? [scope.suite]
				: level === "TestCase"
					? [scope.testCase]
					: level === "Env"
						? [scope.env]
						: [scope.testCase, scope.suite, scope.env];
		for (const values of from) if (values && Object.hasOwn(values, key)) return values[key];
		return whole;
	});
}

const parse = (xml) => {
	const doc = new DOMParser().parseFromString(String(xml ?? "").trim(), "application/xml");
	return doc.querySelector("parsererror") ? null : doc;
};

/** The prefixes an XPath can use on a document: its own, and ns1, ns2… for its default namespaces. */
function prefixesOf(doc) {
	const prefixes = {};
	const defaults = new Set();
	for (const node of doc.getElementsByTagName("*")) {
		for (const attr of node.attributes)
			if (attr.prefix === "xmlns") prefixes[attr.localName] ??= attr.value;
		if (node.namespaceURI && !node.prefix) defaults.add(node.namespaceURI);
	}
	const known = new Set(Object.values(prefixes));
	let n = 0;
	for (const uri of defaults) {
		if (known.has(uri)) continue;
		let name;
		do name = `ns${++n}`;
		while (Object.hasOwn(prefixes, name));
		prefixes[name] = uri;
	}
	return prefixes;
}

/** SoapUI's `declare namespace p='…';` lines for a document, to paste above an XPath. */
export function declarations(xml) {
	const doc = parse(xml);
	if (doc === null) return "";
	return Object.entries(prefixesOf(doc))
		.filter(([, uri]) => uri !== "http://www.w3.org/2001/XMLSchema-instance")
		.map(([prefix, uri]) => `declare namespace ${prefix}='${uri}';`)
		.join("\n");
}

/** An XPath for an element that `xpathValue` reads back: `//p:name` when that is enough, else the full path. */
export function xpathOf(element) {
	const doc = element.ownerDocument;
	const byUri = new Map(Object.entries(prefixesOf(doc)).map(([prefix, uri]) => [uri, prefix]));
	const step = (node) => {
		const prefix = node.namespaceURI ? byUri.get(node.namespaceURI) : null;
		return prefix ? `${prefix}:${node.localName}` : node.localName;
	};
	const same = [...doc.getElementsByTagNameNS(element.namespaceURI ?? "", element.localName)];
	const leafHasNoChildren = element.children.length === 0;
	if (same.length === 1 && leafHasNoChildren) return `//${step(element)}`;
	const parts = [];
	for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
		const siblings = node.parentElement
			? [...node.parentElement.children].filter(
					(each) => each.localName === node.localName && each.namespaceURI === node.namespaceURI,
				)
			: [node];
		parts.unshift(siblings.length > 1 ? `${step(node)}[${siblings.indexOf(node) + 1}]` : step(node));
	}
	return `/${parts.join("/")}`;
}

const DECLARE = /declare\s+namespace\s+([\w.-]+)\s*=\s*(['"])(.*?)\2\s*;?/g;

function evaluate(xml, expression) {
	const doc = parse(xml);
	if (doc === null) throw new Error("not-xml");
	const declared = {};
	const path = String(expression ?? "")
		.replace(DECLARE, (_, prefix, _quote, uri) => {
			declared[prefix] = uri;
			return "";
		})
		.trim();
	const prefixes = {
		soapenv: ENVELOPE["1.1"],
		soap12: ENVELOPE["1.2"],
		...prefixesOf(doc),
		...declared,
	};
	const result = doc.evaluate(
		path,
		doc,
		(prefix) => prefixes[prefix] ?? null,
		XPathResult.ANY_TYPE,
		null,
	);
	return { doc, result };
}

/** An XPath's value on a document: text for a node, the number, string or boolean otherwise. */
export function xpathValue(xml, expression) {
	const { result } = evaluate(xml, expression);
	switch (result.resultType) {
		case XPathResult.NUMBER_TYPE:
			return String(result.numberValue);
		case XPathResult.STRING_TYPE:
			return result.stringValue;
		case XPathResult.BOOLEAN_TYPE:
			return String(result.booleanValue);
		default: {
			const node = result.iterateNext();
			return node === null ? null : node.textContent.trim();
		}
	}
}

/** The document with the first node an XPath finds given a new text; null when nothing matches. */
export function xpathSet(xml, expression, value) {
	const { doc, result } = evaluate(xml, expression);
	if (result.resultType < XPathResult.UNORDERED_NODE_ITERATOR_TYPE) return null;
	const node = result.iterateNext();
	if (node === null) return null;
	node.textContent = value;
	return new XMLSerializer().serializeToString(doc);
}

const fill = (text, values) =>
	Object.entries(values).reduce(
		(out, [key, value]) => out.replaceAll(`{${key}}`, String(value)),
		text,
	);

/** One assertion on a response; `t` translates its message. */
export function checkAssertion(assertion, response, scope, t = (text) => text) {
	const body = response.body ?? "";
	const say = (pass, text, values = {}) => ({
		id: assertion.id,
		type: assertion.type,
		status: pass ? "pass" : "fail",
		message: fill(t(text), values),
	});
	switch (assertion.type) {
		case "notFault":
			return response.fault
				? say(false, "The response is a SOAP fault: {fault}", {
						fault: [response.fault.code, response.fault.message].filter(Boolean).join(" "),
					})
				: say(true, "No SOAP fault");
		case "fault":
			return response.fault
				? say(true, "SOAP fault: {fault}", { fault: response.fault.message || response.fault.code })
				: say(false, "The response is not a SOAP fault");
		case "contains":
		case "notContains": {
			const token = expand(assertion.token, scope);
			const has = assertion.ignoreCase
				? body.toLocaleLowerCase().includes(token.toLocaleLowerCase())
				: body.includes(token);
			if (assertion.type === "contains")
				return say(has, has ? "Contains “{token}”" : "Does not contain “{token}”", { token });
			return say(!has, has ? "Contains “{token}”" : "Does not contain “{token}”", { token });
		}
		case "xpath": {
			const expected = expand(assertion.expected, scope).trim();
			let actual;
			try {
				actual = xpathValue(body, expand(assertion.expression, scope));
			} catch (error) {
				return say(
					false,
					error.message === "not-xml" ? "The response is not XML" : "XPath: {error}",
					{ error: error.message },
				);
			}
			if (actual === null) return say(false, "Nothing matches the XPath");
			return actual === expected
				? say(true, "XPath gives “{actual}”", { actual })
				: say(false, "Expected “{expected}”, got “{actual}”", { expected, actual });
		}
		case "status": {
			const codes = String(assertion.codes ?? "")
				.split(/[\s,;]+/)
				.filter(Boolean);
			return say(
				codes.includes(String(response.status)),
				"HTTP status {status} (expected {codes})",
				{
					status: response.status,
					codes: codes.join(", "),
				},
			);
		}
		case "sla": {
			const ms = Number(expand(String(assertion.ms ?? ""), scope));
			return say(response.time <= ms, "Answered in {time} ms (limit {ms} ms)", {
				time: response.time,
				ms,
			});
		}
		default:
			return say(false, "Unknown assertion");
	}
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const elapsed = (started) => Math.round(performance.now() - started);

async function runStep(step, scope, responses, envelopes, steps, options) {
	const { call, t = (text) => text, wait = sleep } = options;
	if (step.type === "delay") {
		const ms = Math.max(0, Number(expand(String(step.ms ?? 0), scope)) || 0);
		await wait(ms);
		return { status: "pass", message: fill(t("Waited {ms} ms"), { ms }) };
	}
	if (step.type === "transfer") {
		const done = [];
		for (const transfer of step.transfers ?? []) {
			const source = steps.find((each) => each.id === transfer.source);
			const response = responses.get(transfer.source);
			if (!source || !response)
				return {
					status: "fail",
					message: fill(t("{step} has no response to transfer from"), {
						step: source?.name ?? "?",
					}),
					transfers: done,
				};
			let value;
			try {
				value = xpathValue(response.body, expand(transfer.expression, scope));
			} catch (error) {
				return {
					status: "fail",
					message:
						error.message === "not-xml"
							? t("The response is not XML")
							: fill(t("XPath: {error}"), { error: error.message }),
					transfers: done,
				};
			}
			if (value === null)
				return {
					status: "fail",
					message: fill(t("Nothing in {step} matches {expression}"), {
						step: source.name,
						expression: transfer.expression,
					}),
					transfers: done,
				};
			if (transfer.target === "Request") {
				const request = steps.find((each) => each.id === transfer.targetStep);
				let changed = null;
				try {
					changed = xpathSet(
						envelopes.get(request?.id) ?? request?.envelope,
						expand(transfer.targetPath, scope),
						value,
					);
				} catch {}
				if (changed === null)
					return {
						status: "fail",
						message: fill(t("Nothing in {step} matches {expression}"), {
							step: request?.name ?? "?",
							expression: transfer.targetPath ?? "",
						}),
						transfers: done,
					};
				envelopes.set(request.id, changed);
				done.push({ property: request.name, target: "Request", value });
				continue;
			}
			const target = transfer.target === "TestSuite" ? scope.suite : scope.testCase;
			target[transfer.property] = value;
			done.push({ property: transfer.property, target: transfer.target ?? "TestCase", value });
		}
		return {
			status: "pass",
			message: done.map((each) => `${each.property} = ${each.value}`).join(", "),
			transfers: done,
		};
	}
	const headers = {};
	for (const [key, value] of Object.entries(valuesOf(step.headers)))
		headers[expand(key, scope)] = expand(value, scope);
	const request = {
		version: step.version === "1.2" ? "1.2" : "1.1",
		endpoint: expand(step.endpoint, scope),
		action: expand(step.action, scope),
		envelope: expand(envelopes.get(step.id) ?? step.envelope, scope),
		headers,
		auth: mapAuth(normalizeAuth(step.auth, step), (value) => expand(value, scope)),
	};
	let response;
	try {
		response = await call(request);
	} catch (error) {
		return { status: "error", message: error.message, request };
	}
	responses.set(step.id, response);
	const assertions = (step.assertions ?? [])
		.filter((each) => each.on !== false)
		.map((each) => checkAssertion(each, response, scope, t));
	const failed = assertions.filter((each) => each.status === "fail").length;
	return {
		status: failed === 0 ? "pass" : "fail",
		message:
			failed === 0
				? fill(t("{status} in {time} ms"), {
						status: `${response.status} ${response.statusText}`.trim(),
						time: response.time,
					})
				: fill(t("{n} of {total} assertions failed"), { n: failed, total: assertions.length }),
		request,
		response,
		assertions,
	};
}

const overall = (items) =>
	items.some((each) => each.status === "fail" || each.status === "error")
		? "fail"
		: items.some((each) => each.status === "pass")
			? "pass"
			: "skip";

async function runCase(testCase, suiteScope, options) {
	const { only = {}, onProgress = () => {}, stopped = () => false, t = (text) => text } = options;
	const started = performance.now();
	const scope = { suite: suiteScope, testCase: valuesOf(testCase.properties), env: options.envValues ?? {} };
	const responses = new Map();
	const envelopes = new Map();
	const steps = [];
	let failed = false;
	for (const step of testCase.steps ?? []) {
		if (only.stepId && step.id !== only.stepId) continue;
		const base = { stepId: step.id, name: step.name, type: step.type };
		let result;
		if (step.disabled && !only.stepId) result = { status: "skip", message: t("Disabled") };
		else if (stopped()) result = { status: "skip", message: t("Stopped") };
		else if (failed && testCase.stopOnFailure !== false)
			result = { status: "skip", message: t("Skipped after a failure") };
		else {
			onProgress({ event: "start", caseId: testCase.id, stepId: step.id });
			const stepStarted = performance.now();
			result = await runStep(step, scope, responses, envelopes, testCase.steps, options);
			result.time = elapsed(stepStarted);
		}
		const done = { ...base, ...result };
		steps.push(done);
		onProgress({ event: "step", caseId: testCase.id, step: done });
		if (result.status === "fail" || result.status === "error") failed = true;
	}
	return {
		caseId: testCase.id,
		name: testCase.name,
		status: overall(steps),
		time: elapsed(started),
		steps,
		properties: { ...scope.testCase },
	};
}

/**
 * Runs a suite's test cases (or `only.caseId`, or its `only.stepId`) in order.
 * `call(request)` sends one SOAP request and resolves with its response.
 */
export async function runSuite(suite, options) {
	const { only = {}, onProgress = () => {}, stopped = () => false } = options;
	const started = performance.now();
	const suiteScope = valuesOf(suite.properties);
	const cases = [];
	for (const testCase of suite.cases ?? []) {
		if (only.caseId && testCase.id !== only.caseId) continue;
		if (testCase.disabled && !only.caseId) continue;
		if (stopped()) break;
		const result = await runCase(testCase, suiteScope, options);
		cases.push(result);
		onProgress({ event: "case", caseId: testCase.id, result });
	}
	return {
		suiteId: suite.id,
		name: suite.name,
		status: overall(cases),
		time: elapsed(started),
		cases,
	};
}

/** A run as plain text, for the assistant. */
export function report(result) {
	const lines = [`${result.name}: ${result.status.toUpperCase()} in ${result.time} ms`];
	for (const testCase of result.cases) {
		lines.push(`  ${testCase.name}: ${testCase.status.toUpperCase()} (${testCase.time} ms)`);
		for (const step of testCase.steps) {
			lines.push(`    [${step.status}] ${step.name}${step.message ? ` — ${step.message}` : ""}`);
			for (const assertion of step.assertions ?? [])
				if (assertion.status === "fail") lines.push(`        ✗ ${assertion.message}`);
		}
	}
	return lines.join("\n");
}
