/** The web services beside a Kafka cluster: Schema Registry, Kafka Connect and ksqlDB, through `kalem.http.fetch`. */

function base64(text) {
	let binary = "";
	for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
	return btoa(binary);
}

export const baseUrl = (text) => {
	const trimmed = String(text ?? "").trim().replace(/\/+$/, "");
	if (trimmed === "") return "";
	return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
};

/** A client for one service: `call(method, path, body)` → its JSON, or an error that says what the service answered. */
export function service(kalem, t, { name, url, user, password, accept = "application/json", contentType = "application/json" }) {
	const root = baseUrl(url);
	const headers = { Accept: accept };
	if (user) headers.Authorization = `Basic ${base64(`${user}:${password ?? ""}`)}`;
	async function call(method, path, body, { timeoutMs = 30_000, raw = false } = {}) {
		if (!root) throw new Error(t("{0} is not set up for this connection: add its address in the connection's settings.", name));
		let response;
		try {
			response = await kalem.http.fetch(`${root}${path}`, {
				method,
				headers: body === undefined ? headers : { ...headers, "Content-Type": contentType },
				body: body === undefined ? null : JSON.stringify(body),
				timeoutMs,
			});
		} catch (error) {
			throw new Error(`${name}: ${String(error?.message ?? error).replace(/^(?:Error: )+/, "")}`);
		}
		let json = null;
		try {
			json = response.body === "" ? null : JSON.parse(response.body);
		} catch {
			// Not JSON.
		}
		if (!response.ok) {
			const message = json?.message ?? json?.error_message ?? json?.error ?? (response.body || response.statusText);
			const error = new Error(
				response.status === 401 || response.status === 403
					? t("{0} refused the credentials ({1}): {2}", name, response.status, message)
					: `${name} ${response.status}: ${typeof message === "string" ? message : JSON.stringify(message)}`,
			);
			error.status = response.status;
			error.code = json?.error_code;
			throw error;
		}
		return raw ? response.body : json;
	}
	return { call, configured: root !== "" };
}

const encode = encodeURIComponent;

async function inBatches(items, size, run) {
	const out = new Array(items.length);
	for (let at = 0; at < items.length; at += size) {
		const batch = await Promise.all(items.slice(at, at + size).map((item, index) => run(item, at + index)));
		batch.forEach((value, index) => (out[at + index] = value));
	}
	return out;
}

// --- Schema Registry -----------------------------------------------------------------------------

