import { linksOf, linkText } from "./suite-links.js";
/** The assistant's changes to test suites, and a test case as it reads it. */

import { BODY_MODES, METHODS, newId, normalize } from "./requests.js";
import { ASSERTION_TYPES, defaultAssertion, fill, STEP_TYPES } from "./testing.js";
import { valueOf } from "./values.js";

export const HIDDEN = "•••";
const SECRET_HEADER = /authorization|token|secret|password|api-?key|cookie/i;
const FIELDS = {
	request: ["method", "url", "headers", "bodyMode", "body", "form", "assertions"],
	transfer: ["transfers"],
	groovy: ["script"],
	delay: ["ms"],
};
const ASSERTION_FIELDS = {
	contains: ["token", "ignoreCase"],
	notContains: ["token", "ignoreCase"],
	path: ["expression", "expected"],
	exists: ["expression"],
	header: ["name", "expected"],
	status: ["codes"],
	sla: ["ms"],
	script: ["script"],
};

/** Ids made from the edits' seed: the host and the pane make the same edits, and must give the same ids. */
let makeId = newId;

const fail = (message, values = {}) => {
	throw new Error(fill(message, values));
};
const record = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});
const list = (value) => (Array.isArray(value) ? value : []);

/** One of `items` by its id, name or place (from 1); what they are is named in the error. */
export function pick(items, wanted, what) {
	const byId = items.find((each) => each.id === wanted);
	if (byId) return byId;
	const named = items.filter((each) => each.name === String(wanted ?? ""));
	if (named.length === 1) return named[0];
	if (named.length > 1) fail("There are {n} {what}s named “{name}”: give its place instead (1 is the first).", { n: named.length, what, name: wanted });
	const place = Number(wanted);
	if (Number.isInteger(place) && items[place - 1]) return items[place - 1];
	return fail("There is no {what} “{name}”. There are: {names}.", {
		what,
		name: wanted ?? "",
		names: items.map((each) => each.name).join(", ") || "none",
	});
}

const written = (value, what) => {
	const text = String(value ?? "");
	if (text.includes(HIDDEN)) fail("The {what} holds {hidden}, which stands for a secret: change the body with replace_text and leave the secret out of it.", { what, hidden: HIDDEN });
	return text;
};
const free = (items, name, what, own) => {
	const wanted = String(name ?? "").trim();
	if (wanted === "") fail("Give the {what} a name.", { what });
	if (items.some((each) => each !== own && each.name === wanted)) fail("There is a {what} named “{name}” already.", { what, name: wanted });
	return wanted;
};
const milliseconds = (value) => {
	const ms = Number(value);
	if (!Number.isFinite(ms) || ms < 0) fail("ms must be a number of milliseconds.");
	return ms;
};

function changeAssertion(assertion, values) {
	for (const [key, value] of Object.entries(record(values))) {
		if (key === "type") continue;
		if (key === "enabled") assertion.on = value !== false;
		else if (!(ASSERTION_FIELDS[assertion.type] ?? []).includes(key)) fail("A {type} assertion has no “{key}”.", { type: assertion.type, key });
		else assertion[key] = key === "ms" ? milliseconds(value) : key === "ignoreCase" ? value === true : String(value ?? "");
	}
	return assertion;
}
function newAssertion(values) {
	const { type } = record(values);
	if (!ASSERTION_TYPES.includes(type)) fail("An assertion's type is one of {types}.", { types: ASSERTION_TYPES.join(", ") });
	return changeAssertion({ ...defaultAssertion(type), id: makeId() }, values);
}

function newTransfer(values, testCase) {
	const { source, expression = "", target = "TestCase", property, targetStep, targetPath } = record(values);
	const from = pick(testCase.steps, source, "step");
	if (!["request", "groovy"].includes(from.type)) fail("A transfer's source is a request or a Groovy step; “{name}” is not.", { name: from.name });
	if (from.type === "request" && String(expression).trim() === "") fail("Give the transfer's expression: a JSONPath, an XPath or header:Name on the response of “{name}”.", { name: from.name });
	const transfer = { id: makeId(), source: from.id, expression: String(expression), target, property: "" };
	if (target === "Request") {
		const to = pick(testCase.steps, targetStep, "step");
		if (to.type !== "request") fail("A transfer's target step is a request; “{name}” is not.", { name: to.name });
		if (String(targetPath ?? "").trim() === "") fail("Give the transfer's targetPath: a JSONPath or an XPath on the body of “{name}”.", { name: to.name });
		return { ...transfer, targetStep: to.id, targetPath: String(targetPath) };
	}
	if (target !== "TestCase" && target !== "TestSuite") fail("A transfer's target is Request, TestCase or TestSuite.");
	if (String(property ?? "").trim() === "") fail("Give the property the transfer sets.");
	return { ...transfer, property: String(property).trim() };
}

