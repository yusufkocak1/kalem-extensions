/** A Groovy step: SoapUI's `log`, `context` and `testRunner` over a running test case. */

import { checkScript, runScript } from "./groovy.js";
import { ScriptError } from "./groovy-parser.js";
import { Class, Obj, Thrown, items, toIndex, toText } from "./groovy-values.js";
import { fillIn, inlineScripts } from "./inline.js";
import { fill, readStep, sleep } from "./testing.js";
import { parse, xpathAll } from "./xpath.js";

const MAX_LOG = 500;
const MAX_MESSAGE = 300;

const SOAPUI_CLASSES = ["GroovyUtils", "XmlHolder", "Thread"];

/** A `${=…}` that failed. */
export class InlineError extends Error {}

/** What a script uses that Kalem cannot run, as texts; an empty list when it is all there. */
export const scriptProblems = (source, t = (text) => text) =>
	checkScript(source, SOAPUI_CLASSES).map((error) => describe(error, t));

/** The same for the `${=…}` of a text. */
export const inlineProblems = (text, t = (each) => each) =>
	inlineScripts(text).flatMap((script) =>
		checkScript(script.replace(/\$\{[^}]*\}/g, "0"), SOAPUI_CLASSES).map(
			(error) => `\${=${script}}: ${fill(t(error.text), error.values)}`,
		),
	);

function describe(error, t) {
	const text =
		error instanceof ScriptError
			? fill(t(error.text), error.values)
			: error.type === "AssertionError" || error.type === "Exception"
				? error.message
				: `${error.type}: ${error.message}`;
	return error.line ? fill(t("Line {line}: {error}"), { line: error.line, error: text }) : text;
}