export function schemaRegistry(client) {
	const byId = new Map();

	async function referenced(references = [], seen = new Set()) {
		const out = [];
		for (const reference of references) {
			const key = `${reference.subject}/${reference.version}`;
			if (seen.has(key)) continue;
			seen.add(key);
			const found = await client.call("GET", `/subjects/${encode(reference.subject)}/versions/${encode(reference.version)}`);
			out.push(...(await referenced(found.references, seen)), found.schema);
		}
		return out;
	}

	const api = {
		async info() {
			const [config, mode] = await Promise.all([client.call("GET", "/config"), client.call("GET", "/mode").catch(() => null)]);
			return { compatibility: config?.compatibilityLevel ?? config?.compatibility ?? "", mode: mode?.mode ?? "" };
		},
		/** Every subject with its latest version, id, type and compatibility. */
		async subjects() {
			let latest = null;
			try {
				const found = await client.call("GET", "/schemas?latestOnly=true");
				if (Array.isArray(found)) latest = found;
			} catch {
				// An older registry: one request per subject.
			}
			const names = await client.call("GET", "/subjects");
			const rows = await inBatches(names, 8, async (subject) => {
				const known = latest?.find((each) => each.subject === subject);
				const version = known ?? (await client.call("GET", `/subjects/${encode(subject)}/versions/latest`).catch(() => null));
				const config = await client.call("GET", `/config/${encode(subject)}`).catch(() => null);
				return {
					subject,
					id: version?.id ?? null,
					version: version?.version ?? null,
					type: version?.schemaType ?? "AVRO",
					compatibility: config?.compatibilityLevel ?? config?.compatibility ?? "",
				};
			});
			return rows.sort((a, b) => a.subject.localeCompare(b.subject));
		},
		async subject(subject) {
			const versions = await client.call("GET", `/subjects/${encode(subject)}/versions`);
			const latest = await client.call("GET", `/subjects/${encode(subject)}/versions/latest`);
			const config = await client.call("GET", `/config/${encode(subject)}`).catch(() => null);
			return { subject, versions, latest: { ...latest, schemaType: latest.schemaType ?? "AVRO" }, compatibility: config?.compatibilityLevel ?? config?.compatibility ?? "" };
		},
		async version(subject, version) {
			const found = await client.call("GET", `/subjects/${encode(subject)}/versions/${encode(version)}`);
			return { ...found, schemaType: found.schemaType ?? "AVRO" };
		},
		/** The schema with an id, with the schemas it references, kept for the session. */
		async byId(id) {
			if (!byId.has(id))
				byId.set(
					id,
					(async () => {
						const found = await client.call("GET", `/schemas/ids/${id}`);
						const subjects = await client.call("GET", `/schemas/ids/${id}/versions`).catch(() => []);
						return { ...found, id, schemaType: found.schemaType ?? "AVRO", referenced: await referenced(found.references), subject: subjects?.[0]?.subject ?? null };
					})().catch((error) => {
						byId.delete(id);
						throw error;
					}),
				);
			return byId.get(id);
		},
		/** The latest schema of a subject, ready to write with. */
		async latest(subject) {
			const found = await api.version(subject, "latest");
			return { ...found, referenced: await referenced(found.references) };
		},
		register: (subject, schemaType, schema, references = []) =>
			client.call("POST", `/subjects/${encode(subject)}/versions`, { schemaType, schema, ...(references.length ? { references } : {}) }),
		async check(subject, schemaType, schema) {
			const found = await client.call("POST", `/compatibility/subjects/${encode(subject)}/versions/latest?verbose=true`, { schemaType, schema }).catch((error) => {
				if (error.status === 404) return { is_compatible: true, messages: [] };
				throw error;
			});
			return { compatible: found?.is_compatible === true, messages: found?.messages ?? [] };
		},
		setCompatibility: (subject, compatibility) =>
			subject ? client.call("PUT", `/config/${encode(subject)}`, { compatibility }) : client.call("PUT", "/config", { compatibility }),
		resetCompatibility: (subject) => client.call("DELETE", `/config/${encode(subject)}`),
		deleteSubject: async (subject, permanent) => {
			const deleted = await client.call("DELETE", `/subjects/${encode(subject)}`);
			if (permanent) await client.call("DELETE", `/subjects/${encode(subject)}?permanent=true`);
			return deleted;
		},
		deleteVersion: (subject, version) => client.call("DELETE", `/subjects/${encode(subject)}/versions/${encode(version)}`),
	};
	return api;
}

// --- Kafka Connect -------------------------------------------------------------------------------

export function kafkaConnect(client) {
	const path = (name) => `/connectors/${encode(name)}`;
	return {
		info: () => client.call("GET", "/"),
		async connectors() {
			const found = await client.call("GET", "/connectors?expand=status&expand=info");
			if (Array.isArray(found)) {
				return inBatches(found, 8, async (name) => {
					const [status, info] = await Promise.all([client.call("GET", `${path(name)}/status`), client.call("GET", path(name))]);
					return summary(name, status, info);
				});
			}
			return Object.entries(found ?? {})
				.map(([name, each]) => summary(name, each.status, each.info))
				.sort((a, b) => a.name.localeCompare(b.name));
		},
		async connector(name) {
			const [status, info, topics] = await Promise.all([
				client.call("GET", `${path(name)}/status`),
				client.call("GET", path(name)),
				client.call("GET", `${path(name)}/topics`).catch(() => null),
			]);
			return { ...summary(name, status, info), status, config: info.config, topics: topics?.[name]?.topics ?? null };
		},
		plugins: () => client.call("GET", "/connector-plugins"),
		create: (name, config) => client.call("POST", "/connectors", { name, config }),
		update: (name, config) => client.call("PUT", `${path(name)}/config`, config),
		async validate(config) {
			const plugin = String(config["connector.class"] ?? "");
			if (!plugin) throw new Error("connector.class is missing.");
			const found = await client.call("PUT", `/connector-plugins/${encode(plugin)}/config/validate`, config);
			return (found?.configs ?? []).filter((each) => each.value?.errors?.length).map((each) => `${each.value.name}: ${each.value.errors.join(" ")}`);
		},
		pause: (name) => client.call("PUT", `${path(name)}/pause`),
		resume: (name) => client.call("PUT", `${path(name)}/resume`),
		stop: (name) => client.call("PUT", `${path(name)}/stop`),
		restart: (name) => client.call("POST", `${path(name)}/restart?includeTasks=true&onlyFailed=false`),
		restartTask: (name, task) => client.call("POST", `${path(name)}/tasks/${task}/restart`),
		remove: (name) => client.call("DELETE", path(name)),
		resetOffsets: (name) => client.call("DELETE", `${path(name)}/offsets`),
	};
}

