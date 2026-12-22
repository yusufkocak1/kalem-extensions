import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

type Doc = Record<string, unknown>;

/**
 * A stand-in Elasticsearch 8 (and a Kibana in front of it, at /api/console/proxy): the requests
 * Kalem's extension sends, on two indices kept in memory. Basic sign-in elastic:secret.
 */
export async function fakeElasticsearch() {
	const indices = new Map<string, Map<string, Doc>>([
		[
			"logs-2026.11",
			new Map<string, Doc>([
				["a1", { "@timestamp": "2026-11-20T10:00:00Z", level: "INFO", service: "api", message: "started" }],
				["a2", { "@timestamp": "2026-11-20T10:05:00Z", level: "ERROR", service: "api", message: "disk full" }],
				["a3", { "@timestamp": "2026-11-20T10:01:00Z", level: "WARN", service: "web", message: "slow request" }],
			]),
		],
		["orders", new Map<string, Doc>([["1", { customer: "Ada", total: 42 }]])],
		[".kibana_1", new Map<string, Doc>()],
	]);
	const requests: { method: string; path: string; body: string; via: string }[] = [];
	let next = 100;

	const mappingOf = (name: string) =>
		name.startsWith("logs")
			? { "@timestamp": { type: "date" }, level: { type: "keyword" }, service: { type: "keyword" }, message: { type: "text" } }
			: { customer: { type: "keyword" }, total: { type: "long" } };

	const matches = (doc: Doc, query: Record<string, unknown>): boolean => {
		if ("match_all" in query) return true;
		const text = (query.query_string as { query: string } | undefined)?.query ?? "";
		return text.split(/\s+AND\s+/).every((part) => {
			const [field, value] = part.includes(":") ? part.split(":") : ["", part];
			const wanted = value.replace(/"/g, "").toLowerCase();
			return field ? String(doc[field] ?? "").toLowerCase() === wanted : JSON.stringify(doc).toLowerCase().includes(wanted);
		});
	};

	function route(method: string, path: string, body: string): [number, unknown] {
		const [pathname, search = ""] = path.split("?");
		const params = new URLSearchParams(search);
		const parts = pathname.split("/").filter(Boolean).map(decodeURIComponent);
		if (parts.length === 0) return [200, { name: "node-1", cluster_name: "logs", version: { number: "8.15.0", build_flavor: "default" }, tagline: "You Know, for Search" }];
		if (pathname === "/_cluster/health") return [200, { cluster_name: "logs", status: "green", number_of_nodes: 1 }];
		if (pathname === "/_cat/indices") {
			const all = params.get("expand_wildcards") === "all";
			return [200, [...indices].filter(([name]) => all || !name.startsWith(".")).map(([name, docs]) => ({ index: name, health: name === "orders" ? "yellow" : "green", status: "open", "docs.count": String(docs.size), "store.size": String(docs.size * 1000), pri: "1", rep: "1" }))];
		}
		if (pathname === "/_cat/aliases") return [200, [{ alias: "current-logs", index: "logs-2026.11" }]];
		if (pathname === "/_data_stream") return [200, { data_streams: [] }];
		const [name, action, id] = parts;
		if (name.includes("*") && action === "_search") {
			const pattern = new RegExp(`^${name.replace(/[.]/g, "\\.").replace(/\*/g, ".*")}$`);
			const request = body ? JSON.parse(body) : {};
			let hits = [...indices]
				.filter(([each]) => pattern.test(each))
				.flatMap(([each, docs]) => [...docs].map(([key, doc]) => ({ index: each, key, doc })))
				.filter((hit) => matches(hit.doc, request.query ?? { match_all: {} }));
			const sort = request.sort?.[0] ? Object.keys(request.sort[0])[0] : null;
			if (sort) hits = hits.sort((a, b) => String(b.doc[sort] ?? "").localeCompare(String(a.doc[sort] ?? "")));
			return [200, { took: 3, hits: { total: { value: hits.length, relation: "eq" }, hits: hits.slice(0, request.size ?? 10).map((hit) => ({ _index: hit.index, _id: hit.key, _score: 1, _source: hit.doc })) } }];
		}
		const index = indices.get(name === "current-logs" ? "logs-2026.11" : name);
		if (method === "DELETE" && parts.length === 1) {
			if (!index) return [404, { error: { type: "index_not_found_exception", reason: `no such index [${name}]` }, status: 404 }];
			indices.delete(name);
			return [200, { acknowledged: true }];
		}
		if (!index) return [404, { error: { root_cause: [], type: "index_not_found_exception", reason: `no such index [${name}]` }, status: 404 }];
		const real = name === "current-logs" ? "logs-2026.11" : name;
		if (action === "_mapping") return [200, { [real]: { mappings: { properties: mappingOf(real) } } }];
		if (action === "_settings") return [200, { [real]: { settings: { index: { number_of_shards: "1", number_of_replicas: "1" } } } }];
		if (action === "_search") {
			const request = body ? JSON.parse(body) : {};
			let hits = [...index].filter(([, doc]) => matches(doc, request.query ?? { match_all: {} }));
			const sort = request.sort?.[0] ? Object.keys(request.sort[0])[0] : null;
			if (sort) hits = hits.sort(([, a], [, b]) => String(b[sort] ?? "").localeCompare(String(a[sort] ?? "")));
			const from = request.from ?? 0;
			return [200, { took: 3, hits: { total: { value: hits.length, relation: "eq" }, hits: hits.slice(from, from + (request.size ?? 10)).map(([key, source]) => ({ _index: real, _id: key, _score: 1, _source: source })) } }];
		}
		if (action === "_doc" && method === "PUT" && id) {
			index.set(id, JSON.parse(body));
			return [200, { _id: id, result: "updated" }];
		}
		if (action === "_doc" && method === "POST") {
			const key = String(next++);
			index.set(key, JSON.parse(body));
			return [201, { _id: key, result: "created" }];
		}
		if (action === "_doc" && method === "DELETE" && id) {
			index.delete(id);
			return [200, { _id: id, result: "deleted" }];
		}
		if (action === "_doc" && method === "GET" && id) return index.has(id) ? [200, { _index: real, _id: id, found: true, _source: index.get(id) }] : [404, { found: false }];
		return [400, { error: { type: "illegal_argument_exception", reason: `no handler for ${method} ${pathname}` }, status: 400 }];
	}

	const reply = (response: ServerResponse, status: number, value: unknown) => {
		response.writeHead(status, { "Content-Type": "application/json" });
		response.end(JSON.stringify(value));
	};

	let held: { text: string; until: Promise<void> } | null = null;
	const server = createServer(async (request: IncomingMessage, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const body = Buffer.concat(chunks).toString();
		if (request.headers.authorization !== `Basic ${Buffer.from("elastic:secret").toString("base64")}`) {
			return reply(response, 401, { error: { type: "security_exception", reason: "unable to authenticate user [elastic] for REST request [/]" }, status: 401 });
		}
		const url = new URL(request.url ?? "/", "http://localhost");
		if (url.pathname === "/api/console/proxy") {
			if (request.method !== "POST" || !request.headers["kbn-xsrf"]) return reply(response, 400, { message: "Request must contain a kbn-xsrf header." });
			const method = url.searchParams.get("method") ?? "GET";
			const path = url.searchParams.get("path") ?? "/";
			requests.push({ method, path, body, via: "kibana" });
			const [status, value] = route(method, path, body);
			return reply(response, status, value);
		}
		requests.push({ method: request.method ?? "GET", path: request.url ?? "/", body, via: "direct" });
		const [status, value] = route(request.method ?? "GET", request.url ?? "/", body);
		if (held && body.includes(held.text)) {
			const { until } = held;
			held = null;
			await until;
		}
		reply(response, status, value);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		requests,
		/** Keeps the answer to the next request that has `text` in it back, until the function returned is called. */
		hold: (text: string) => {
			let release = () => {};
			held = { text, until: new Promise<void>((resolve) => (release = resolve)) };
			return release;
		},
		doc: (index: string, id: string) => indices.get(index)?.get(id),
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}
