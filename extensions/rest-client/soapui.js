/** A SoapUI project's REST, HTTP and SOAP requests, and its test suites of them. */

import { newRequest, newId } from "./requests.js";
import { child, headersOf, kids, readProject, rewrite, suitesOf, text } from "./soapui-project.js";
import { requestFields } from "./test-edits.js";

export { isSoapUiProject } from "./soapui-project.js";

const ASSERTIONS = {
	"SOAP Response": () => ({ type: "status", codes: "2xx" }),
	"Not SOAP Fault Assertion": () => ({ type: "notContains", token: "Fault>" }),
	"SOAP Fault Assertion": () => ({ type: "contains", token: "Fault>" }),
	"Simple Contains": "contains",
	"Simple NotContains": "notContains",
	"XPath Match": "path",
	"JsonPath Match": "path",
	"JsonPath Existence Match": (config) => (text(config, "content").trim() === "false" ? null : { type: "exists", expression: text(config, "path").trim() }),
	"Valid HTTP Status Codes": "status",
	"Response SLA Assertion": "sla",
	GroovyScriptAssertion: "script",
};

function authOf(request) {
	const credentials = child(request, "credentials");
	const username = text(credentials, "username");
	return username === "" ? { type: "none" } : { type: "basic", username, password: text(credentials, "password") };
}

/** A resource's or method's declared parameters, and the values a request gives them. */
const declared = (node) =>
	kids(child(node, "parameters"), "parameter").map((each) => ({ name: text(each, "name"), value: text(each, "value") || text(each, "default"), style: text(each, "style") || "QUERY" }));
const given = (request) => kids(child(request, "parameters"), "entry").map((each) => ({ name: each.getAttribute("key") ?? "", value: each.getAttribute("value") ?? "" }));

