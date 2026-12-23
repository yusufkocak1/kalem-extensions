/** The test suites of a SoapUI project (…-soapui-project.xml); `client` makes the steps its requests become. */

import { inlineProblems, scriptProblems } from "./script-step.js";
import { defaultAssertion, fill } from "./testing.js";

/** SoapUI writes a line's carriage return as the two characters `\r` before the line break. */
export function withoutWrittenReturns(value) {
	if (typeof value === "string") {
		const out = value.replace(/(?<!\\)\\r(?=\r?\n)/g, "");
		return out === value ? value : out.replace(/(?<!\\)\\r$/, "");
	}
	if (Array.isArray(value)) return value.map(withoutWrittenReturns);
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, withoutWrittenReturns(each)]));
}

export const isSoapUiProject = (text) =>
	/^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<(?:[\w.-]+:)?soapui-project\b/.test(text);

export const kids = (node, name) =>
	node ? [...node.children].filter((each) => each.localName === name) : [];
export const child = (node, name) => kids(node, name)[0] ?? null;
export const text = (node, name) => withoutWrittenReturns(child(node, name)?.textContent ?? "");

export function propertiesOf(node) {
	return kids(child(node, "properties"), "property").map((each) => ({
		key: text(each, "name"),
		value: text(each, "value"),
		on: true,
	}));
}

/** SoapUI keeps a request's extra headers as an escaped XML fragment in a setting. */
export function headersOf(request) {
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

/** Why a transfer cannot be taken: `end` is the "source" or the "target" of it. */
function whyNot(end, stepName, property, stepNodes, transferNode, t, requestTypes) {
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
	if (!(requestTypes.includes(type) || (source && type === "groovy")))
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

/** `client.assertions` names what each of SoapUI's becomes: a type, or a function of its configuration that gives one, or null. */
function assertionOf(node, client, skipped, where, t) {
	const type = node.getAttribute("type");
	const config = child(node, "configuration");
	const known = client.assertions[type];
	const made = typeof known === "function" ? known(config) : known ? { type: known } : null;
	if (made === null) {
		skipped.push(`${where} › ${node.getAttribute("name") || type}: ${fill(t("Kalem has no {type} assertion"), { type })}`);
		return null;
	}
	const assertion = { ...defaultAssertion(made.type), ...made };
	if (typeof known !== "function") {
		if (known === "contains" || known === "notContains") {
			assertion.token = text(config, "token");
			assertion.ignoreCase = text(config, "ignoreCase") === "true";
		} else if (known === "xpath" || known === "path") {
			assertion.expression = text(config, "path").trim();
			assertion.expected = text(config, "content");
		} else if (known === "status") assertion.codes = text(config, "codes");
		else if (known === "sla") assertion.ms = Number(text(config, "SLA")) || 1000;
		else if (known === "script") assertion.script = text(config, "scriptText");
	}
	if (node.getAttribute("disabled") === "true") assertion.on = false;
	return assertion;
}

/** `${#Project#x}` becomes a suite property, `${Properties#x}` (a Properties step) a case one. */
export function rewrite(value, stepNames) {
	let out = String(value ?? "").replaceAll("${#Project#", "${#TestSuite#");
	for (const name of stepNames) out = out.replaceAll(`\${${name}#`, "${#TestCase#");
	return out;
}

/** The project's element; throws in words when the text is not one. */
export function readProject(source) {
	const doc = new DOMParser().parseFromString(source, "application/xml");
	if (doc.querySelector("parsererror")) throw new Error("This is not well-formed XML.");
	if (doc.documentElement.localName !== "soapui-project") throw new Error("This is not a SoapUI project.");
	return doc.documentElement;
}

/** The suites, what of them is left out and why, and the scripts Kalem cannot run as they are. */
export function suitesOf(project, client, t) {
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
			id: client.newId(),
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
				id: client.newId(),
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
				if (client.requestTypes.includes(type)) {
					const read = (list) =>
						list
							.map((each) => assertionOf(each, client, skipped, where, t))
							.filter(Boolean)
							.map((each) => {
								for (const key of ["token", "expression", "expected"])
									if (typeof each[key] === "string") each[key] = rewrite(each[key], propertySteps);
								return each;
							});
					step = client.requestStep({ node: stepNode, type, name, config, propertySteps, assertionsOf: read });
					for (const each of step.assertions)
						if (each.type === "script") inspect(`${where} › ${t("Script assertion")}`, scriptProblems(each.script, t));
					inspect(where, client.textsOf(step).flatMap((each) => inlineProblems(each, t)));
				} else if (type === "transfer") {
					const transfers = [];
					for (const transfer of kids(config, "transfers")) {
						const label = `${where} › ${text(transfer, "name")}`;
						const sourceStep = text(transfer, "sourceStep");
						const targetStep = text(transfer, "targetStep");
						const from = testCase.steps.find((each) => each.id === ids.get(sourceStep));
						const wanted = from?.type === "groovy" ? "result" : "Response";
						if (!["request", "groovy"].includes(from?.type) || text(transfer, "sourceType") !== wanted) {
							skipped.push(`${label}: ${whyNot("source", sourceStep, text(transfer, "sourceType"), stepNodes, stepNode, t, client.requestTypes)}`);
							continue;
						}
						const target =
							targetStep === "#TestSuite#" || targetStep === "#Project#"
								? "TestSuite"
								: targetStep === "#TestCase#" || propertySteps.includes(targetStep)
									? "TestCase"
									: null;
						const next = {
							id: client.newId(),
							source: ids.get(sourceStep),
							expression: client.expression ? client.expression(text(transfer, "sourcePath").trim(), text(transfer, "type")) : text(transfer, "sourcePath").trim(),
							target: target ?? "Request",
							property: target === null ? "" : text(transfer, "targetType"),
						};
						if (target === null) {
							const reason = whyNot("target", targetStep, text(transfer, "targetType"), stepNodes, stepNode, t, client.requestTypes);
							if (text(transfer, "targetType") !== "Request") {
								if (!client.parameter) {
									skipped.push(`${label}: ${reason}`);
									continue;
								}
								next.parameter = text(transfer, "targetType");
							}
							next.targetPath = text(transfer, "targetPath").trim();
							toRequests.push({ transfer: next, targetStep, label: `${label}: ${reason}` });
						}
						transfers.push(next);
					}
					step = { id: client.newId(), type: "transfer", name, transfers };
				} else if (type === "delay") {
					step = { id: client.newId(), type: "delay", name, ms: Number(text(config, "delay")) || 0 };
				} else if (type === "properties") {
					for (const row of propertiesOf(config))
						if (!testCase.properties.some((each) => each.key === row.key))
							testCase.properties.push(row);
				} else if (type === "groovy") {
					const script = text(config, "script");
					step = { id: client.newId(), type: "groovy", name, script };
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
				const { parameter } = transfer;
				delete transfer.parameter;
				const property = step && parameter !== undefined ? client.parameter(step, parameter, testCase) : null;
				if (property) {
					delete transfer.targetPath;
					Object.assign(transfer, { target: "TestCase", property });
				} else if (step && parameter === undefined) transfer.targetStep = step.id;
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

	return { suites, skipped, groovy };
}
