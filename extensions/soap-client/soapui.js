/** A SoapUI project (…-soapui-project.xml): its test suites, and its requests as calls. */

import { normalizeAuth } from "./auth.js";
import { inlineProblems, scriptProblems } from "./script-step.js";
import { defaultAssertion, fill, newId, withoutWrittenReturns } from "./testing.js";

export const isSoapUiProject = (text) =>
	/^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<(?:[\w.-]+:)?soapui-project\b/.test(text);

const kids = (node, name) =>
	node ? [...node.children].filter((each) => each.localName === name) : [];
const child = (node, name) => kids(node, name)[0] ?? null;
const text = (node, name) => withoutWrittenReturns(child(node, name)?.textContent ?? "");

function propertiesOf(node) {
	return kids(child(node, "properties"), "property").map((each) => ({
		key: text(each, "name"),
		value: text(each, "value"),
		on: true,
	}));
}

/** SoapUI keeps a request's extra headers as an escaped XML fragment in a setting. */
function headersOf(request) {
	const setting = kids(child(request, "settings"), "setting").find((each) =>
		each.getAttribute("id")?.endsWith("@request-headers"),
	);
	if (!setting?.textContent.trim()) return [];
	const fragment = new DOMParser().parseFromString(setting.textContent, "application/xml");
	if (fragment.querySelector("parsererror")) return [];
	return [...fragment.getElementsByTagNameNS("*", "entry")].map((entry) => ({
		key: entry.getAttribute("key") ?? "",
		value: entry.getAttribute("value") ?? "",
		on: true,
	}));
}

/** A request's credentials: WS-Security when it names a password type, else Basic. */
function credentialsOf(request) {
	const credentials = child(request, "credentials");
	const username = text(credentials, "username");
	const password = text(credentials, "password");
	if (username === "") return normalizeAuth(null);
	const wss = text(credentials, "wssPasswordType");
	if (/digest/i.test(wss))
		return normalizeAuth({ type: "wsse", username, password, passwordType: "PasswordDigest" });
	if (/text/i.test(wss))
		return normalizeAuth({ type: "wsse", username, password, passwordType: "PasswordText" });
	return normalizeAuth({ type: "basic", username, password });
}

const ASSERTIONS = {
	"SOAP Response": "notFault",
	"Not SOAP Fault Assertion": "notFault",
	"SOAP Fault Assertion": "fault",
	"Simple Contains": "contains",
	"Simple NotContains": "notContains",
	"XPath Match": "xpath",
	"Valid HTTP Status Codes": "status",
	"Response SLA Assertion": "sla",
	GroovyScriptAssertion: "script",
};

