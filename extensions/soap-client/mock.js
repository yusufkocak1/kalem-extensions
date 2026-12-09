import { bodyOf, elementsOf, parseXml } from "./schema.js";

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const newId = (prefix) => `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** The request's first element in the Body, which tells operations apart on one endpoint. */
export function requestElement(envelope) {
	try {
		const body = bodyOf(parseXml(envelope).doc);
		return body ? (elementsOf(body)[0]?.localName ?? "") : "";
	} catch {
		return "";
	}
}

export function pathOf(endpoint) {
	try {
		return new URL(endpoint).pathname || "/";
	} catch {
		return "/";
	}
}

/** A mock-server route that answers this SOAP request with the given response. */
export function mockRoute({ name, endpoint, envelope, version, status, body }) {
	const element = requestElement(envelope);
	return {
		id: newId("r"),
		name,
		enabled: true,
		method: "POST",
		path: pathOf(endpoint),
		query: [],
		headers: [],
		bodyContains: element ? `/<([\\w.-]+:)?${escapeRegex(element)}[\\s/>]/` : "",
		response: {
			status: Number(status) || 200,
			headers: [
				{
					name: "Content-Type",
					value: version === "1.2" ? "application/soap+xml; charset=utf-8" : "text/xml; charset=utf-8",
					enabled: true,
				},
			],
			body,
			delayMs: 0,
			template: false,
		},
	};
}

/** Adds the route to the server, replacing one that matches the same requests. */
export function upsertRoute(server, route) {
	const routes = Array.isArray(server.routes) ? server.routes : [];
	const index = routes.findIndex(
		(each) => each.method === route.method && each.path === route.path && each.bodyContains === route.bodyContains,
	);
	if (index === -1) return { ...server, routes: [...routes, route] };
	const next = [...routes];
	next[index] = { ...route, id: routes[index].id };
	return { ...server, routes: next, replaced: true };
}
