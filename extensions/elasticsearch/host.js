import { connectionStore, newId } from "./connections.js";
import { authorization, baseUrl, request } from "./http.js";
import { translator } from "./i18n.js";
import { isReading, parseConsole } from "./requests.js";

const TOOL_TEXT = 40_000;

function normalize(raw = {}) {
	return {
		id: typeof raw.id === "string" && raw.id !== "" ? raw.id : newId(),
		name: String(raw.name ?? "").trim() || baseUrl(raw.url).replace(/^https?:\/\//, "") || "Elasticsearch",
		kind: raw.kind === "kibana" ? "kibana" : "direct",
		url: baseUrl(raw.url),
		auth: ["none", "basic", "bearer", "apikey"].includes(raw.auth) ? raw.auth : "none",
		user: String(raw.user ?? "").trim(),
		savePassword: raw.savePassword === true,
		password: String(raw.password ?? ""),
		token: String(raw.token ?? ""),
		readOnly: raw.readOnly === true,
	};
}

/** An error from Elasticsearch or OpenSearch, in a line. */
function failure(response) {
	const error = response.json?.error;
	if (error && typeof error === "object") {
		const root = error.root_cause?.[0];
		return `${error.type ?? "error"}: ${error.reason ?? root?.reason ?? JSON.stringify(error)}`;
	}
	if (typeof error === "string") return error;
	if (response.json?.message) return response.json.message;
	if (response.status === 401) return "401: the user, password or key was not accepted.";
	if (response.status === 403) return "403: this user may not do that.";
	return `${response.status}: ${response.text.slice(0, 300)}`;
}

export async function activate(kalem) {
	const t = translator(kalem.language);
	const store = await connectionStore(kalem, t, { normalize, secrets: ["password", "token"], needsSecret: (connection) => connection.auth !== "none" });
	/** id → { version, distribution, health } */
	const sessions = new Map();

	const snapshot = () => ({ type: "state", connections: store.view(), sessions: Object.fromEntries(sessions) });
	const push = () => kalem.ui.post(snapshot());

	/** One request to the cluster, straight or through Kibana's (or OpenSearch Dashboards') console proxy. */
	async function call(connection, method, path, body, given) {
		const used = store.resolved(connection, given);
		if (connection.auth !== "none" && !(connection.auth === "basic" ? used.password : used.token))
			throw Object.assign(new Error(t("Type the password or token of {0}: it is not saved.", connection.name)), { needsSecret: true });
		const headers = authorization(connection.auth, used.user, connection.auth === "basic" ? used.password : used.token);
		const path0 = path.startsWith("/") ? path : `/${path}`;
		const response =
			connection.kind === "kibana"
				? await request(kalem, `${connection.url}/api/console/proxy?path=${encodeURIComponent(path0)}&method=${encodeURIComponent(method)}`, {
						method: "POST",
						headers: { ...headers, "kbn-xsrf": "kalem", "osd-xsrf": "kalem" },
						body: body ?? "",
					})
				: await request(kalem, `${connection.url}${path0}`, { method, headers, body });
		return response;
	}

	async function json(connection, method, path, body) {
		const response = await call(connection, method, path, body);
		if (response.status >= 300) throw new Error(failure(response));
		return response.json;
	}

	async function connect(id, given) {
		const connection = store.get(id);
		try {
			const root = await call(connection, "GET", "/", undefined, given);
			if (root.status >= 300) throw new Error(failure(root));
			const health = await json(connection, "GET", "/_cluster/health");
			sessions.set(id, {
				version: root.json?.version?.number ?? "?",
				distribution: root.json?.version?.distribution === "opensearch" ? "OpenSearch" : "Elasticsearch",
				cluster: root.json?.cluster_name ?? health?.cluster_name ?? "",
				health: health?.status ?? "",
				nodes: health?.number_of_nodes ?? 0,
			});
			return sessions.get(id);
		} finally {
			await push();
		}
	}

	async function ensure(connection) {
		if (!sessions.has(connection.id)) await connect(connection.id);
	}

	function writable(connection, method, path) {
		if (connection.readOnly && !isReading(method, path)) throw new Error(t("{0} is read-only: {1} {2} changes data.", connection.name, method, path));
	}

	async function indices(connection, hidden) {
		await ensure(connection);
		const rows = await json(connection, "GET", `/_cat/indices${hidden ? "?expand_wildcards=all&" : "?"}format=json&bytes=b&h=index,health,status,docs.count,store.size,pri,rep`);
		const aliases = await json(connection, "GET", "/_cat/aliases?format=json&h=alias,index").catch(() => []);
		const streams = await json(connection, "GET", "/_data_stream").catch(() => ({ data_streams: [] }));
		return {
			indices: rows
				.map((row) => ({ name: row.index, health: row.health, status: row.status, docs: Number(row["docs.count"] ?? 0), size: Number(row["store.size"] ?? 0), shards: `${row.pri}/${row.rep}` }))
				.sort((a, b) => a.name.localeCompare(b.name)),
			aliases: [...new Set((aliases ?? []).map((row) => row.alias))].sort().map((name) => ({ name, indices: aliases.filter((row) => row.alias === name).map((row) => row.index) })),
			streams: (streams?.data_streams ?? []).map((stream) => ({ name: stream.name, indices: (stream.indices ?? []).length, health: String(stream.status ?? "").toLowerCase() })),
		};
	}

	/** A search: a query string (Lucene/KQL-like), or a JSON query (`{"query": …}` or a bare query). */
	function searchBody(text, { size = 50, from = 0, sort = "" } = {}) {
		const trimmed = String(text ?? "").trim();
		let body;
		if (trimmed.startsWith("{")) {
			const parsed = JSON.parse(trimmed);
			body = parsed.query || parsed.aggs || parsed.aggregations || parsed.sort || parsed.size !== undefined ? parsed : { query: parsed };
		} else {
			body = { query: trimmed === "" ? { match_all: {} } : { query_string: { query: trimmed } } };
		}
		if (body.size === undefined) body.size = size;
		if (body.from === undefined && from) body.from = from;
		if (body.sort === undefined && sort) body.sort = [{ [sort]: { order: "desc", unmapped_type: "date" } }];
		body.track_total_hits = true;
		return body;
	}

	async function search(connection, index, text, options) {
		await ensure(connection);
		const body = searchBody(text, options);
		const started = Date.now();
		const result = await json(connection, "POST", `/${encodeURIComponent(index)}/_search`, body);
		return {
			took: result.took ?? Date.now() - started,
			total: typeof result.hits?.total === "object" ? result.hits.total.value : (result.hits?.total ?? 0),
			relation: result.hits?.total?.relation ?? "eq",
			hits: (result.hits?.hits ?? []).map((hit) => ({ index: hit._index, id: hit._id, score: hit._score, source: hit._source ?? hit.fields ?? {}, sort: hit.sort })),
			aggregations: result.aggregations ?? null,
		};
	}

	/** The fields of an index's mapping, flattened: `user.name` → `keyword`. */
	async function fields(connection, index) {
		const mapping = await json(connection, "GET", `/${encodeURIComponent(index)}/_mapping`);
		const out = {};
		const walk = (properties, prefix) => {
			for (const [name, spec] of Object.entries(properties ?? {})) {
				const path = prefix ? `${prefix}.${name}` : name;
				if (spec.properties) walk(spec.properties, path);
				else out[path] = spec.type ?? "object";
			}
		};
		for (const each of Object.values(mapping ?? {})) walk(each.mappings?.properties, "");
		return { fields: out, mapping };
	}

	const ui = (name, handler) => kalem.ui.handle(name, handler);
	ui("state", async () => snapshot());
	ui("save", async (input) => {
		const saved = await store.save(input);
		sessions.delete(saved.id);
		await push();
		return saved.id;
	});
	ui("removeConnection", async ({ id }) => {
		sessions.delete(id);
		await store.remove(id);
		await push();
	});
	ui("test", async (input) => {
		const connection = normalize({ ...input, savePassword: true });
		const headers = authorization(connection.auth, connection.user, connection.auth === "basic" ? connection.password : connection.token);
		const response =
			connection.kind === "kibana"
				? await request(kalem, `${connection.url}/api/console/proxy?path=%2F&method=GET`, { method: "POST", headers: { ...headers, "kbn-xsrf": "kalem", "osd-xsrf": "kalem" }, body: "" })
				: await request(kalem, `${connection.url}/`, { headers });
		if (response.status >= 300) throw new Error(failure(response));
		const version = response.json?.version ?? {};
		return `${version.distribution === "opensearch" ? "OpenSearch" : "Elasticsearch"} ${version.number ?? "?"}${response.json?.cluster_name ? `, ${response.json.cluster_name}` : ""}`;
	});
	ui("connect", async ({ id, secret }) => {
		const connection = store.get(id);
		return connect(id, secret ? (connection.auth === "basic" ? { password: secret } : { token: secret }) : undefined);
	});
	ui("indices", async ({ id, hidden }) => indices(store.get(id), hidden === true));
	ui("search", async ({ id, index, query, size, from, sort }) => search(store.get(id), index, query, { size, from, sort }));
	ui("fields", async ({ id, index }) => fields(store.get(id), index));
	ui("settings", async ({ id, index }) => json(store.get(id), "GET", `/${encodeURIComponent(index)}/_settings`));
	ui("readOnly", async ({ id }) => store.get(id).readOnly);
	ui("saveDocument", async ({ id, index, docId, source }) => {
		const connection = store.get(id);
		const path = docId ? `/${encodeURIComponent(index)}/_doc/${encodeURIComponent(docId)}?refresh=wait_for` : `/${encodeURIComponent(index)}/_doc?refresh=wait_for`;
		writable(connection, docId ? "PUT" : "POST", path);
		return json(connection, docId ? "PUT" : "POST", path, JSON.parse(source));
	});
	ui("deleteDocument", async ({ id, index, docId }) => {
		const connection = store.get(id);
		const path = `/${encodeURIComponent(index)}/_doc/${encodeURIComponent(docId)}?refresh=wait_for`;
		writable(connection, "DELETE", path);
		return json(connection, "DELETE", path);
	});
	ui("deleteIndex", async ({ id, index }) => {
		const connection = store.get(id);
		writable(connection, "DELETE", `/${index}`);
		await json(connection, "DELETE", `/${encodeURIComponent(index)}`);
		await kalem.ui.closeEditor(`index:${id}:${index}`);
	});
	ui("console", async ({ id, text }) => {
		const connection = store.get(id);
		await ensure(connection);
		const [first] = parseConsole(text);
		if (!first) throw new Error(t("Write a request, e.g. GET /_cat/indices?v"));
		writable(connection, first.method, first.path);
		const started = Date.now();
		const response = await call(connection, first.method, first.path, first.body);
		return { status: response.status, ms: Date.now() - started, json: response.json, text: response.json === null ? response.text : null, request: `${first.method} ${first.path}` };
	});
	ui("loadConsole", async ({ id }) => (await kalem.storage.get(`console:${id}`)) ?? "GET /_cluster/health\n\nGET /_cat/indices?v&s=index\n\nPOST /_search\n{\n  \"query\": { \"match_all\": {} },\n  \"size\": 5\n}\n");
	ui("saveConsole", async ({ id, text }) => kalem.storage.set(`console:${id}`, String(text).slice(0, 200_000)));
	ui("openIndex", async ({ id, index }) => {
		const connection = store.get(id);
		await kalem.ui.openEditor("index", { key: `index:${id}:${index}`, title: index, tooltip: `${connection.name} › ${index}`, data: { id, index } });
	});
	ui("openConsole", async ({ id }) => {
		const connection = store.get(id);
		await kalem.ui.openEditor("console", { key: `console:${id}`, title: `${connection.name} — Console`, tooltip: connection.url, data: { id } });
	});
	ui("openBrowser", async ({ id }) => kalem.ui.openExternal(store.get(id).url));

	await kalem.commands.register("open", () => kalem.ui.showPane("clusters"));

	const connectionParam = { type: "string", description: "The connection's name (may be left out when there is only one)" };
	const clip = (text) => (text.length > TOOL_TEXT ? `${text.slice(0, TOOL_TEXT)}\n…` : text);
	await kalem.assistant.registerTool(
		{
			name: "es_indices",
			description: "The Elasticsearch/OpenSearch clusters set up in Kalem, or one cluster's indices (health, documents, size), aliases and data streams.",
			parameters: { type: "object", properties: { connection: connectionParam, filter: { type: "string" } }, required: [] },
		},
		async (input) => {
			if (store.all().length === 0) return "No Elasticsearch or OpenSearch cluster is set up.";
			const connection = store.find(input?.connection);
			const needle = String(input?.filter ?? "").toLowerCase();
			const found = await indices(connection, false);
			const session = sessions.get(connection.id);
			const lines = found.indices.filter((each) => each.name.toLowerCase().includes(needle)).map((each) => `${each.name}: ${each.health}, ${each.docs} docs, ${each.size} bytes`);
			const aliases = found.aliases.filter((each) => each.name.toLowerCase().includes(needle)).map((each) => `alias ${each.name} → ${each.indices.join(", ")}`);
			const streams = found.streams.filter((each) => each.name.toLowerCase().includes(needle)).map((each) => `data stream ${each.name} (${each.indices} backing indices)`);
			return [`${connection.name}: ${session.distribution} ${session.version}, ${session.health}${connection.readOnly ? ", read-only" : ""}`, ...lines, ...aliases, ...streams].join("\n");
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "es_search",
			description: "Searches an index, alias, data stream or pattern (logs-*) with a query string (status:500 AND service:api) or a JSON query (Query DSL, aggregations too). Returns the hits' sources and the total.",
			parameters: {
				type: "object",
				properties: { connection: connectionParam, index: { type: "string" }, query: { type: "string" }, size: { type: "number" }, sort: { type: "string", description: "A field to sort by, newest first (e.g. @timestamp)" } },
				required: ["index"],
			},
		},
		async (input) => {
			const result = await search(store.find(input?.connection), input.index, input.query ?? "", { size: Math.min(200, Number(input.size) || 20), sort: input.sort ?? "" });
			const lines = [`${result.total}${result.relation === "gte" ? "+" : ""} hits (${result.took} ms)`, ...result.hits.map((hit) => `[${hit.index}/${hit.id}] ${JSON.stringify(hit.source)}`)];
			if (result.aggregations) lines.push(`aggregations: ${JSON.stringify(result.aggregations, null, 1)}`);
			return clip(lines.join("\n"));
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "es_mapping",
			description: "An index's fields and their types.",
			parameters: { type: "object", properties: { connection: connectionParam, index: { type: "string" } }, required: ["index"] },
		},
		async (input) => {
			const found = await fields(store.find(input?.connection), input.index);
			return clip(Object.entries(found.fields).map(([name, type]) => `${name}: ${type}`).join("\n") || "No fields.");
		},
	);
	const sendTool = async (input, allowWrite) => {
		const connection = store.find(input?.connection);
		await ensure(connection);
		const method = String(input.method).toUpperCase();
		if (!allowWrite && !isReading(method, input.path)) throw new Error(`${method} ${input.path} changes data: use es_write, which the user approves.`);
		writable(connection, method, input.path);
		const response = await call(connection, method, input.path, input.body ? input.body : undefined);
		return clip(`${response.status}\n${response.json === null ? response.text : JSON.stringify(response.json, null, 1)}`);
	};
	const requestParameters = { type: "object", properties: { connection: connectionParam, method: { type: "string" }, path: { type: "string" }, body: { type: "string" } }, required: ["method", "path"] };
	await kalem.assistant.registerTool(
		{
			name: "es_request",
			description: "Sends a request that only reads to the cluster's REST API (as in Kibana's Dev Tools): GET /_cat/shards?v, GET /index/_doc/1, POST /index/_count… Requests that change data are refused here: use es_write.",
			parameters: requestParameters,
		},
		(input) => sendTool(input, false),
	);
	await kalem.assistant.registerTool(
		{
			name: "es_write",
			description: "Sends a request that changes data (PUT /index/_doc/1, POST /index/_update_by_query, DELETE /index…). The user is asked first; read-only connections refuse it.",
			parameters: requestParameters,
			writes: true,
		},
		(input) => sendTool(input, true),
	);
}
