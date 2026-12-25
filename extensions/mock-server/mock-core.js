/** What a mock server answers: its routes matched against a request, and the response's templates. */

export const METHODS = ["ANY", "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
export const STORE_VERSION = 1;

let counter = 0;
export const newId = (prefix) =>
	`${prefix}${Date.now().toString(36)}${(++counter).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const text = (value, fallback = "") => (typeof value === "string" ? value : fallback);
const pairs = (raw) =>
	(Array.isArray(raw) ? raw : [])
		.map((each) => ({
			name: text(each?.name).trim(),
			value: text(each?.value),
			enabled: each?.enabled !== false,
		}))
		.filter((each) => each.name !== "" || each.value !== "");

export function normalizeRoute(raw = {}) {
	const method = text(raw.method, "GET").toUpperCase();
	const response = raw.response ?? {};
	const status = Number(response.status);
	return {
		id: text(raw.id) || newId("r"),
		name: text(raw.name),
		enabled: raw.enabled !== false,
		method: METHODS.includes(method) ? method : "GET",
		path: normalizePath(text(raw.path, "/")),
		query: pairs(raw.query),
		headers: pairs(raw.headers),
		bodyContains: text(raw.bodyContains),
		response: {
			status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : 200,
			headers: pairs(response.headers),
			body: text(response.body),
			delayMs: Math.max(0, Math.min(120_000, Number(response.delayMs) || 0)),
			template: response.template !== false,
		},
	};
}

export function normalizeServer(raw = {}) {
	const port = Number(raw.port);
	return {
		id: text(raw.id) || newId("s"),
		name: text(raw.name).trim() || "Mock",
		host: raw.host === "0.0.0.0" ? "0.0.0.0" : "127.0.0.1",
		port: Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 8089,
		proxyTo: text(raw.proxyTo).trim(),
		cors: raw.cors !== false,
		autoStart: raw.autoStart === true,
		routes: (Array.isArray(raw.routes) ? raw.routes : []).map(normalizeRoute),
	};
}

/** The servers of a mocks.json. Throws when it is not JSON, as after a merge: it is not to be written over. */
export function parseStore(json) {
	const raw = JSON.parse(json.trim() || "{}");
	return { version: STORE_VERSION, servers: (Array.isArray(raw.servers) ? raw.servers : []).map(normalizeServer) };
}

export const normalizePath = (path) => {
	const trimmed = path.trim();
	if (trimmed === "") return "/";
	return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
};

/** `/users/{id}`, `/users/:id`, `*` (one segment) and `**` (the rest) → a matcher. */
export function compilePath(pattern) {
	const source = normalizePath(pattern).split("?")[0];
	const names = [];
	let regex = "";
	const segments = source.split("/").slice(1);
	segments.forEach((segment, index) => {
		if (segment === "**") {
			regex += index === segments.length - 1 ? "(?:/.*)?" : "(?:/.*)?";
			names.push("**");
			return;
		}
		regex += "/";
		let at = 0;
		const token = /\{([A-Za-z_][\w-]*)\}|:([A-Za-z_][\w-]*)|\*/g;
		let match = token.exec(segment);
		while (match !== null) {
			regex += escapeRegex(segment.slice(at, match.index));
			if (match[0] === "*") {
				regex += "[^/]*";
			} else {
				names.push(match[1] ?? match[2]);
				regex += "([^/]+)";
			}
			at = match.index + match[0].length;
			match = token.exec(segment);
		}
		regex += escapeRegex(segment.slice(at));
	});
	const compiled = new RegExp(`^${regex === "" ? "/" : regex}/?$`);
	return (path) => {
		const found = compiled.exec(path);
		if (found === null) return null;
		const params = {};
		let group = 1;
		for (const name of names) {
			if (name === "**") continue;
			params[name] = safeDecode(found[group++] ?? "");
		}
		return params;
	};
}

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const safeDecode = (value) => {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
};

export function parseQuery(query) {
	const result = {};
	for (const [name, value] of new URLSearchParams(query ?? "")) {
		if (!(name in result)) result[name] = value;
	}
	return result;
}

/** Header names as they came, folded to lowercase; each value joined. */
export function headerMap(headers) {
	const result = {};
	for (const [name, value] of Object.entries(headers ?? {})) {
		result[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
	}
	return result;
}

const valueMatches = (expected, actual) => {
	if (actual === undefined) return false;
	if (expected === "*" || expected === "") return true;
	if (expected.length > 2 && expected.startsWith("/") && expected.endsWith("/")) {
		try {
			return new RegExp(expected.slice(1, -1)).test(actual);
		} catch {
			return false;
		}
	}
	return actual === expected;
};

/** The first enabled route that answers the request, with its path parameters. */
export function findRoute(routes, request) {
	const query = parseQuery(request.query);
	const headers = headerMap(request.headers);
	for (const route of routes) {
		if (!route.enabled) continue;
		if (route.method !== "ANY" && route.method !== request.method) continue;
		const params = compilePath(route.path)(request.path);
		if (params === null) continue;
		if (route.query.some((each) => each.enabled && !valueMatches(each.value, query[each.name]))) continue;
		if (
			route.headers.some(
				(each) => each.enabled && !valueMatches(each.value, headers[each.name.toLowerCase()]),
			)
		)
			continue;
		if (route.bodyContains !== "" && !valueMatches(bodyPattern(route.bodyContains), request.body ?? ""))
			continue;
		return { route, params };
	}
	return null;
}

const bodyPattern = (contains) =>
	contains.length > 2 && contains.startsWith("/") && contains.endsWith("/")
		? contains
		: `/${escapeRegex(contains)}/`;

/** `a.b[0].c` in a parsed JSON value. */
export function pick(value, path) {
	let current = value;
	for (const part of path.split(/\.|\[(\d+)\]/).filter((each) => each !== undefined && each !== "")) {
		if (current === null || typeof current !== "object") return undefined;
		current = current[part];
	}
	return current;
}

const uuid = () =>
	globalThis.crypto?.randomUUID?.() ??
	"xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
		const r = (Math.random() * 16) | 0;
		return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
	});

/**
 * Fills `{{…}}` in a response: path.id, query.page, header.Authorization, body, body.user.name,
 * method, path, url, uuid, now, timestamp, randomInt 1 100. What it does not know stays as written.
 */
export function render(template, context) {
	let json;
	const parsed = () => {
		if (json === undefined) {
			try {
				json = JSON.parse(context.body ?? "");
			} catch {
				json = null;
			}
		}
		return json;
	};
	const headers = headerMap(context.headers);
	const query = parseQuery(context.query);
	return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (whole, expression) => {
		const [name, ...args] = expression.split(/\s+/);
		const value = (() => {
			if (name === "uuid") return uuid();
			if (name === "now") return new Date().toISOString();
			if (name === "timestamp") return String(Date.now());
			if (name === "method") return context.method;
			if (name === "path") return context.path;
			if (name === "url") return context.path + (context.query ? `?${context.query}` : "");
			if (name === "body") return context.body ?? "";
			if (name === "randomInt") {
				const low = Number(args[0] ?? 0);
				const high = Number(args[1] ?? 100);
				return String(Math.floor(low + Math.random() * (high - low + 1)));
			}
			const dot = name.indexOf(".");
			if (dot === -1) return undefined;
			const scope = name.slice(0, dot);
			const key = name.slice(dot + 1);
			if (scope === "path") return context.params?.[key];
			if (scope === "query") return query[key];
			if (scope === "header") return headers[key.toLowerCase()];
			if (scope === "body") {
				const found = pick(parsed(), key);
				return found === undefined ? undefined : typeof found === "string" ? found : JSON.stringify(found);
			}
			return undefined;
		})();
		return value === undefined ? whole : value;
	});
}

const CORS_HEADERS = (request) => {
	const headers = headerMap(request.headers);
	return [
		{ name: "Access-Control-Allow-Origin", value: headers.origin ?? "*" },
		{ name: "Access-Control-Allow-Credentials", value: "true" },
		{
			name: "Access-Control-Allow-Methods",
			value: headers["access-control-request-method"] ?? "GET, POST, PUT, PATCH, DELETE, OPTIONS",
		},
		{ name: "Access-Control-Allow-Headers", value: headers["access-control-request-headers"] ?? "*" },
		{ name: "Access-Control-Expose-Headers", value: "*" },
	].map((each) => ({ ...each, enabled: true }));
};

const guessType = (body) => {
	const trimmed = body.trimStart();
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) return "application/json; charset=utf-8";
	if (trimmed.startsWith("<")) return /^<(?:!doctype html|html)/i.test(trimmed) ? "text/html; charset=utf-8" : "application/xml; charset=utf-8";
	return "text/plain; charset=utf-8";
};

/**
 * What the server does with a request: `{ op: "respond", … }` from a route, `{ op: "proxy" }`
 * to the real service, or a 404 that says which routes there are.
 */
export function answer(server, request) {
	const cors = server.cors ? CORS_HEADERS(request) : [];
	const headersOut = (list) => {
		const out = {};
		for (const each of list) {
			if (!each.enabled || each.name === "") continue;
			out[each.name] = out[each.name] ? [...[out[each.name]].flat(), each.value] : each.value;
		}
		return out;
	};
	if (
		server.cors &&
		request.method === "OPTIONS" &&
		headerMap(request.headers)["access-control-request-method"] !== undefined
	) {
		const own = findRoute(server.routes, request);
		if (own === null || own.route.method === "ANY")
			return { op: "respond", status: 204, headers: headersOut(cors), body: "", delayMs: 0, route: null, kind: "cors" };
	}
	const found = findRoute(server.routes, request);
	if (found !== null) {
		const { route, params } = found;
		const context = { ...request, params };
		const fill = (value) => (route.response.template ? render(value, context) : value);
		const body = fill(route.response.body);
		const list = route.response.headers.map((each) => ({ ...each, value: fill(each.value) }));
		if (body !== "" && !list.some((each) => each.enabled && each.name.toLowerCase() === "content-type"))
			list.push({ name: "Content-Type", value: guessType(body), enabled: true });
		const own = new Set(list.filter((each) => each.enabled).map((each) => each.name.toLowerCase()));
		return {
			op: "respond",
			status: route.response.status,
			headers: headersOut([...cors.filter((each) => !own.has(each.name.toLowerCase())), ...list]),
			body,
			delayMs: route.response.delayMs,
			route: route.id,
			kind: "mock",
			params,
		};
	}
	if (server.proxyTo !== "") return { op: "proxy", target: server.proxyTo, delayMs: 0, route: null, kind: "proxy" };
	return {
		op: "respond",
		status: 404,
		headers: headersOut([...cors, { name: "Content-Type", value: "application/json; charset=utf-8", enabled: true }]),
		body: `${JSON.stringify(
			{
				error: "No mock matches this request",
				method: request.method,
				path: request.path,
				routes: server.routes.filter((each) => each.enabled).map((each) => `${each.method} ${each.path}`),
			},
			null,
			2,
		)}\n`,
		delayMs: 0,
		route: null,
		kind: "unmatched",
	};
}

/** A route that answers as a logged request was answered (by the real service, through the proxy). */
export function routeFromEntry(entry) {
	const skip = new Set(["content-length", "transfer-encoding", "connection", "date", "keep-alive", "server"]);
	const headers = Object.entries(entry.response?.headers ?? {})
		.filter(([name]) => !skip.has(name.toLowerCase()) && !name.toLowerCase().startsWith("access-control-"))
		.map(([name, value]) => ({ name, value: Array.isArray(value) ? value.join(", ") : String(value), enabled: true }));
	return normalizeRoute({
		name: "",
		method: entry.method,
		path: entry.path,
		response: {
			status: entry.response?.status ?? 200,
			headers,
			body: entry.response?.base64 ? "" : (entry.response?.body ?? ""),
			template: false,
		},
	});
}

const exampleOf = (schema, spec, depth = 0) => {
	if (!schema || depth > 6) return null;
	if (schema.$ref) return exampleOf(refOf(spec, schema.$ref), spec, depth + 1);
	if (schema.example !== undefined) return schema.example;
	if (schema.default !== undefined) return schema.default;
	if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
	const pickFirst = schema.oneOf ?? schema.anyOf;
	if (Array.isArray(pickFirst) && pickFirst.length > 0) return exampleOf(pickFirst[0], spec, depth + 1);
	if (Array.isArray(schema.allOf))
		return Object.assign({}, ...schema.allOf.map((each) => exampleOf(each, spec, depth + 1) ?? {}));
	const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
	if (type === "array") return [exampleOf(schema.items, spec, depth + 1)];
	if (type === "object" || schema.properties) {
		const out = {};
		for (const [name, property] of Object.entries(schema.properties ?? {}))
			out[name] = exampleOf(property, spec, depth + 1);
		return out;
	}
	if (type === "integer" || type === "number") return 0;
	if (type === "boolean") return true;
	if (type === "string") {
		if (schema.format === "date-time") return "2026-01-01T00:00:00Z";
		if (schema.format === "date") return "2026-01-01";
		if (schema.format === "uuid") return "00000000-0000-0000-0000-000000000000";
		if (schema.format === "email") return "user@example.com";
		return "string";
	}
	return null;
};

const refOf = (spec, ref) =>
	String(ref)
		.replace(/^#\//, "")
		.split("/")
		.map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"))
		.reduce((value, part) => (value === undefined || value === null ? undefined : value[part]), spec);

/** Routes for each operation of an OpenAPI 3 or Swagger 2 document (JSON), answering with its example. */
export function routesFromOpenApi(json) {
	const spec = typeof json === "string" ? JSON.parse(json) : json;
	if (!spec || typeof spec.paths !== "object") throw new Error("This is not an OpenAPI or Swagger document: it has no paths.");
	const base = (() => {
		if (spec.swagger && spec.basePath) return spec.basePath.replace(/\/$/, "");
		const server = spec.servers?.[0]?.url;
		if (typeof server !== "string") return "";
		try {
			return new URL(server, "http://x").pathname.replace(/\/$/, "");
		} catch {
			return "";
		}
	})();
	const routes = [];
	for (const [path, item] of Object.entries(spec.paths)) {
		for (const method of ["get", "post", "put", "patch", "delete", "head", "options"]) {
			const operation = item?.[method];
			if (!operation) continue;
			const codes = Object.keys(operation.responses ?? {});
			const code = codes.find((each) => /^2\d\d$/.test(each)) ?? codes.find((each) => /^\d{3}$/.test(each)) ?? "200";
			let response = operation.responses?.[code] ?? {};
			if (response.$ref) response = refOf(spec, response.$ref) ?? {};
			let body = "";
			let type = "application/json";
			if (response.content) {
				const types = Object.keys(response.content);
				type = types.find((each) => each.includes("json")) ?? types[0] ?? type;
				const media = response.content[type] ?? {};
				const example =
					media.example ??
					Object.values(media.examples ?? {})[0]?.value ??
					exampleOf(media.schema, spec);
				if (example !== null && example !== undefined)
					body = typeof example === "string" && !type.includes("json") ? example : JSON.stringify(example, null, 2);
			} else if (response.schema || response.examples) {
				const example = Object.values(response.examples ?? {})[0] ?? exampleOf(response.schema, spec);
				if (example !== null && example !== undefined) body = JSON.stringify(example, null, 2);
			}
			routes.push(
				normalizeRoute({
					name: operation.summary ?? operation.operationId ?? "",
					method: method.toUpperCase(),
					path: `${base}${path}`,
					response: {
						status: Number(code) || 200,
						headers: body === "" ? [] : [{ name: "Content-Type", value: type }],
						body,
						template: true,
					},
				}),
			);
		}
	}
	return routes;
}