/** Why a transfer cannot be taken: `end` is the "source" or the "target" of it. */
function whyNot(end, stepName, property, stepNodes, transferNode, t) {
	const say = (key) => fill(t(key), { step: stepName, property });
	const source = end === "source";
	if (stepName === "") return say(source ? "its source step is not set" : "its target step is not set");
	if (/^#\w+#$/.test(stepName))
		return say(source ? "its source is the property {step}{property}; Kalem transfers from a response or a Groovy result" : "its target {step}{property} is not known");
	const node = stepNodes.find((each) => each.getAttribute("name") === stepName);
	if (!node) return say(source ? "its source step “{step}” is not in the test case" : "its target step “{step}” is not in the test case");
	const type = node.getAttribute("type");
	if (type === "properties")
		return say("its source is “{property}” of the Properties step “{step}”; Kalem transfers from a response or a Groovy result");
	if (!["request", "groovy"].includes(type) || (!source && type !== "request"))
		return fill(t(source ? "its source step “{step}” is of the type {type}, which Kalem does not transfer from" : "its target step “{step}” is of the type {type}, which Kalem does not transfer to"), { step: stepName, type });
	if (source && stepNodes.indexOf(node) > stepNodes.indexOf(transferNode))
		return say("its source step “{step}” comes after it");
	if (property === "") return say(source ? "the property of its source is not set" : "the property of its target is not set");
	return say(
		source
			? "its source is “{property}” of “{step}”; Kalem transfers from a response or a Groovy result"
			: "its target is “{property}” of “{step}”; Kalem transfers only to its Request",
	);
}

function assertionOf(node, skipped, where, t) {
	const kind = ASSERTIONS[node.getAttribute("type")];
	if (!kind) {
		skipped.push(`${where} › ${node.getAttribute("name") || node.getAttribute("type")}: ${fill(t("Kalem has no {type} assertion"), { type: node.getAttribute("type") })}`);
		return null;
	}
	const assertion = defaultAssertion(kind);
	const config = child(node, "configuration");
	if (kind === "contains" || kind === "notContains") {
		assertion.token = text(config, "token");
		assertion.ignoreCase = text(config, "ignoreCase") === "true";
	} else if (kind === "xpath") {
		assertion.expression = text(config, "path").trim();
		assertion.expected = text(config, "content");
	} else if (kind === "status") assertion.codes = text(config, "codes");
	else if (kind === "sla") assertion.ms = Number(text(config, "SLA")) || 1000;
	else if (kind === "script") assertion.script = text(config, "scriptText");
	if (node.getAttribute("disabled") === "true") assertion.on = false;
	return assertion;
}

/** `${#Project#x}` becomes a suite property, `${Properties#x}` (a Properties step) a case one. */
function rewrite(value, stepNames) {
	let out = String(value ?? "").replaceAll("${#Project#", "${#TestSuite#");
	for (const name of stepNames) out = out.replaceAll(`\${${name}#`, "${#TestCase#");
	return out;
}

export function parseSoapUiProject(source, t = (text) => text) {
	const doc = new DOMParser().parseFromString(source, "application/xml");
	if (doc.querySelector("parsererror")) return { error: "This is not well-formed XML." };
	const project = doc.documentElement;
	if (project.localName !== "soapui-project") return { error: "This is not a SoapUI project." };

	const interfaces = new Map();
	const calls = [];
	for (const node of kids(project, "interface")) {
		const version = node.getAttribute("soapVersion") === "1_2" ? "1.2" : "1.1";
		const actions = new Map();
		const endpoint = text(child(node, "endpoints"), "endpoint");
		for (const operation of kids(node, "operation")) {
			const name = operation.getAttribute("name") ?? "";
			const action = operation.getAttribute("action") ?? "";
			actions.set(name, action);
			for (const call of kids(operation, "call")) {
				calls.push({
					group: node.getAttribute("name") ?? "",
					name: `${name} – ${call.getAttribute("name") ?? ""}`.replace(/ – $/, ""),
					version,
					endpoint: text(call, "endpoint") || endpoint,
					action,
					envelope: text(call, "request"),
					headers: Object.fromEntries(headersOf(call).map((row) => [row.key, row.value])),
					auth: credentialsOf(call),
				});
			}
		}
		interfaces.set(node.getAttribute("name") ?? "", { version, actions, endpoint });
	}

	const skipped = [];
	/** Scripts that use something Kalem cannot run; they are imported all the same. */
	const groovy = [];
	const inspect = (where, problems) => {
		if (problems.length > 0) groovy.push(`${where}: ${problems.join("; ")}`);
	};
	const projectProperties = propertiesOf(project);
	const suites = kids(project, "testSuite").map((suiteNode) => {
		const suiteName = suiteNode.getAttribute("name") ?? "TestSuite";
		const own = propertiesOf(suiteNode);
		const suite = {
			id: newId(),
			name: suiteName,
			properties: [
				...projectProperties.filter((each) => !own.some((mine) => mine.key === each.key)),
				...own,
			],
			cases: [],
		};
		for (const caseNode of kids(suiteNode, "testCase")) {
			const caseName = caseNode.getAttribute("name") ?? "TestCase";
			const stepNodes = kids(caseNode, "testStep");
			const propertySteps = stepNodes
				.filter((each) => each.getAttribute("type") === "properties")
				.map((each) => each.getAttribute("name") ?? "");
			const testCase = {
				id: newId(),
				name: caseName,
				properties: propertiesOf(caseNode),
				stopOnFailure: caseNode.getAttribute("failOnError") !== "false",
				steps: [],
			};
			if (caseNode.getAttribute("disabled") === "true") testCase.disabled = true;
			if (propertySteps.length > 0) testCase.propertySteps = propertySteps;
			const ids = new Map();
			const toRequests = [];
			for (const stepNode of stepNodes) {
				const type = stepNode.getAttribute("type");
				const name = stepNode.getAttribute("name") ?? type;
				const where = `${suiteName} › ${caseName} › ${name}`;
				const config = child(stepNode, "config");
				const disabled = stepNode.getAttribute("disabled") === "true";
				let step = null;
				if (type === "request") {
					const request = child(config, "request");
					const known = interfaces.get(text(config, "interface"));
					const operation = text(config, "operation");
					step = {
						id: newId(),
						type: "request",
						name,
						operation,
						version: known?.version ?? "1.1",
						endpoint: rewrite(text(request, "endpoint") || known?.endpoint, propertySteps),
						action: known?.actions.get(operation) ?? "",
						envelope: rewrite(text(request, "request"), propertySteps),
						headers: headersOf(request).map((row) => ({
							...row,
							value: rewrite(row.value, propertySteps),
						})),
						auth: credentialsOf(request),
						assertions: kids(request, "assertion")
							.map((each) => assertionOf(each, skipped, where, t))
							.filter(Boolean)
							.map((each) => {
								for (const key of ["token", "expression", "expected"])
									if (typeof each[key] === "string") each[key] = rewrite(each[key], propertySteps);
								return each;
							}),
					};
					for (const each of step.assertions)
						if (each.type === "script") inspect(`${where} › ${t("Script assertion")}`, scriptProblems(each.script, t));
					inspect(
						where,
						[step.endpoint, step.envelope, ...step.headers.map((row) => row.value)].flatMap((each) => inlineProblems(each, t)),
					);
				} else if (type === "transfer") {
					const transfers = [];
					for (const transfer of kids(config, "transfers")) {
						const label = `${where} › ${text(transfer, "name")}`;
						const sourceStep = text(transfer, "sourceStep");
						const targetStep = text(transfer, "targetStep");
						const from = testCase.steps.find((each) => each.id === ids.get(sourceStep));
						const wanted = from?.type === "groovy" ? "result" : "Response";
						if (!["request", "groovy"].includes(from?.type) || text(transfer, "sourceType") !== wanted) {
							skipped.push(`${label}: ${whyNot("source", sourceStep, text(transfer, "sourceType"), stepNodes, stepNode, t)}`);
							continue;
						}
						const target =
							targetStep === "#TestSuite#" || targetStep === "#Project#"
								? "TestSuite"
								: targetStep === "#TestCase#" || propertySteps.includes(targetStep)
									? "TestCase"
									: null;
						const next = {
							id: newId(),
							source: ids.get(sourceStep),
							expression: text(transfer, "sourcePath").trim(),
							target: target ?? "Request",
							property: target === null ? "" : text(transfer, "targetType"),
						};
						if (target === null) {
							const reason = whyNot("target", targetStep, text(transfer, "targetType"), stepNodes, stepNode, t);
							if (text(transfer, "targetType") !== "Request") {
								skipped.push(`${label}: ${reason}`);
								continue;
							}
							next.targetPath = text(transfer, "targetPath").trim();
							toRequests.push({ transfer: next, targetStep, label: `${label}: ${reason}` });
						}
						transfers.push(next);
					}
					step = { id: newId(), type: "transfer", name, transfers };
				} else if (type === "delay") {
					step = { id: newId(), type: "delay", name, ms: Number(text(config, "delay")) || 0 };
				} else if (type === "properties") {
					for (const row of propertiesOf(config))
						if (!testCase.properties.some((each) => each.key === row.key))
							testCase.properties.push(row);
				} else if (type === "groovy") {
					const script = text(config, "script");
					step = { id: newId(), type: "groovy", name, script };
					inspect(where, scriptProblems(script, t));
				} else skipped.push(`${where}: ${fill(t("Kalem has no {type} step"), { type })}`);
				if (step === null) continue;
				if (disabled) step.disabled = true;
				ids.set(name, step.id);
				testCase.steps.push(step);
			}
			for (const { transfer, targetStep, label } of toRequests) {
				const step = testCase.steps.find(
					(each) => each.type === "request" && each.id === ids.get(targetStep),
				);
				if (step) transfer.targetStep = step.id;
				else {
					skipped.push(label);
					for (const each of testCase.steps)
						if (each.type === "transfer")
							each.transfers = each.transfers.filter((one) => one !== transfer);
				}
			}
			suite.cases.push(testCase);
		}
		return suite;
	});

	return {
		name: project.getAttribute("name") ?? "SoapUI",
		suites,
		calls: calls.filter((each) => each.envelope.trim() !== ""),
		skipped,
		groovy,
	};
}
