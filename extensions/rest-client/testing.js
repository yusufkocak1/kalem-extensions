/** Test suites as SoapUI has them: suites of test cases, each a list of steps, run in order. */

import { fillIn, guard, scriptedValues } from "./inline.js";
import { newId, normalize, resolveRequest } from "./requests.js";
import { InlineError, runAssertionScript, runInline, runStepScript } from "./script-step.js";
import { headerOf, setValue, valueOf, whatFailed } from "./values.js";

export const ASSERTION_TYPES = [
	"status",
	"path",
	"exists",
	"header",
	"contains",
	"notContains",
	"sla",
	"script",
];

export const STEP_TYPES = ["request", "transfer", "groovy", "delay"];

export function defaultAssertion(type) {
	switch (type) {
		case "contains":
		case "notContains":
			return { id: newId(), type, token: "", ignoreCase: false };
		case "path":
			return { id: newId(), type, expression: "", expected: "" };
		case "exists":
			return { id: newId(), type, expression: "" };
		case "header":
			return { id: newId(), type, name: "", expected: "" };
		case "status":
			return { id: newId(), type, codes: "2xx" };
		case "sla":
			return { id: newId(), type, ms: 1000 };
		case "script":
			return { id: newId(), type, script: "assert messageExchange.responseContent != null\n" };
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

/** An earlier step's property, as SoapUI names them; undefined when it has none. */
function stepValue(run, name, rest) {
	if (run.testCase.propertySteps?.includes(name)) return run.scope.testCase[rest];
	const step = run.testCase.steps.find((each) => each.name === name);
	if (!step) return undefined;
	const cut = rest.indexOf("#");
	const property = cut < 0 ? rest : rest.slice(0, cut);
	const value = readStep(run, step, property);
	if (cut < 0 || value === undefined) return value;
	try {
		return valueOf({ body: value }, rest.slice(cut + 1)) ?? undefined;
	} catch {
		return undefined;
	}
}

export function readStep(run, step, property) {
	switch (property.toLowerCase()) {
		case "result":
			return run.results.get(step.id);
		case "response":
		case "responseasxml":
		case "rawresponse":
			return run.responses.get(step.id)?.body;
		case "request":
		case "rawrequest":
			return run.bodies.get(step.id) ?? step.body?.text;
		case "endpoint":
		case "url":
			return run.urls.get(step.id) ?? step.url;
		default:
			return undefined;
	}
}

export const fill = (text, values) =>
	Object.entries(values).reduce(
		(out, [key, value]) => out.replaceAll(`{${key}}`, () => String(value)),
		text,
	);

/** One assertion on a response; `t` translates its message. */
export async function checkAssertion(assertion, response, scope, t = (text) => text) {
	const body = response.body ?? "";
	const say = (pass, text, values = {}) => ({
		id: assertion.id,
		type: assertion.type,
		status: pass ? "pass" : "fail",
		message: fill(t(text), values),
	});
	switch (assertion.type) {
		case "contains":
		case "notContains": {
			const token = await fillIn(assertion.token, scope);
			const has = assertion.ignoreCase
				? body.toLocaleLowerCase().includes(token.toLocaleLowerCase())
				: body.includes(token);
			if (assertion.type === "contains")
				return say(has, has ? "Contains “{token}”" : "Does not contain “{token}”", { token });
			return say(!has, has ? "Contains “{token}”" : "Does not contain “{token}”", { token });
		}
		case "header": {
			const name = (await fillIn(assertion.name, scope)).trim();
			const expected = (await fillIn(assertion.expected, scope)).trim();
			const actual = headerOf(response.headers, name);
			if (actual === null) return say(false, "The response has no header {name}", { name });
			if (expected === "") return say(true, "{name} is “{actual}”", { name, actual });
			return actual.toLowerCase().includes(expected.toLowerCase())
				? say(true, "{name} is “{actual}”", { name, actual })
				: say(false, "Expected “{expected}” in {name}, got “{actual}”", { name, expected, actual });
		}
		case "path":
		case "exists": {
			const expression = await fillIn(assertion.expression, scope);
			let actual;
			try {
				actual = valueOf(response, expression);
			} catch (error) {
				return say(false, ...whatFailed(error, expression));
			}
			if (actual === null) return say(false, "Nothing matches {expression}", { expression });
			if (assertion.type === "exists") return say(true, "It is “{actual}”", { actual });
			const expected = (await fillIn(assertion.expected, scope)).trim();
			return actual.trim() === expected
				? say(true, "It is “{actual}”", { actual })
				: say(false, "Expected “{expected}”, got “{actual}”", { expected, actual });
		}
		case "status": {
			const codes = String(assertion.codes ?? "")
				.split(/[\s,;]+/)
				.filter(Boolean);
			return say(
				codes.some((code) => new RegExp(`^${code.replace(/[^\dx]/gi, "").replace(/x/gi, "\\d")}$`).test(String(response.status))),
				"HTTP status {status} (expected {codes})",
				{
					status: response.status,
					codes: codes.join(", "),
				},
			);
		}
		case "sla": {
			const ms = Number(await fillIn(String(assertion.ms ?? ""), scope));
			return say(response.time <= ms, "Answered in {time} ms (limit {ms} ms)", {
				time: response.time,
				ms,
			});
		}
		default:
			return say(false, "Unknown assertion");
	}
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MAX_RUNS = 2000;
const MAX_DEPTH = 20;
const elapsed = (started) => Math.round(performance.now() - started);

/** A step as a request with its `{{…}}` and `${…}` filled. */
async function fillRequest(step, run, scope) {
	const each = (text) => fillIn(text, scope);
	const rows = (list) => Promise.all(list.map(async (row) => ({ ...row, key: await each(row.key), value: await each(row.value) })));
	const request = normalize(step);
	const { auth } = request;
	const texts = await Promise.all(["token", "username", "password", "key", "value"].map(async (key) => [key, await each(auth[key])]));
	return {
		...request,
		url: await each(run.urls.get(step.id) ?? request.url),
		headers: await rows(request.headers),
		body: { mode: request.body.mode, text: await each(run.bodies.get(step.id) ?? request.body.text), form: await rows(request.body.form) },
		auth: { ...auth, ...Object.fromEntries(texts) },
	};
}

async function runStep(step, run, options) {
	const { call, t = (text) => text, wait = sleep } = options;
	const { scope, responses, bodies } = run;
	const { steps } = run.testCase;
	if (step.type === "groovy") return runStepScript(step, run, { ...options, t, wait });
	if (step.type === "delay") {
		const ms = Math.max(0, Number(await fillIn(String(step.ms ?? 0), scope)) || 0);
		await wait(ms);
		return { status: "pass", message: fill(t("Waited {ms} ms"), { ms }) };
	}
	if (step.type === "transfer") {
		const done = [];
		for (const transfer of step.transfers ?? []) {
			const source = steps.find((each) => each.id === transfer.source);
			const script = source?.type === "groovy";
			const text = script ? run.results.get(source.id) : responses.get(transfer.source)?.body;
			if (text === undefined)
				return {
					status: "fail",
					message: fill(t("{step} has no response to transfer from"), {
						step: source?.name ?? "?",
					}),
					transfers: done,
				};
			let value;
			try {
				value =
					script && !transfer.expression?.trim()
						? text
						: valueOf(script ? { body: text } : responses.get(transfer.source), await fillIn(transfer.expression, scope));
			} catch (error) {
				if (error instanceof InlineError) throw error;
				const [message, values] = whatFailed(error, transfer.expression);
				return { status: "fail", message: fill(t(message), values), transfers: done };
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
					changed = setValue(bodies.get(request?.id) ?? request?.body?.text, await fillIn(transfer.targetPath, scope), guard(value));
				} catch (error) {
					if (error instanceof InlineError) throw error;
					const [message, values] = whatFailed(error, transfer.targetPath);
					return { status: "fail", message: `${request?.name ?? "?"}: ${fill(t(message), values)}`, transfers: done };
				}
				if (changed === null)
					return {
						status: "fail",
						message: fill(t("Nothing in {step} matches {expression}"), {
							step: request?.name ?? "?",
							expression: transfer.targetPath ?? "",
						}),
						transfers: done,
					};
				bodies.set(request.id, changed);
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
	const request = resolveRequest(await fillRequest(step, run, scope), {});
	let response;
	try {
		response = await call(request);
	} catch (error) {
		return { status: "error", message: error.message, request };
	}
	responses.set(step.id, response);
	const assertions = [];
	for (const each of (step.assertions ?? []).filter((one) => one.on !== false)) {
		if (each.type === "script") {
			const { status, message, log } = await runAssertionScript(each, step, request, run, { ...options, t, wait });
			assertions.push({ id: each.id, type: each.type, status: status === "pass" ? "pass" : "fail", message, log });
			continue;
		}
		try {
			assertions.push(await checkAssertion(each, response, scope, t));
		} catch (error) {
			if (!(error instanceof InlineError)) throw error;
			assertions.push({ id: each.id, type: each.type, status: "fail", message: error.message });
		}
	}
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

/** What the last run set, for a step run alone, unless it was changed by hand since. */
function recall(values, kept) {
	for (const [key, value] of Object.entries(kept?.after ?? {}))
		if (value !== kept.before[key] && values[key] === kept.before[key]) values[key] = value;
}

async function runCase(testCase, suite, suiteScope, caseValues, options) {
	const {
		only = {},
		onProgress = () => {},
		stopped = () => false,
		t = (text) => text,
		memory = new Map(),
	} = options;
	const started = performance.now();
	const before = valuesOf(testCase.properties);
	const scope = {
		suite: suiteScope,
		testCase: caseValues(testCase),
		env: options.envValues ?? {},
		context: {},
		step: (name, rest) => stepValue(run, name, rest),
		scripted: scriptedValues(before, valuesOf(suite.properties), options.envValues),
		run: (script) => runInline(script, run, { ...options, t }),
	};
	const kept = only.stepId ? memory.get(testCase.id) : undefined;
	recall(scope.testCase, kept?.values);
	const steps = [];
	let failed = false;
	let depth = 0;
	const run = {
		suite,
		testCase: { ...testCase, steps: testCase.steps ?? [] },
		scope,
		caseValues,
		responses: new Map(kept?.responses),
		results: new Map(kept?.results),
		bodies: new Map(),
		urls: new Map(),
		disabled: new Map(),
		next: null,
		cancelled: false,
		perform,
	};

	async function perform(step) {
		onProgress({ event: "start", caseId: testCase.id, stepId: step.id });
		const stepStarted = performance.now();
		const earlier = new Map(run.bodies);
		depth += 1;
		const result =
			depth > MAX_DEPTH || steps.length >= MAX_RUNS
				? { status: "error", message: t("The steps run each other without an end") }
				: await runStep(step, run, options).catch((error) => {
						if (!(error instanceof InlineError)) throw error;
						return stopped() ? { status: "skip", message: t("Stopped") } : { status: "error", message: error.message };
					});
		depth -= 1;
		result.time = elapsed(stepStarted);
		const changed = [...run.bodies].filter(([id, body]) => body !== earlier.get(id));
		if (changed.length > 0) result.bodies = Object.fromEntries(changed);
		return finish(step, result);
	}
	function finish(step, result) {
		const done = { stepId: step.id, name: step.name, type: step.type, ...result };
		steps.push(done);
		onProgress({ event: "step", caseId: testCase.id, step: done });
		if (result.status === "fail" || result.status === "error") failed = true;
		return done;
	}

	const list = run.testCase.steps;
	for (let index = 0; index < list.length; index++) {
		const step = list[index];
		if (only.stepId && step.id !== only.stepId) continue;
		const skip = (message) => finish(step, { status: "skip", message: t(message) });
		if ((run.disabled.get(step.id) ?? step.disabled) && !only.stepId) skip("Disabled");
		else if (stopped() || run.cancelled) skip("Stopped");
		else if (failed && testCase.stopOnFailure !== false) skip("Skipped after a failure");
		else {
			await perform(step);
			if (run.next !== null && steps.length < MAX_RUNS) index = run.next - 1;
			run.next = null;
		}
	}
	memory.set(testCase.id, {
		values: { before, after: { ...scope.testCase } },
		responses: run.responses,
		results: run.results,
	});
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
 * `call(request)` sends one request as `resolveRequest` gives it and resolves with its response; `memory` keeps what a run
 * left, for a step run alone after it.
 */
export async function runSuite(suite, options) {
	const { only = {}, onProgress = () => {}, stopped = () => false, memory = new Map() } = options;
	const started = performance.now();
	const before = valuesOf(suite.properties);
	const suiteScope = { ...before };
	if (only.stepId) recall(suiteScope, memory.get(suite.id)?.values);
	const values = new Map();
	const caseValues = (testCase) => {
		if (!values.has(testCase.id)) values.set(testCase.id, valuesOf(testCase.properties));
		return values.get(testCase.id);
	};
	const cases = [];
	for (const testCase of suite.cases ?? []) {
		if (only.caseId && testCase.id !== only.caseId) continue;
		if (testCase.disabled && !only.caseId) continue;
		if (stopped()) break;
		const result = await runCase(testCase, suite, suiteScope, caseValues, { ...options, memory });
		cases.push(result);
		onProgress({ event: "case", caseId: testCase.id, result });
	}
	memory.set(suite.id, { values: { before, after: suiteScope } });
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