/** Runs a script of a step (or of none) with SoapUI's variables, and `more(objects)` beside them. */
async function runWith(source, step, run, { t = (text) => text, wait = sleep, stopped = () => false }, more = () => ({})) {
	const { scope, testCase } = run;
	const lines = [];
	const sets = new Map();
	let failure = null;
	const print = (level) => (value, error) => {
		const text = toText(value) + (error instanceof Thrown ? ` ${toText(error)}` : "");
		if (lines.length < MAX_LOG) lines.push({ level, text });
		else if (lines.length === MAX_LOG) lines.push({ level: "warn", text: "…" });
		return null;
	};
	const text = (value) => (value === null || value === undefined ? "" : toText(value));

	/** Property reading and setting, as test cases, suites and projects have it. */
	const holder = (values, target) => {
		const set = (name, value) => {
			const key = toText(name);
			values[key] = text(value);
			sets.set(`${target}#${key}`, { property: key, target, value: values[key] });
			return null;
		};
		const get = (name) => (Object.hasOwn(values, toText(name)) ? values[toText(name)] : null);
		const property = (name) =>
			new Obj(
				"Property",
				{ getName: () => name, getValue: () => get(name), setValue: (value) => set(name, value) },
				{ text: () => text(get(name)) },
			);
		return {
			getPropertyValue: get,
			setPropertyValue: set,
			hasProperty: (name) => get(name) !== null,
			getProperty: (name) => (get(name) === null ? null : property(toText(name))),
			addProperty: (name) => {
				if (get(name) === null) set(name, "");
				return property(toText(name));
			},
			removeProperty: (name) => {
				delete values[toText(name)];
				return null;
			},
			getPropertyNames: () => Object.keys(values),
			getPropertyList: () => Object.keys(values).map(property),
			getProperties: () => new Map(Object.keys(values).map((name) => [name, property(name)])),
			getPropertyCount: () => BigInt(Object.keys(values).length),
		};
	};
	const other = (name) => {
		throw new ScriptError("A script reaches only its own test suite, not {name}", { name });
	};

	const project = () =>
		new Obj("Project", {
			...holder(scope.suite, "TestSuite"),
			getTestSuiteByName: (name) => (toText(name) === run.suite.name ? suite() : other(toText(name))),
		});
	const suite = () => {
		const cases = () => (run.suite.cases ?? []).map(caseOf);
		return new Obj(
			"TestSuite",
			{
				...holder(scope.suite, "TestSuite"),
				getName: () => run.suite.name,
				getProject: project,
				getTestCaseByName: (name) => cases().find((each) => each.text() === toText(name)) ?? null,
				getTestCaseList: cases,
				getTestCases: () => new Map(cases().map((each) => [each.text(), each])),
			},
			{ text: () => run.suite.name },
		);
	};
	const caseOf = (each) => {
		const own = each.id === testCase.id;
		const steps = () => (own ? testCase.steps.map(stepOf) : other(each.name));
		const named = (name) => {
			if (!own) return other(each.name);
			const key = toText(name);
			if (testCase.propertySteps?.includes(key)) return propertiesStep(key);
			const found = testCase.steps.find((one) => one.name === key);
			return found ? stepOf(found) : null;
		};
		return new Obj(
			"TestCase",
			{
				...holder(own ? scope.testCase : run.caseValues(each), own ? "TestCase" : each.name),
				getName: () => each.name,
				getTestSuite: suite,
				getProject: project,
				getTestStepByName: named,
				getTestStepAt: (index) => steps()[toIndex(index)] ?? null,
				getTestStepList: steps,
				getTestStepCount: () => BigInt(steps().length),
				getTestSteps: () =>
					new Map([
						...(testCase.propertySteps ?? []).map((name) => [name, propertiesStep(name)]),
						...steps().map((one) => [one.text(), one]),
					]),
				getTestStepIndexByName: (name) => BigInt(testCase.steps.findIndex((one) => one.name === toText(name))),
				getIndexOfTestStep: (one) => BigInt(testCase.steps.findIndex((item) => item.id === one.data.id)),
			},
			{ text: () => each.name },
		);
	};
	/** SoapUI's Properties steps are test case properties here. */
	const propertiesStep = (name) =>
		new Obj(
			"Properties",
			{ ...holder(scope.testCase, "TestCase"), getName: () => name, getTestCase: () => caseOf(testCase) },
			{ text: () => name },
		);

	/** Each header's values, its name in any case; `#status#` is the status line. */
	const headersOf = (headers, response = null) => {
		const all = new Map(Object.entries(headers ?? {}).map(([key, value]) => [key, [String(value)]]));
		if (response) all.set("#status#", [`HTTP/1.1 ${response.status} ${response.statusText ?? ""}`.trim()]);
		const read = (name) => {
			const wanted = toText(name).toLowerCase();
			return [...all].find(([key]) => key.toLowerCase() === wanted)?.[1] ?? null;
		};
		const size = () => BigInt(all.size);
		return new Obj(
			"Headers",
			{
				get: (name, other) => (other === undefined ? read(name) : (read(name)?.[0] ?? other)),
				getAt: read,
				propertyMissing: read,
				containsKey: (name) => read(name) !== null,
				hasValues: (name) => read(name) !== null,
				getKeys: () => [...all.keys()],
				keySet: () => new Set(all.keys()),
				size,
			},
			{ text: () => toText(all), iterate: () => items(all) },
		);
	};
	const responseOf = (each) => {
		const response = run.responses.get(each.id);
		if (!response) return null;
		const body = () => response.body ?? "";
		return new Obj(
			"Response",
			{
				getContentAsString: body,
				getContentAsXml: body,
				getResponseContent: body,
				getRequestContent: () => readStep(run, each, "Request") ?? "",
				getTimeTaken: () => BigInt(Math.round(response.time ?? 0)),
				getContentLength: () => BigInt(body().length),
				getStatusCode: () => BigInt(response.status ?? 0),
				getResponseHeaders: () => headersOf(response.headers, response),
			},
			{ text: body },
		);
	};
	const stepOf = (each) => {
		const write = (name, value) => {
			const key = toText(name).toLowerCase();
			if (key === "request" && each.type === "request") run.envelopes.set(each.id, text(value));
			else if (key === "endpoint" && each.type === "request") run.endpoints.set(each.id, text(value));
			else throw new ScriptError("The step {step} has no {name} to set", { step: each.name, name: toText(name) });
			return null;
		};
		const read = (name) => readStep(run, each, toText(name)) ?? null;
		const members = {
			getName: () => each.name,
			getLabel: () => each.name,
			getTestCase: () => caseOf(testCase),
			getPropertyValue: read,
			setPropertyValue: write,
			getProperty: (name) =>
				new Obj(
					"Property",
					{ getName: () => toText(name), getValue: () => read(name), setValue: (value) => write(name, value) },
					{ text: () => text(read(name)) },
				),
			isDisabled: () => Boolean(run.disabled.get(each.id) ?? each.disabled),
			setDisabled: (value) => {
				run.disabled.set(each.id, value === true);
				return null;
			},
			run: () => perform(each),
		};
		if (each.type === "request") {
			const request = () =>
				new Obj("Request", {
					getName: () => each.name,
					getRequestContent: () => read("Request"),
					setRequestContent: (value) => write("Request", value),
					getEndpoint: () => read("Endpoint"),
					setEndpoint: (value) => write("Endpoint", value),
					getResponse: () => responseOf(each),
					getResponseContent: () => read("Response"),
					getResponseContentAsXml: () => read("Response"),
				});
			members.getTestRequest = request;
			members.getHttpRequest = request;
		}
		return new Obj("TestStep", members, { text: () => each.name, data: { id: each.id } });
	};

	async function perform(each) {
		const done = await run.perform(each);
		return new Obj("TestStepResult", {
			getStatus: () => ({ pass: "OK", skip: "UNKNOWN" })[done.status] ?? "FAILED",
			getMessages: () => (done.message ? [done.message] : []),
			getTimeTaken: () => BigInt(done.time ?? 0),
			getTestStep: () => stepOf(each),
			getResponseContent: () => done.response?.body ?? null,
		});
	}
	const stepNamed = (name) =>
		testCase.steps.find((each) => each.name === toText(name)) ??
		(() => {
			throw new ScriptError("There is no step named {name}", { name: toText(name) });
		})();

	const jump = (index) => {
		run.next = index;
		return null;
	};
	const testRunner = new Obj("TestRunner", {
		getTestCase: () => caseOf(testCase),
		getRunContext: () => context,
		getStatus: () => "RUNNING",
		fail: (reason) => {
			failure = text(reason) || t("Failed by the script");
			return null;
		},
		cancel: (reason) => {
			failure = text(reason) || t("Stopped by the script");
			run.cancelled = true;
			return null;
		},
		runTestStep: (each) => perform(stepNamed(each.text())),
		runTestStepByName: (name) => perform(stepNamed(name)),
		gotoStepByName: (name) => jump(testCase.steps.indexOf(stepNamed(name))),
		gotoStep: (index) => jump(Math.max(0, toIndex(index))),
	});

	const shared = scope.contextValues ?? (scope.contextValues = new Map());
	const readContext = async (name) => {
		const key = toText(name);
		if (shared.has(key)) return shared.get(key);
		const written = `\${${key}}`;
		const value = await fillIn(written, scope);
		return value === written ? null : value;
	};
	const writeContext = (name, value) => {
		shared.set(toText(name), value);
		scope.context[toText(name)] = text(value);
		return null;
	};
	const context = new Obj("Context", {
		expand: (value) => fillIn(text(value), scope),
		getTestCase: () => caseOf(testCase),
		getTestRunner: () => testRunner,
		getCurrentStep: () => (step ? stepOf(step) : null),
		getProperty: readContext,
		setProperty: writeContext,
		get: readContext,
		put: writeContext,
		getAt: readContext,
		putAt: writeContext,
		hasProperty: (name) => shared.has(toText(name)),
		containsKey: (name) => shared.has(toText(name)),
		remove: (name) => {
			delete scope.context[toText(name)];
			return shared.delete(toText(name));
		},
		removeProperty: (name) => {
			delete scope.context[toText(name)];
			return shared.delete(toText(name));
		},
		propertyMissing: readContext,
		setPropertyMissing: writeContext,
	});

	/** SoapUI's XmlHolder over an XML text, or a step's `Name#Response`. */
	const xmlHolder = (source) => {
		const given = toText(source);
		let xml = given;
		let from = null;
		if (!given.trimStart().startsWith("<")) {
			const cut = given.lastIndexOf("#");
			from = { step: stepNamed(cut < 0 ? given : given.slice(0, cut)), property: cut < 0 ? "Response" : given.slice(cut + 1) };
			xml = readStep(run, from.step, from.property);
			if (xml === undefined) throw new ScriptError("There is no {name} yet", { name: given });
		}
		const doc = parse(xml);
		if (doc === null) throw new ScriptError("{name} is not XML", { name: from ? given : "XmlHolder" });
		const namespaces = new Map();
		const find = async (path) => {
			const expression = await fillIn(toText(path), scope);
			try {
				return xpathAll(doc, expression, Object.fromEntries([...namespaces].map(([key, uri]) => [toText(key), toText(uri)])));
			} catch (error) {
				throw new ScriptError("XPath: {error}", { error: error.message });
			}
		};
		const textOf = (node) => (typeof node === "string" ? node : node.textContent);
		const values = async (path) => (await find(path)).map(textOf);
		const get = async (path) => (await values(path))[0] ?? null;
		const set = async (path, value) => {
			const [node] = await find(path);
			if (node !== undefined && typeof node !== "string") node.textContent = text(value);
			return null;
		};
		const xmlText = () => new XMLSerializer().serializeToString(doc);
		return new Obj(
			"XmlHolder",
			{
				getNamespaces: () => namespaces,
				declareNamespace: (prefix, uri) => {
					namespaces.set(toText(prefix), toText(uri));
					return null;
				},
				getNodeValue: get,
				getNodeValues: values,
				setNodeValue: set,
				getAt: async (path) => {
					const all = await values(path);
					return all.length > 1 ? all : (all[0] ?? null);
				},
				putAt: set,
				removeDomNodes: async (path) => {
					const nodes = (await find(path)).filter((each) => typeof each !== "string");
					for (const node of nodes) node.remove?.();
					return BigInt(nodes.length);
				},
				getXml: xmlText,
				getPrettyXml: xmlText,
				updateProperty: () => {
					if (from) stepOf(from.step).members.setPropertyValue(from.property, xmlText());
					return null;
				},
			},
			{ text: xmlText },
		);
	};

	const variables = {
		log: new Obj("Logger", Object.fromEntries(["trace", "debug", "info", "warn", "error", "fatal"].map((level) => [level, print(level)]))),
		context,
		testRunner,
		...more({ stepOf, caseOf, responseOf, headersOf, project, suite }),
	};
	const classes = {
		GroovyUtils: new Class("GroovyUtils", {
			create: () => new Obj("GroovyUtils", { getXmlHolder: xmlHolder, expand: (value) => fillIn(text(value), scope) }),
		}),
		XmlHolder: new Class("XmlHolder", { create: xmlHolder }),
	};

	const done = (status, message, result) => ({
		status,
		message: message.length > MAX_MESSAGE ? `${message.slice(0, MAX_MESSAGE)}…` : message,
		result,
		sets: [...sets.values()],
		log: lines,
	});
	try {
		const out = await runScript(String(source ?? ""), {
			variables,
			classes,
			print: print("info"),
			wait,
			stopped,
		});
		const result = text(out);
		if (failure !== null) return done("fail", failure, result);
		const parts = [...sets.values()].map((each) => `${each.property} = ${each.value}`);
		return done("pass", result || parts.join(", ") || lines.at(-1)?.text || t("The script ran"), result);
	} catch (error) {
		if (stopped()) return done("skip", t("Stopped"));
		if (!(error instanceof ScriptError) && !(error instanceof Thrown)) throw error;
		return done(error.type === "AssertionError" ? "fail" : "error", describe(error, t));
	}
}