function changeStep(step, values, testCase) {
	for (const [key, value] of Object.entries(record(values))) {
		if (key === "type") {
			if (value !== step.type) fail("A step's type cannot be changed: remove it and add another.");
		} else if (key === "name") step.name = free(testCase.steps, value, "step", step);
		else if (key === "enabled") step.disabled = value === false;
		else if (!FIELDS[step.type].includes(key)) fail("A {type} step has no “{key}”.", { type: step.type, key });
		else if (key === "method") {
			if (!METHODS.includes(value)) fail("A request's method is one of {methods}.", { methods: METHODS.join(", ") });
			step.method = value;
		} else if (key === "url") step.url = written(value, "url");
		else if (key === "bodyMode") {
			if (!BODY_MODES.includes(value)) fail("A request's bodyMode is one of {modes}.", { modes: BODY_MODES.join(", ") });
			step.body.mode = value;
		} else if (key === "body") {
			const text = value !== null && typeof value === "object" ? JSON.stringify(value, null, 2) : written(value, "body");
			step.body.text = text;
			if (values.bodyMode === undefined && ["none", "form"].includes(step.body.mode)) step.body.mode = /^\s*[[{]/.test(text) ? "json" : /^\s*</.test(text) ? "xml" : "text";
		} else if (key === "form") {
			step.body.form = Object.entries(record(value)).map(([name, text]) => ({ key: name, value: written(text, "form"), on: true }));
			if (values.bodyMode === undefined) step.body.mode = "form";
		}
		else if (key === "ms") step.ms = milliseconds(value);
		else if (key === "assertions") step.assertions = list(value).map(newAssertion);
		else if (key === "transfers") step.transfers = list(value).map((each) => newTransfer(each, testCase));
		else if (key === "headers")
			for (const [name, text] of Object.entries(record(value))) {
				const row = step.headers.find((each) => each.key.toLowerCase() === name.toLowerCase());
				if (text === null) step.headers = step.headers.filter((each) => each !== row);
				else if (row) Object.assign(row, { value: written(text, "header"), on: true });
				else step.headers.push({ key: name, value: written(text, "header"), on: true });
			}
		else step[key] = String(value ?? "");
	}
	return step;
}

/** What a step keeps of a request. */
export function requestFields(request) {
	const { method, url, headers, body, auth } = normalize(request);
	return { method, url, headers, body, auth };
}

const blank = (type) => ({
	id: makeId(),
	type,
	name: "",
	...{
		request: { ...requestFields({}), assertions: [{ ...defaultAssertion("status"), id: makeId() }] },
		transfer: { transfers: [] },
		groovy: { script: "" },
		delay: { ms: 1000 },
	}[type],
});

function place(steps, step, { after, before }) {
	const at =
		after !== undefined
			? steps.indexOf(pick(steps, after, "step")) + 1
			: before !== undefined
				? steps.indexOf(pick(steps, before, "step"))
				: steps.length;
	steps.splice(at, 0, step);
}

const REPLACED = { body: "request", url: "request", script: "groovy" };

function replaceText(step, { find, replace, all, field }) {
	const key = field ?? (step.type === "groovy" ? "script" : "body");
	if (REPLACED[key] !== step.type) fail("The {type} step “{name}” has no text “{key}”.", { type: step.type, name: step.name, key });
	const wanted = String(find ?? "");
	if (wanted === "") fail("Give the text to find.");
	const holder = key === "body" ? step.body : step;
	const at = key === "body" ? "text" : key;
	const count = holder[at].split(wanted).length - 1;
	if (count === 0) fail("“{find}” is not in the {key} of “{name}”.", { key, name: step.name, find: wanted });
	if (count > 1 && all !== true)
		fail("“{find}” is {n} times in the {key} of “{name}”: give more of the text around it, or all: true.", { n: count, key, name: step.name, find: wanted });
	holder[at] = holder[at].split(wanted).join(written(replace, key));
	return count;
}

function applyOne(suite, testCase, edit) {
	const { steps } = testCase;
	const step = () => pick(steps, edit.step, "step");
	const request = () => {
		const found = step();
		if (found.type !== "request") fail("“{name}” is not a request: it has no assertions.", { name: found.name });
		found.assertions ??= [];
		return found;
	};
	const assertionAt = (found) => {
		const at = Number(edit.assertion) - 1;
		if (!found.assertions[at]) fail("“{name}” has no assertion {n}.", { name: found.name, n: edit.assertion ?? "" });
		return at;
	};
	switch (edit.action) {
		case "add_step": {
			const { type, ...values } = record(edit.values);
			if (!STEP_TYPES.includes(type)) fail("A step's type is one of {types}.", { types: STEP_TYPES.join(", ") });
			free(steps, values.name, "step");
			const added = changeStep({ ...blank(type), ...(type === "request" && edit.base ? requestFields(edit.base) : {}) }, values, testCase);
			place(steps, added, edit);
			return `added the ${type} step ${added.name} as number ${steps.indexOf(added) + 1}`;
		}
		case "update_step": {
			const found = step();
			if (Object.keys(record(edit.values)).length === 0) fail("Give the values to change.");
			const { name } = found;
			changeStep(found, edit.values, testCase);
			return `changed ${Object.keys(edit.values).join(", ")} of ${name}`;
		}
		case "replace_text": {
			const found = step();
			return `replaced ${replaceText(found, edit)} in ${found.name}`;
		}
		case "remove_step": {
			const found = step();
			const user = steps.find((each) => each !== found && (each.transfers ?? []).some((one) => one.source === found.id || one.targetStep === found.id));
			if (user) fail("“{user}” transfers from or to “{name}”: change it first.", { user: user.name, name: found.name });
			steps.splice(steps.indexOf(found), 1);
			return `removed the step ${found.name}`;
		}
		case "move_step": {
			const found = step();
			if (edit.after === undefined && edit.before === undefined) fail("Give after or before: the step to move it next to.");
			const next = pick(steps, edit.after ?? edit.before, "step").id;
			if (next === found.id) fail("A step cannot be moved next to itself.");
			const rest = steps.filter((each) => each !== found);
			place(rest, found, edit.after !== undefined ? { after: next } : { before: next });
			testCase.steps = rest;
			return `moved ${found.name} to number ${rest.indexOf(found) + 1}`;
		}
		case "add_assertion": {
			const found = request();
			found.assertions.push(newAssertion(edit.values));
			return `added a ${edit.values.type} assertion to ${found.name}`;
		}
		case "update_assertion": {
			const found = request();
			changeAssertion(found.assertions[assertionAt(found)], edit.values);
			return `changed assertion ${edit.assertion} of ${found.name}`;
		}
		case "remove_assertion": {
			const found = request();
			found.assertions.splice(assertionAt(found), 1);
			return `removed assertion ${edit.assertion} of ${found.name}`;
		}
		case "set_property": {
			const owner = edit.level === "TestSuite" ? suite : testCase;
			const name = String(edit.name ?? "").trim();
			if (name === "") fail("Give the property's name.");
			owner.properties ??= [];
			const row = owner.properties.find((each) => each.key === name);
			if (edit.value === null) {
				if (!row) fail("There is no property “{name}”.", { name });
				owner.properties.splice(owner.properties.indexOf(row), 1);
				return `removed the property ${name}`;
			}
			const value = written(edit.value, "property");
			if (row) Object.assign(row, { value, on: true });
			else owner.properties.push({ key: name, value, on: true });
			return `set the property ${name}`;
		}
		case "update_case": {
			for (const [key, value] of Object.entries(record(edit.values))) {
				if (key === "name") testCase.name = free(suite.cases, value, "test case", testCase);
				else if (key === "enabled") testCase.disabled = value === false;
				else if (key === "stopOnFailure") testCase.stopOnFailure = value !== false;
				else fail("A test case has no “{key}”.", { key });
			}
			return `changed the test case ${testCase.name}`;
		}
		// What a run wrote into a request, unless that was edited meanwhile.
		case "keep_sent": {
			const found = steps.find((each) => each.id === edit.step);
			if (found?.body?.text === edit.was) found.body.text = edit.body;
			return "";
		}
		default:
			return fail("There is no action “{action}”.", { action: edit.action ?? "" });
	}
}

/**
 * The suites with one's test case changed: `{ suites, suite, testCase, done }`. The ones given are left
 * as they were, and an edit that cannot be made throws, so that all are made or none.
 */
export function editSuites(suites, { suite: suiteName, testCase: caseName, create = false, seed = newId(), edits }) {
	let made = 0;
	makeId = () => `${seed}-${++made}`;
	const known = suites.find((each) => each.id === suiteName || each.name === suiteName);
	const suite =
		!known && create
			? { id: makeId(), name: free(suites, suiteName, "test suite"), properties: [], cases: [] }
			: structuredClone(pick(suites, suiteName, "test suite"));
	const done = known || !create ? [] : [`made the test suite ${suite.name}`];
	suite.cases ??= [];
	let testCase = suite.cases.find((each) => each.id === caseName || each.name === caseName);
	if (!testCase && create) {
		testCase = { id: makeId(), name: free(suite.cases, caseName, "test case"), properties: [], stopOnFailure: true, steps: [] };
		suite.cases.push(testCase);
		done.push(`made the test case ${testCase.name}`);
	} else testCase = pick(suite.cases, caseName, "test case");
	testCase.steps ??= [];
	list(edits).forEach((edit, index) => {
		try {
			done.push(applyOne(suite, testCase, record(edit)));
		} catch (error) {
			throw new Error(`Edit ${index + 1}: ${error.message} Nothing was changed.`);
		}
	});
	if (done.length === 0) fail("Give the edits to make.");
	return {
		suites: suites.some((each) => each.id === suite.id) ? suites.map((each) => (each.id === suite.id ? suite : each)) : [...suites, suite],
		suite,
		testCase,
		done: done.filter(Boolean),
	};
}

const withoutIds = ({ id: _id, on, ...rest }) => (on === false ? { ...rest, enabled: false } : rest);
const rowsOf = (rows) => Object.fromEntries(list(rows).map((row) => [row.key, SECRET_HEADER.test(row.key) ? HIDDEN : row.value]));

/** A step as the assistant reads it: the names of its edits, and no secrets. */
export function stepForAssistant(step, testCase, whole = true) {
	const nameOf = (id) => testCase.steps.find((each) => each.id === id)?.name ?? "";
	const out = { name: step.name, type: step.type, ...(step.disabled ? { enabled: false } : {}) };
	if (step.type === "transfer")
		out.transfers = list(step.transfers).map(({ source, expression, target = "TestCase", property, targetStep, targetPath }) => ({
			source: nameOf(source),
			expression,
			target,
			...(target === "Request" ? { targetStep: nameOf(targetStep), targetPath } : { property }),
		}));
	else if (step.type === "delay") out.ms = step.ms;
	else if (step.type === "groovy") out.script = whole ? step.script : `${String(step.script ?? "").length} characters`;
	else {
		out.method = step.method;
		out.url = step.url;
		if (list(step.headers).length > 0) out.headers = rowsOf(step.headers);
		if (step.auth?.type && step.auth.type !== "none") out.auth = step.auth.type;
		out.assertions = list(step.assertions).map(withoutIds);
		out.bodyMode = step.body.mode;
		if (step.body.mode === "form") out.form = rowsOf(step.body.form);
		else if (!whole && step.body.mode !== "none") out.body = `${step.body.text.length} characters`;
	}
	return out;
}

/** What the test case and its suite are linked to. */
const linksFor = (suite, testCase) => {
	const links = [...linksOf(suite.links), ...linksOf(testCase.links)].map(linkText);
	return links.length === 0 ? {} : { links };
};

/** A test case, or one step of it with its whole body, as text. */
export function describeCase(suite, testCase, step) {
	if (step) {
		const body = step.type === "request" && !["none", "form"].includes(step.body.mode) ? `\n\nBody:\n${step.body.text}` : "";
		return `${JSON.stringify(stepForAssistant(step, testCase), null, 1)}${body}`;
	}
	return JSON.stringify(
		{
			suite: suite.name,
			suiteProperties: rowsOf(suite.properties),
			testCase: testCase.name,
			...linksFor(suite, testCase),
			...(testCase.disabled ? { enabled: false } : {}),
			stopOnFailure: testCase.stopOnFailure !== false,
			properties: rowsOf(testCase.properties),
			steps: testCase.steps.map((each) => stepForAssistant(each, testCase, false)),
		},
		null,
		1,
	);
}

/** What will likely fail when the test case runs, for the assistant to put right. */
export function doubts(testCase) {
	const out = [];
	const { steps } = testCase;
	for (const step of steps) {
		for (const transfer of step.transfers ?? []) {
			const from = steps.find((each) => each.id === transfer.source);
			if (from && steps.indexOf(from) > steps.indexOf(step)) out.push(`Note: ${step.name} runs before its source ${from.name}.`);
			const to = transfer.target === "Request" ? steps.find((each) => each.id === transfer.targetStep) : null;
			if (!to || /\$\{|\{\{/.test(transfer.targetPath)) continue;
			try {
				if (valueOf({ body: to.body.text }, transfer.targetPath) === null) out.push(`Note: nothing in the body of ${to.name} matches ${transfer.targetPath}`);
			} catch (error) {
				out.push(`Note: ${step.name}: ${error.message}`);
			}
		}
	}
	return out;
}
