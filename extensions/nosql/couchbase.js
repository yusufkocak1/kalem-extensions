/** Couchbase Server (and Capella) through its REST APIs: cluster management for buckets, scopes and collections, and the query service for documents and SQL++. */

import { exactJson } from "./layout-json.js";

export const quoteName = (name) => `\`${String(name).replaceAll("`", "``")}\``;
export const keyspace = (bucket, scope = "_default", collection = "_default") => `${quoteName(bucket)}.${quoteName(scope)}.${quoteName(collection)}`;

const READING = /^\s*(?:select|with|explain|infer|advise)\b/i;
export const isReadOnlyStatement = (statement) => READING.test(String(statement ?? "").replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*/g, ""));

/** The addresses of a connection: `couchbases://host`, `couchbase://host`, `http(s)://host:port` or a bare host. */
export function endpoints(connection) {
	let text = String(connection.host ?? "").trim();
	let tls = connection.tls === true;
	if (/^couchbases:\/\//i.test(text)) tls = true;
	if (/^https:\/\//i.test(text)) tls = true;
	const explicitPort = /^https?:\/\//i.test(text) ? (/:(\d+)(?:\/|$)/.exec(text.replace(/^https?:\/\//i, "x://"))?.[1] ?? null) : null;
	text = text.replace(/^(couchbases?|https?):\/\//i, "").replace(/[/?].*$/, "").split(",")[0];
	const host = text.replace(/:\d+$/, "");
	if (!host) throw new Error("Give the Couchbase host.");
	const scheme = tls ? "https" : "http";
	const management = Number(connection.managementPort) || Number(explicitPort) || (tls ? 18091 : 8091);
	const query = Number(connection.queryPort) || (tls ? 18093 : 8093);
	return { management: `${scheme}://${host}:${management}`, query: `${scheme}://${host}:${query}` };
}

export function couchbaseClient(kalem, connection, password, t) {
	const { management, query } = endpoints(connection);
	const auth = connection.user ? { Authorization: `Basic ${btoa(String.fromCharCode(...new TextEncoder().encode(`${connection.user}:${password ?? ""}`)))}` } : {};

	async function call(url, init = {}, parse = JSON.parse) {
		let response;
		try {
			response = await kalem.http.fetch(url, { ...init, headers: { Accept: "application/json", ...auth, ...(init.headers ?? {}) }, timeoutMs: init.timeoutMs ?? 30_000 });
		} catch (error) {
			throw new Error(t("Couchbase could not be reached at {0}: {1}", url.replace(/\/[^/]*$/, ""), error.message));
		}
		if (response.status === 401) throw new Error(t("Couchbase refused the user name or password."));
		let body = null;
		try {
			body = response.body ? parse(response.body) : null;
		} catch {
			if (!response.ok) throw new Error(`${response.status} ${response.statusText}: ${response.body.slice(0, 300)}`);
			throw new Error(t("{0} is not answering as Couchbase does.", url));
		}
		return { response, body };
	}

	async function rest(path) {
		const { response, body } = await call(`${management}${path}`);
		if (!response.ok) throw new Error(body?.errors ? JSON.stringify(body.errors) : `${response.status} ${response.statusText}`);
		return body;
	}

	/** One SQL++ statement; `readonly` makes the query service refuse anything that changes data. */
	async function run(statement, { args, readonly = false, timeout = "75s" } = {}) {
		const started = Date.now();
		const { body } = await call(`${query}/query/service`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ statement, ...(args ? { args } : {}), ...(readonly ? { readonly: true } : {}), timeout, client_context_id: `kalem-${started}` }),
			timeoutMs: 90_000,
		}, exactJson);
		if (body?.errors?.length) {
			const [first] = body.errors;
			throw Object.assign(new Error(`${first.msg}${first.code ? ` (${first.code})` : ""}`), { code: first.code });
		}
		return { rows: body?.results ?? [], metrics: body?.metrics ?? {}, status: body?.status ?? "success", warnings: (body?.warnings ?? []).map((each) => each.msg), ms: Date.now() - started };
	}

	return {
		endpoints: { management, query },
		async info() {
			const pools = await rest("/pools");
			return { version: String(pools.implementationVersion ?? "").replace(/-.*$/, ""), edition: /enterprise/i.test(pools.implementationVersion ?? "") ? "Enterprise" : "" };
		},
		async buckets() {
			const list = await rest("/pools/default/buckets");
			return list.map((each) => ({ name: each.name, items: each.basicStats?.itemCount ?? null, type: each.bucketType ?? "", quotaUsed: each.basicStats?.quotaPercentUsed ?? null }));
		},
		async scopes(bucket) {
			const reply = await rest(`/pools/default/buckets/${encodeURIComponent(bucket)}/scopes`);
			return (reply.scopes ?? []).map((scope) => ({ name: scope.name, collections: (scope.collections ?? []).map((each) => each.name).sort() })).sort((a, b) => (a.name === "_default" ? -1 : b.name === "_default" ? 1 : a.name.localeCompare(b.name)));
		},
		run,
		async documents({ bucket, scope, collection, limit = 50, offset = 0, where = "" }) {
			const condition = String(where ?? "").trim();
			const reply = await run(`SELECT META(d).id AS id, d AS doc FROM ${keyspace(bucket, scope, collection)} AS d${condition ? ` WHERE ${condition}` : ""} ORDER BY META(d).id LIMIT ${Number(limit) + 1} OFFSET ${Number(offset) || 0}`, { readonly: true });
			return { documents: reply.rows.slice(0, limit), more: reply.rows.length > limit, ms: reply.ms };
		},
		async get({ bucket, scope, collection, key }) {
			const reply = await run(`SELECT META(d).id AS id, d AS doc FROM ${keyspace(bucket, scope, collection)} AS d USE KEYS $1`, { args: [key], readonly: true });
			return reply.rows[0] ?? null;
		},
		async upsert({ bucket, scope, collection, key, document }) {
			await run(`UPSERT INTO ${keyspace(bucket, scope, collection)} (KEY, VALUE) VALUES ($1, $2)`, { args: [key, document] });
			return true;
		},
		async remove({ bucket, scope, collection, key }) {
			const reply = await run(`DELETE FROM ${keyspace(bucket, scope, collection)} USE KEYS $1 RETURNING META().id`, { args: [key] });
			return reply.rows.length;
		},
		async indexes({ bucket, scope, collection }) {
			const reply = await run("SELECT idx.* FROM system:indexes AS idx WHERE idx.bucket_id = $1 OR idx.keyspace_id = $1", { args: [bucket], readonly: true });
			const isDefault = scope === "_default" && collection === "_default";
			return reply.rows.filter((each) => (each.bucket_id ? each.scope_id === scope && each.keyspace_id === collection : isDefault && each.keyspace_id === bucket));
		},
		createPrimaryIndex: ({ bucket, scope, collection }) => run(`CREATE PRIMARY INDEX ON ${keyspace(bucket, scope, collection)}`),
	};
}