function summary(name, status, info) {
	const tasks = status?.tasks ?? [];
	return {
		name,
		type: info?.type ?? status?.type ?? "",
		state: status?.connector?.state ?? "UNKNOWN",
		worker: status?.connector?.worker_id ?? "",
		tasks: tasks.length,
		running: tasks.filter((task) => task.state === "RUNNING").length,
		failed: tasks.filter((task) => task.state === "FAILED").length,
		className: info?.config?.["connector.class"] ?? "",
	};
}

// --- ksqlDB --------------------------------------------------------------------------------------

const READ_ONLY_KSQL = /^\s*(?:SELECT|SHOW|LIST|DESCRIBE|EXPLAIN|PRINT)\b/i;

export const ksqlReads = (statement) => READ_ONLY_KSQL.test(statement);

/** The columns of a query's header: "`ID` STRING, `TOTAL` DOUBLE" → ["ID", "TOTAL"]. */
export function ksqlColumns(schema) {
	const out = [];
	let depth = 0;
	let current = "";
	for (const char of String(schema ?? "")) {
		if (char === "<" || char === "(") depth++;
		if (char === ">" || char === ")") depth--;
		if (char === "," && depth === 0) {
			out.push(current);
			current = "";
		} else current += char;
	}
	if (current.trim()) out.push(current);
	return out.map((each) => {
		const match = /^\s*`([^`]+)`/.exec(each) ?? /^\s*(\S+)/.exec(each);
		return match ? match[1] : each.trim();
	});
}

export function ksqlDb(client) {
	return {
		info: () => client.call("GET", "/info"),
		/** Runs statements: a query gives `{ columns, rows }`, anything else the entities ksqlDB answered. */
		async run(text, { earliest = false, limit = 100 } = {}) {
			let statement = String(text ?? "").trim();
			if (statement === "") throw new Error("Write a statement.");
			if (!statement.endsWith(";")) statement += ";";
			const properties = earliest ? { "ksql.streams.auto.offset.reset": "earliest" } : {};
			const query = /^\s*(?:SELECT|PRINT)\b/i.test(statement);
			if (!query) {
				const entities = await client.call("POST", "/ksql", { ksql: statement, streamsProperties: properties });
				return { kind: "entities", entities: Array.isArray(entities) ? entities : [entities] };
			}
			let note = null;
			if (/\bEMIT\s+CHANGES\b/i.test(statement) && !/\bLIMIT\s+\d+/i.test(statement)) {
				statement = statement.replace(/;\s*$/, ` LIMIT ${limit};`);
				note = limit;
			}
			if (/^\s*PRINT\b/i.test(statement) && !/\bLIMIT\s+\d+/i.test(statement)) {
				statement = statement.replace(/;\s*$/, ` LIMIT ${limit};`);
				note = limit;
			}
			const body = await client.call("POST", "/query", { ksql: statement, streamsProperties: properties }, { timeoutMs: 120_000, raw: true });
			if (/^\s*PRINT\b/i.test(statement)) return { kind: "text", text: body, limited: note };
			let parsed;
			try {
				parsed = JSON.parse(body);
			} catch {
				parsed = body
					.split(/\r?\n/)
					.map((line) => line.trim().replace(/^\[|,$|\]$/g, ""))
					.filter(Boolean)
					.map((line) => {
						try {
							return JSON.parse(line);
						} catch {
							return null;
						}
					})
					.filter(Boolean);
			}
			const items = Array.isArray(parsed) ? parsed : [parsed];
			let columns = [];
			const rows = [];
			let message = null;
			for (const item of items) {
				if (item.header) columns = ksqlColumns(item.header.schema);
				else if (item.row) rows.push(item.row.columns);
				else if (item.finalMessage) message = item.finalMessage;
				else if (item.errorMessage) throw new Error(item.errorMessage.message ?? JSON.stringify(item.errorMessage));
				else if (item["@type"]?.endsWith("error")) throw new Error(item.message);
			}
			return { kind: "rows", columns, rows, message, limited: note };
		},
	};
}
