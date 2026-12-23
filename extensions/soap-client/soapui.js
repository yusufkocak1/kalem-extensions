/** A SoapUI project (…-soapui-project.xml): its test suites, and its requests as calls. */

import { normalizeAuth } from "./auth.js";
import { child, headersOf, kids, readProject, rewrite, suitesOf, text } from "./soapui-project.js";
import { newId } from "./testing.js";

export { isSoapUiProject } from "./soapui-project.js";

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

export function parseSoapUiProject(source, t = (each) => each) {
	let project;
	try {
		project = readProject(source);
	} catch (error) {
		return { error: error.message };
	}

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

	const client = {
		newId,
		requestTypes: ["request"],
		assertions: ASSERTIONS,
		textsOf: (step) => [step.endpoint, step.envelope, ...step.headers.map((row) => row.value)],
		requestStep({ name, config, propertySteps, assertionsOf }) {
			const request = child(config, "request");
			const known = interfaces.get(text(config, "interface"));
			const operation = text(config, "operation");
			return {
				id: newId(),
				type: "request",
				name,
				operation,
				version: known?.version ?? "1.1",
				endpoint: rewrite(text(request, "endpoint") || known?.endpoint, propertySteps),
				action: known?.actions.get(operation) ?? "",
				envelope: rewrite(text(request, "request"), propertySteps),
				headers: headersOf(request).map((row) => ({ ...row, value: rewrite(row.value, propertySteps) })),
				auth: credentialsOf(request),
				assertions: assertionsOf(kids(request, "assertion")),
			};
		},
	};
	return {
		name: project.getAttribute("name") ?? "SoapUI",
		calls: calls.filter((each) => each.envelope.trim() !== ""),
		...suitesOf(project, client, t),
	};
}
