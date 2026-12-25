import { javaBridge } from "./bridge.js";
import { connectionStore, newId } from "./connections.js";
import { couchbaseClient, isReadOnlyStatement, keyspace } from "./couchbase.js";
import { fetchJars } from "./fetch.js";
import { translator } from "./i18n.js";
import { exactJson } from "./layout-json.js";

export const MONGO_LIBRARIES = [
	"org.mongodb:mongodb-driver-sync:5.15.0",
	"org.mongodb:mongodb-driver-core:5.15.0",
	"org.mongodb:bson:5.15.0",
	"org.mongodb:bson-record-codec:5.15.0",
	"org.slf4j:slf4j-api:1.7.36",
	"org.slf4j:slf4j-nop:1.7.36",
];

const WRITING_STAGES = /"\$(?:out|merge)"/;
const TOOL_DOCUMENTS = 50;

export function normalize(raw = {}) {
	const type = raw.type === "couchbase" ? "couchbase" : "mongo";
	return {
		id: typeof raw.id === "string" && raw.id ? raw.id : newId(type === "mongo" ? "m" : "c"),
		type,
		name: String(raw.name ?? "").trim() || (type === "mongo" ? "MongoDB" : "Couchbase"),
		uri: String(raw.uri ?? "").trim() || (type === "mongo" ? "mongodb://localhost:27017" : ""),
		host: String(raw.host ?? "").trim() || (type === "couchbase" ? "localhost" : ""),
		tls: raw.tls === true,
		managementPort: String(raw.managementPort ?? "").trim(),
		queryPort: String(raw.queryPort ?? "").trim(),
		user: String(raw.user ?? "").trim(),
		authSource: String(raw.authSource ?? "").trim(),
		password: String(raw.password ?? ""),
		savePassword: raw.savePassword === true,
		readOnly: raw.readOnly === true,
	};
}

/** The connection string without its password, to show. */
export const shownUri = (uri) => String(uri ?? "").replace(/^(mongodb(?:\+srv)?:\/\/[^:@/]+):[^@/]*@/, "$1:•••@");