export async function runStepScript(step, run, options) {
	const done = await runWith(step.script, step, run, options);
	if (done.result !== undefined) run.results.set(step.id, done.result);
	return done;
}

/** A script assertion on a step's response, with SoapUI's `messageExchange`. */
export const runAssertionScript = (assertion, step, request, run, options) =>
	runWith(assertion.script, step, run, options, ({ stepOf, caseOf, responseOf, headersOf }) => {
		const response = run.responses.get(step.id);
		const { members } = responseOf(step);
		const sent = () => response.sentEnvelope ?? request.envelope;
		const modelItem = () =>
			new Obj(
				"Request",
				{
					...stepOf(step).members.getTestRequest().members,
					getTestStep: () => stepOf(step),
					getTestCase: () => caseOf(run.testCase),
				},
				{ text: () => step.name },
			);
		return {
			messageExchange: new Obj("MessageExchange", {
				getResponse: () => responseOf(step),
				getResponseContent: members.getContentAsString,
				getResponseContentAsXml: members.getContentAsString,
				getResponseHeaders: members.getResponseHeaders,
				getResponseStatusCode: members.getStatusCode,
				getTimeTaken: members.getTimeTaken,
				hasResponse: () => true,
				getRequestContent: sent,
				getRequestContentAsXml: sent,
				getRequestHeaders: () => headersOf(response.sentHeaders ?? request.headers),
				getEndpoint: () => response.endpoint ?? request.endpoint,
				getModelItem: modelItem,
				getOperation: () => new Obj("Operation", { getName: () => step.operation ?? step.name }),
			}),
		};
	});

const MAX_INLINE = 10;

/** One `${=…}`: its value as a text. */
export async function runInline(source, run, options) {
	run.inline = (run.inline ?? 0) + 1;
	try {
		const done =
			run.inline > MAX_INLINE
				? { status: "error", message: options.t("The script calls itself too deep") }
				: await runWith(source, null, run, options, ({ caseOf, suite, project }) => ({
						testCase: caseOf(run.testCase),
						testSuite: suite(),
						project: project(),
					}));
		if (done.status !== "pass") throw new InlineError(`\${=${source}}: ${done.message}`);
		return done.result;
	} finally {
		run.inline -= 1;
	}
}