const encode = (value) => (/\$\{|\{\{/.test(value) ? value : encodeURIComponent(value));

/** What a request is before its parameters are put where they go; they stay open to change until then. */
function compose({ base, params, headers, body, asBody }) {
	let url = base;
	const query = [];
	const form = [];
	const more = [];
	for (const { name, value, style } of params) {
		if (style === "TEMPLATE") url = url.replaceAll(`{${name}}`, () => encode(value));
		else if (value === "") continue;
		else if (style === "HEADER") more.push({ key: name, value, on: true });
		else if (style === "MATRIX") url += `;${encode(name)}=${encode(value)}`;
		else if (asBody) form.push({ key: name, value, on: true });
		else query.push(`${encode(name)}=${encode(value)}`);
	}
	if (query.length > 0) url += `${url.includes("?") ? "&" : "?"}${query.join("&")}`;
	return { url, headers: [...headers, ...more], body: asBody && form.length > 0 ? { mode: "form", text: "", form } : body };
}

function bodyOf(request, method) {
	const content = text(request, "request");
	if (content.trim() === "" || ["GET", "HEAD"].includes(method)) return { mode: "none", text: "", form: [] };
	const media = request.getAttribute("mediaType") ?? "";
	const mode = /json/i.test(media) || (media === "" && /^\s*[[{]/.test(content)) ? "json" : /xml/i.test(media) || /^\s*</.test(content) ? "xml" : "text";
	return { mode, text: content, form: [] };
}

export function parseSoapUiProject(source, t = (each) => each) {
	let project;
	try {
		project = readProject(source);
	} catch (error) {
		return { error: error.message };
	}

	const services = new Map();
	const soap = new Map();
	const requests = [];
	const partsOf = (request, method, base, params) => {
		const values = new Map(given(request).map((each) => [each.name, each.value]));
		return {
			method,
			base,
			params: [...params.map((each) => ({ ...each, value: values.get(each.name) ?? each.value })), ...[...values].filter(([name]) => !params.some((each) => each.name === name)).map(([name, value]) => ({ name, value, style: "QUERY" }))],
			headers: headersOf(request),
			body: bodyOf(request, method),
			asBody: request.getAttribute("postQueryString") === "true",
			auth: authOf(request),
		};
	};
	for (const node of kids(project, "interface")) {
		const name = node.getAttribute("name") ?? "";
		const endpoint = text(child(node, "endpoints"), "endpoint");
		if (kids(node, "resource").length === 0) {
			soap.set(name, { endpoint, twelve: node.getAttribute("soapVersion") === "1_2", actions: new Map(kids(node, "operation").map((each) => [each.getAttribute("name"), each.getAttribute("action") ?? ""])) });
			continue;
		}
		const methods = new Map();
		const walk = (resource, before, inherited) => {
			const own = resource.getAttribute("path") ?? "";
			const path = `${before.replace(/\/$/, "")}${own === "" ? "" : `/${own.replace(/^\//, "")}`}`;
			const params = [...inherited, ...declared(resource)];
			for (const method of kids(resource, "method")) {
				const verb = method.getAttribute("method") ?? "GET";
				const all = [...params, ...declared(method)];
				methods.set(`${path}\n${method.getAttribute("name")}`, { verb, params: all, path });
				for (const request of kids(method, "request")) {
					const { method: _verb, auth, ...parts } = partsOf(request, verb, `${text(request, "endpoint") || endpoint}${path}`, all);
					requests.push(newRequest({ name: [name, resource.getAttribute("name"), request.getAttribute("name")].filter(Boolean).join(" / "), method: verb, auth, ...compose(parts) }));
				}
			}
			for (const each of kids(resource, "resource")) walk(each, path, params);
		};
		for (const resource of kids(node, "resource")) walk(resource, node.getAttribute("basePath") ?? "", []);
		services.set(name, { endpoint, methods });
	}

	const open = new Map();
	const finish = (step, propertySteps) => {
		const { method, auth, ...parts } = open.get(step.id);
		const fields = requestFields({ method, auth, ...compose(parts) });
		const write = (value) => rewrite(value, propertySteps);
		Object.assign(step, fields, {
			url: write(fields.url),
			headers: fields.headers.map((row) => ({ ...row, value: write(row.value) })),
			body: { ...fields.body, text: write(fields.body.text), form: fields.body.form.map((row) => ({ ...row, value: write(row.value) })) },
		});
	};
	const propertyStepsOf = new Map();
	const client = {
		newId,
		requestTypes: ["restrequest", "httprequest", "request"],
		assertions: ASSERTIONS,
		textsOf: (step) => [step.url, step.body.text, ...step.headers.map((row) => row.value)],
		expression: (path, type) => (type === "JSONPATH" && path !== "" && !path.startsWith("$") ? `$.${path}` : path),
		requestStep({ type, name, config, propertySteps, assertionsOf }) {
			let request = config;
			let parts;
			if (type === "request") {
				request = child(config, "request");
				const known = soap.get(text(config, "interface"));
				parts = partsOf(request, "POST", text(request, "endpoint") || known?.endpoint || "", []);
				const action = known?.actions.get(text(config, "operation")) ?? "";
				parts.headers.push({ key: "Content-Type", value: known?.twelve ? `application/soap+xml;charset=UTF-8${action ? `;action="${action}"` : ""}` : "text/xml;charset=UTF-8", on: true });
				if (!known?.twelve) parts.headers.push({ key: "SOAPAction", value: `"${action}"`, on: true });
			} else if (type === "restrequest") {
				request = child(config, "restRequest");
				const service = services.get(config.getAttribute("service"));
				const path = config.getAttribute("resourcePath") ?? "";
				const known = service?.methods.get(`${path}\n${config.getAttribute("methodName")}`) ?? [...(service?.methods.values() ?? [])].find((each) => each.path === path);
				const endpoint = text(request, "endpoint") || service?.endpoint || "";
				parts = partsOf(request, known?.verb ?? "GET", `${endpoint}${known?.path ?? path}`, known?.params ?? []);
			} else {
				const params = declared(config);
				parts = partsOf(config, config.getAttribute("method") ?? "GET", text(config, "endpoint"), params);
			}
			const step = { id: newId(), type: "request", name, assertions: assertionsOf(kids(request, "assertion")) };
			open.set(step.id, parts);
			propertyStepsOf.set(step.id, propertySteps);
			finish(step, propertySteps);
			return step;
		},
		/** A transfer to a request's parameter or address goes through a property the request then uses. */
		parameter(step, name, testCase) {
			const parts = open.get(step.id);
			const param = parts?.params.find((each) => each.name === name);
			if (!param && name !== "Endpoint") return null;
			const key = `${step.name}_${name}`.replace(/[^\p{L}\p{N}_]+/gu, "_");
			const token = `\${#TestCase#${key}}`;
			const before = param ? param.value : parts.base;
			if (before === token) return key;
			if (param) param.value = token;
			else {
				const path = parts.base.replace(/^\w+:\/\/[^/]*/, "");
				testCase.properties.push({ key, value: parts.base.slice(0, parts.base.length - path.length), on: true });
				parts.base = `${token}${path}`;
			}
			if (param) testCase.properties.push({ key, value: rewrite(before, propertyStepsOf.get(step.id)), on: true });
			finish(step, propertyStepsOf.get(step.id));
			return key;
		},
	};
	return { name: project.getAttribute("name") ?? "SoapUI", requests, variables: [], ...suitesOf(project, client, t) };
}