export async function activate(kalem) {
	const t = translator(kalem.language);
	const store = await connectionStore(kalem, t, {
		normalize,
		needsSecret: (connection) => connection.user !== "" && !(connection.type === "mongo" && /^mongodb(?:\+srv)?:\/\/[^:@/]+:[^@/]+@/.test(connection.uri)),
	});
	/** id → { version, … } */
	const sessions = new Map();

	const bridge = javaBridge(kalem, t, {
		file: "MongoBridge.java",
		folder: "nosql",
		title: "NoSQL",
		classpath: ({ home, join, java }) =>
			fetchJars(kalem, t, { java, home, join, folder: "nosql", coordinates: MONGO_LIBRARIES, onProgress: (file) => kalem.ui.post({ type: "progress", text: t("Downloading {0}…", file) }) }),
		onExit: () => {
			for (const [id] of sessions) if (store.all().find((each) => each.id === id)?.type === "mongo") sessions.delete(id);
			void push();
		},
	});

	const snapshot = () => ({ type: "state", connections: store.view().map((each) => ({ ...each, shownUri: shownUri(each.uri) })), sessions: Object.fromEntries(sessions) });
	const push = () => kalem.ui.post(snapshot());

	/** Couchbase clients are only addresses and a password; they are made again when needed. */
	const couchbase = (connection, given) => couchbaseClient(kalem, connection, store.resolved(connection, given).password, t);

	async function open(connection, given, cid = connection.id) {
		const used = store.resolved(connection, given);
		if (connection.type === "couchbase") {
			const client = couchbaseClient(kalem, connection, used.password, t);
			const info = await client.info();
			return { ...info, endpoints: client.endpoints };
		}
		return bridge.command("connect", { cid, uri: connection.uri, user: connection.user, password: used.password, authSource: connection.authSource });
	}

	async function connect(id, given) {
		const connection = store.get(id);
		try {
			const info = await open(connection, given);
			sessions.set(id, info);
			return info;
		} finally {
			await push();
		}
	}

	async function ready(connection) {
		if (!sessions.has(connection.id)) await connect(connection.id);
	}

	async function mongo(connection, op, input = {}) {
		await ready(connection);
		try {
			return await bridge.command(op, { cid: connection.id, ...input });
		} catch (error) {
			if (/Not connected/.test(error.message)) {
				sessions.delete(connection.id);
				await connect(connection.id);
				return bridge.command(op, { cid: connection.id, ...input });
			}
			throw error;
		}
	}

	async function cb(connection) {
		await ready(connection);
		return couchbase(connection);
	}

	function writable(connection) {
		if (connection.readOnly) throw new Error(t("{0} is read-only: nothing can be changed through it.", connection.name));
	}

	/** Rows go to the page as text: a number kept as written does not cross to it otherwise. */
	const texts = (rows) => rows.map((row) => JSON.stringify(row));

	const ui = (name, handler) => kalem.ui.handle(name, handler);
	ui("state", async () => snapshot());
	ui("save", async (input) => {
		const saved = await store.save(input);
		if (sessions.has(saved.id)) {
			if (saved.type === "mongo") await bridge.command("close", { cid: saved.id }).catch(() => {});
			sessions.delete(saved.id);
		}
		await push();
		return saved;
	});
	ui("removeConnection", async ({ id }) => {
		if (sessions.has(id) && store.get(id).type === "mongo") await bridge.command("close", { cid: id }).catch(() => {});
		sessions.delete(id);
		await store.remove(id);
		await push();
	});
	ui("test", async (input) => {
		const connection = normalize({ ...input, savePassword: true });
		const cid = `test-${Date.now()}`;
		try {
			return await open(connection, { password: input.password || (input.id ? store.resolved(store.get(input.id)).password : "") }, cid);
		} finally {
			if (connection.type === "mongo") await bridge.command("close", { cid }).catch(() => {});
		}
	});
	ui("connect", ({ id, password }) => connect(id, password === undefined ? undefined : { password }));
	ui("disconnect", async ({ id }) => {
		if (store.get(id).type === "mongo") await bridge.command("close", { cid: id }).catch(() => {});
		sessions.delete(id);
		store.forget(id);
		await push();
	});
	ui("readOnly", ({ id }) => store.get(id).readOnly);
	ui("databases", async ({ id }) => mongo(store.get(id), "databases"));
	ui("collections", async ({ id, db }) => mongo(store.get(id), "collections", { db }));
	ui("buckets", async ({ id }) => (await cb(store.get(id))).buckets());
	ui("scopes", async ({ id, bucket }) => (await cb(store.get(id))).scopes(bucket));

	// Mongo
	ui("find", async ({ id, db, collection, filter, projection, sort, skip, limit }) => {
		return mongo(store.get(id), "find", { db, collection, filter, projection, sort, skip, limit });
	});
	ui("count", ({ id, db, collection, filter }) => mongo(store.get(id), "count", { db, collection, filter }));
	ui("aggregate", async ({ id, db, collection, pipeline, limit }) => {
		const connection = store.get(id);
		if (WRITING_STAGES.test(pipeline ?? "")) writable(connection);
		return mongo(connection, "aggregate", { db, collection, pipeline, limit });
	});
	ui("insert", async ({ id, db, collection, document }) => {
		const connection = store.get(id);
		writable(connection);
		return mongo(connection, "insert", { db, collection, document });
	});
	ui("replace", async ({ id, db, collection, documentId, document }) => {
		const connection = store.get(id);
		writable(connection);
		return mongo(connection, "replace", { db, collection, target: documentId, document });
	});
	ui("delete", async ({ id, db, collection, documentId }) => {
		const connection = store.get(id);
		writable(connection);
		return mongo(connection, "delete", { db, collection, target: documentId });
	});
	ui("indexes", async ({ id, db, collection }) => (await mongo(store.get(id), "indexes", { db, collection })).map((text) => JSON.parse(text)));
	ui("createIndex", async ({ id, db, collection, keys, unique, name }) => {
		const connection = store.get(id);
		writable(connection);
		return mongo(connection, "createIndex", { db, collection, keys, unique: unique === true, name });
	});
	ui("dropIndex", async ({ id, db, collection, name }) => {
		const connection = store.get(id);
		writable(connection);
		return mongo(connection, "dropIndex", { db, collection, name });
	});

	// Couchbase
	ui("cbDocuments", async ({ id, ...input }) => {
		const reply = await (await cb(store.get(id))).documents(input);
		return { ...reply, documents: texts(reply.documents) };
	});
	ui("cbGet", async ({ id, ...input }) => {
		const found = await (await cb(store.get(id))).get(input);
		return found && JSON.stringify(found);
	});
	ui("cbUpsert", async ({ id, ...input }) => {
		const connection = store.get(id);
		writable(connection);
		return (await cb(connection)).upsert({ ...input, document: exactJson(input.document) });
	});
	ui("cbRemove", async ({ id, ...input }) => {
		const connection = store.get(id);
		writable(connection);
		return (await cb(connection)).remove(input);
	});
	ui("cbQuery", async ({ id, statement }) => {
		const connection = store.get(id);
		const reading = isReadOnlyStatement(statement);
		if (!reading) writable(connection);
		const reply = await (await cb(connection)).run(statement, { readonly: connection.readOnly || reading });
		return { ...reply, rows: texts(reply.rows) };
	});
	ui("cbIndexes", async ({ id, ...input }) => (await cb(store.get(id))).indexes(input));
	ui("cbPrimaryIndex", async ({ id, ...input }) => {
		const connection = store.get(id);
		writable(connection);
		return (await cb(connection)).createPrimaryIndex(input);
	});

	ui("open", async ({ id, db, collection, bucket, scope }) => {
		const connection = store.get(id);
		const key = connection.type === "mongo" ? ["mongo", id, db, collection].join("|") : ["couchbase", id, bucket, scope, collection].join("|");
		await kalem.ui.openEditor(connection.type === "mongo" ? "mongo" : "couchbase", {
			key,
			title: collection === "_default" && scope === "_default" ? bucket : collection,
			tooltip: connection.type === "mongo" ? `${connection.name} · ${db}.${collection}` : `${connection.name} · ${bucket}.${scope}.${collection}`,
			data: { key, id, db, collection, bucket, scope, name: connection.name },
		});
	});

	await kalem.commands.register("open", () => kalem.ui.showPane("nosql"));

	// --- The assistant's tools --------------------------------------------------------------------

	const clip = (text, size = 60_000) => (text.length > size ? `${text.slice(0, size)}\n… (cut)` : text);

	await kalem.assistant.registerTool(
		{
			name: "nosql_connections",
			description: "The MongoDB and Couchbase connections set up in Kalem's NoSQL pane: their kind, address, user, whether they are read-only and connected.",
			parameters: { type: "object", properties: {}, required: [] },
		},
		async () => {
			const list = store.all();
			if (list.length === 0) return "No MongoDB or Couchbase connection is set up.";
			return list
				.map((each) => `- ${each.name} (${each.type === "mongo" ? "MongoDB" : "Couchbase"}): ${each.type === "mongo" ? shownUri(each.uri) : each.host}${each.user ? `, user ${each.user}` : ""}${each.readOnly ? ", read-only" : ""}, ${sessions.has(each.id) ? `connected${sessions.get(each.id).version ? ` (version ${sessions.get(each.id).version})` : ""}` : "not connected"}`)
				.join("\n");
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "nosql_structure",
			description: "What a MongoDB or Couchbase connection holds: MongoDB's databases, or a database's collections; Couchbase's buckets, or a bucket's scopes and collections.",
			parameters: { type: "object", properties: { connection: { type: "string" }, database: { type: "string", description: "A MongoDB database or a Couchbase bucket" } }, required: [] },
		},
		async (input) => {
			const connection = store.find(input?.connection);
			if (connection.type === "mongo") {
				if (!input?.database) return (await mongo(connection, "databases")).map((each) => `- ${each.name}`).join("\n");
				return (await mongo(connection, "collections", { db: input.database })).map((each) => `- ${each.name}${each.type !== "collection" ? ` (${each.type})` : ""}`).join("\n") || "No collections.";
			}
			const client = await cb(connection);
			if (!input?.database) return (await client.buckets()).map((each) => `- ${each.name}: ${each.items ?? "?"} items`).join("\n");
			return (await client.scopes(input.database)).map((scope) => `- ${scope.name}: ${scope.collections.join(", ")}`).join("\n");
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "mongo_find",
			description: `Finds documents in a MongoDB collection (at most ${TOOL_DOCUMENTS}), with a filter, projection and sort in MongoDB Extended JSON, e.g. {"status": "NEW", "createdAt": {"$gte": {"$date": "2026-01-01T00:00:00Z"}}}. Gives back the documents and how many match.`,
			parameters: {
				type: "object",
				properties: {
					connection: { type: "string" },
					database: { type: "string" },
					collection: { type: "string" },
					filter: { type: "string" },
					projection: { type: "string" },
					sort: { type: "string" },
					limit: { type: "number" },
				},
				required: ["database", "collection"],
			},
		},
		async (input) => {
			const connection = store.find(input?.connection);
			if (connection.type !== "mongo") throw new Error(`${connection.name} is not a MongoDB connection.`);
			const target = { db: input.database, collection: input.collection };
			const [reply, total] = await Promise.all([
				mongo(connection, "find", { ...target, filter: input.filter ?? "", projection: input.projection ?? "", sort: input.sort ?? "", limit: Math.min(TOOL_DOCUMENTS, Number(input.limit) || 20) }),
				mongo(connection, "count", { ...target, filter: input.filter ?? "" }),
			]);
			return clip(`${total} documents match; ${reply.documents.length} shown:\n${reply.documents.join("\n")}`);
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "mongo_aggregate",
			description: "Runs an aggregation pipeline (a JSON array in Extended JSON) on a MongoDB collection and gives back at most 50 results: to count, group and summarise. Stages that write ($out, $merge) are refused.",
			parameters: {
				type: "object",
				properties: { connection: { type: "string" }, database: { type: "string" }, collection: { type: "string" }, pipeline: { type: "string" } },
				required: ["database", "collection", "pipeline"],
			},
		},
		async (input) => {
			const connection = store.find(input?.connection);
			if (connection.type !== "mongo") throw new Error(`${connection.name} is not a MongoDB connection.`);
			if (WRITING_STAGES.test(input.pipeline)) throw new Error("$out and $merge write data: they are not run for the assistant.");
			const reply = await mongo(connection, "aggregate", { db: input.database, collection: input.collection, pipeline: input.pipeline, limit: TOOL_DOCUMENTS });
			return clip(`${reply.documents.length}${reply.more ? "+" : ""} results:\n${reply.documents.join("\n")}`);
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "couchbase_query",
			description: `Runs a SQL++ (N1QL) statement that only reads (SELECT, WITH, EXPLAIN, INFER) on a Couchbase connection, e.g. SELECT d.* FROM ${keyspace("travel-sample", "inventory", "airline")} AS d WHERE d.country = "France" LIMIT 10. Statements that change data are refused.`,
			parameters: { type: "object", properties: { connection: { type: "string" }, statement: { type: "string" } }, required: ["statement"] },
		},
		async (input) => {
			const connection = store.find(input?.connection);
			if (connection.type !== "couchbase") throw new Error(`${connection.name} is not a Couchbase connection.`);
			if (!isReadOnlyStatement(input.statement)) throw new Error("Only statements that read run for the assistant (SELECT, WITH, EXPLAIN, INFER).");
			const reply = await (await cb(connection)).run(input.statement, { readonly: true });
			return clip(`${reply.rows.length} rows (${reply.metrics.elapsedTime ?? `${reply.ms}ms`}):\n${reply.rows.slice(0, 200).map((row) => JSON.stringify(row)).join("\n")}`);
		},
	);
}
