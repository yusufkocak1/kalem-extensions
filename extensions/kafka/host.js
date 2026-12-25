import { javaBridge } from "./bridge.js";
import { connectionStore, newId } from "./connections.js";
import { fetchJars } from "./fetch.js";
import { translator } from "./i18n.js";
import { decodeWith, encodeWith, framed, fromBase64, parseFor, toBase64 } from "./serde.js";
import { kafkaConnect, ksqlDb, ksqlReads, schemaRegistry, service } from "./services.js";

export const LIBRARIES = [
	"org.apache.kafka:kafka-clients:4.4.0",
	"org.slf4j:slf4j-api:1.7.36",
	"org.slf4j:slf4j-nop:1.7.36",
	"at.yawk.lz4:lz4-java:1.11.2",
	"org.xerial.snappy:snappy-java:1.1.10.7",
	"com.github.luben:zstd-jni:1.5.7-17",
];
const TOOL_TEXT = 40_000;
const SERVICES = ["registry", "connect", "ksql"];
const SECRETS = ["password", ...SERVICES.map((name) => `${name}Password`)];

function normalize(raw = {}) {
	return {
		id: typeof raw.id === "string" && raw.id !== "" ? raw.id : newId(),
		name: String(raw.name ?? "").trim() || String(raw.bootstrap ?? "").split(",")[0].trim() || "Kafka",
		bootstrap: String(raw.bootstrap ?? "").trim(),
		security: ["PLAINTEXT", "SSL", "SASL_PLAINTEXT", "SASL_SSL"].includes(raw.security) ? raw.security : "PLAINTEXT",
		mechanism: ["PLAIN", "SCRAM-SHA-256", "SCRAM-SHA-512"].includes(raw.mechanism) ? raw.mechanism : "PLAIN",
		user: String(raw.user ?? "").trim(),
		savePassword: raw.savePassword === true,
		password: String(raw.password ?? ""),
		properties: String(raw.properties ?? "").trim(),
		readOnly: raw.readOnly === true,
		...Object.fromEntries(
			SERVICES.flatMap((name) => [
				[`${name}Url`, raw[`use${name[0].toUpperCase()}${name.slice(1)}`] === false ? "" : String(raw[`${name}Url`] ?? "").trim()],
				[`${name}User`, String(raw[`${name}User`] ?? "").trim()],
				[`${name}Password`, String(raw[`${name}Password`] ?? "")],
			]),
		),
	};
}

/** `key=value` lines → an object. */
function parseProperties(text) {
	const out = {};
	for (const line of String(text ?? "").split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed === "" || trimmed.startsWith("#")) continue;
		const at = trimmed.indexOf("=");
		if (at > 0) out[trimmed.slice(0, at).trim()] = trimmed.slice(at + 1).trim();
	}
	return out;
}

const jaasQuote = (text) => `"${String(text).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** The client properties of a connection. */
function clientProperties(connection, password) {
	const out = { "bootstrap.servers": connection.bootstrap, "security.protocol": connection.security };
	if (connection.security.startsWith("SASL")) {
		out["sasl.mechanism"] = connection.mechanism;
		const module = connection.mechanism === "PLAIN" ? "org.apache.kafka.common.security.plain.PlainLoginModule" : "org.apache.kafka.common.security.scram.ScramLoginModule";
		out["sasl.jaas.config"] = `${module} required username=${jaasQuote(connection.user)} password=${jaasQuote(password)};`;
	}
	return { ...out, ...parseProperties(connection.properties) };
}

const valueText = (value) => {
	if (value === null || value === undefined) return null;
	if (typeof value === "string") return value;
	if (value.decoded !== undefined) return value.decoded;
	if (value.schemaId !== undefined) return `(Schema Registry, schema ${value.schemaId}, ${value.length} bytes)`;
	if (value.base64 !== undefined) return `(binary, ${value.length} bytes, base64 ${value.base64.slice(0, 200)})`;
	return value.text;
};

export async function activate(kalem) {
	const t = translator(kalem.language);
	const store = await connectionStore(kalem, t, { normalize, secrets: SECRETS, needsSecret: (connection) => connection.security.startsWith("SASL") });
	/** id → cluster info */
	const sessions = new Map();

	const bridge = javaBridge(kalem, t, {
		file: "KafkaBridge.java",
		folder: "kafka",
		title: "Kafka",
		classpath: ({ home, join, java }) =>
			fetchJars(kalem, t, { java, home, join, folder: "kafka", coordinates: LIBRARIES, onProgress: (file) => kalem.ui.post({ type: "progress", text: t("Downloading {0}…", file) }) }),
		onExit: () => {
			sessions.clear();
			void push();
		},
	});

	/** id → { registry, connect, ksql } clients, made with the connection's credentials when first used. */
	const clients = new Map();
	function services(connection) {
		if (!clients.has(connection.id)) {
			const used = store.resolved(connection);
			const of = (key, name, extra = {}) => service(kalem, t, { name, url: connection[`${key}Url`], user: connection[`${key}User`], password: used[`${key}Password`], ...extra });
			clients.set(connection.id, {
				registry: schemaRegistry(of("registry", "Schema Registry", { accept: "application/vnd.schemaregistry.v1+json, application/json", contentType: "application/vnd.schemaregistry.v1+json" })),
				connect: kafkaConnect(of("connect", "Kafka Connect")),
				ksql: ksqlDb(of("ksql", "ksqlDB", { accept: "application/vnd.ksql.v1+json, application/json", contentType: "application/vnd.ksql.v1+json" })),
			});
		}
		return clients.get(connection.id);
	}

	/** Messages written with a Schema Registry schema, read with it: `decoded` holds the value as JSON. */
	async function decodeRecords(connection, records) {
		if (!connection.registryUrl) return records;
		const registry = services(connection).registry;
		const decode = async (value) => {
			if (value === null || typeof value !== "object" || value.schemaId === undefined) return value;
			try {
				const schema = await registry.byId(value.schemaId);
				const payload = framed(fromBase64(value.base64));
				return { ...value, schemaType: schema.schemaType, subject: schema.subject, decoded: JSON.stringify(decodeWith(schema, payload.data)) };
			} catch (error) {
				return { ...value, schemaError: error.message };
			}
		};
		for (const record of records) {
			record.key = await decode(record.key);
			record.value = await decode(record.value);
		}
		return records;
	}

	async function serialized(connection, subject, text) {
		const schema = await services(connection).registry.latest(subject);
		let value;
		try {
			value = parseFor(schema, text);
		} catch (error) {
			throw new Error(t("The value is not JSON: {0}", error.message));
		}
		return toBase64(encodeWith(schema, schema.id, value));
	}

	const snapshot = () => ({ type: "state", connections: store.view(), sessions: Object.fromEntries(sessions) });
	const push = () => kalem.ui.post(snapshot());
	/** Tells the pane what was just read or that something was changed, so that its tree does not stay old. */
	const tell = (message) => void kalem.ui.post(message).catch(() => {});
	const changed = (connection) => tell({ type: "changed", id: connection.id });

	async function connect(id, given) {
		const connection = store.get(id);
		const used = store.resolved(connection, given);
		try {
			const info = await bridge.command("connect", { cid: id, properties: clientProperties(connection, used.password) });
			sessions.set(id, info);
			return info;
		} finally {
			await push();
		}
	}

	async function kafka(connection, op, input = {}) {
		if (!sessions.has(connection.id)) await connect(connection.id);
		return bridge.command(op, { cid: connection.id, ...input });
	}

	function writable(connection) {
		if (connection.readOnly) throw new Error(t("{0} is read-only.", connection.name));
	}

	const ui = (name, handler) => kalem.ui.handle(name, handler);
	ui("state", async () => snapshot());
	ui("save", async (input) => {
		const saved = await store.save(input);
		clients.delete(saved.id);
		if (sessions.has(saved.id)) {
			sessions.delete(saved.id);
			await bridge.command("close", { cid: saved.id }).catch(() => {});
		}
		await push();
		return saved.id;
	});
	ui("removeConnection", async ({ id }) => {
		sessions.delete(id);
		clients.delete(id);
		await bridge.command("close", { cid: id }).catch(() => {});
		await store.remove(id);
		await push();
	});
	ui("test", async (input) => {
		const connection = normalize(input);
		const cid = newId("test");
		const info = await bridge.command("connect", { cid, properties: clientProperties(connection, String(input.password ?? "")) });
		await bridge.command("close", { cid }).catch(() => {});
		const checks = [];
		const of = (key, name, extra) => service(kalem, t, { name, url: connection[`${key}Url`], user: connection[`${key}User`], password: String(input[`${key}Password`] ?? ""), ...extra });
		if (connection.registryUrl) checks.push(schemaRegistry(of("registry", "Schema Registry", {})).info().then(() => null, (error) => error.message));
		if (connection.connectUrl) checks.push(kafkaConnect(of("connect", "Kafka Connect", {})).info().then(() => null, (error) => error.message));
		if (connection.ksqlUrl) checks.push(ksqlDb(of("ksql", "ksqlDB", {})).info().then(() => null, (error) => error.message));
		const failed = (await Promise.all(checks)).filter(Boolean);
		if (failed.length > 0) throw new Error(failed.join("\n"));
		return info;
	});
	ui("connect", async ({ id, password }) => connect(id, { password }));
	ui("disconnect", async ({ id }) => {
		sessions.delete(id);
		clients.delete(id);
		store.forget(id);
		await bridge.command("close", { cid: id }).catch(() => {});
		await push();
	});
	ui("topics", async ({ id, internal }) => kafka(store.get(id), "topics", { internal: internal === true }));
	ui("groups", async ({ id }) => kafka(store.get(id), "groups"));
	ui("topic", async ({ id, topic }) => {
		const info = await kafka(store.get(id), "topic", { topic });
		tell({ type: "topic", id, name: topic, partitions: info.partitions.length, messages: info.partitions.reduce((sum, row) => sum + row.latest - row.earliest, 0) });
		return info;
	});
	ui("group", async ({ id, group }) => {
		const info = await kafka(store.get(id), "group", { group });
		tell({ type: "group", id, group, state: info.state, lag: info.offsets.reduce((sum, row) => sum + (row.lag ?? 0), 0) });
		return info;
	});
	ui("consume", async ({ id, ...input }) => {
		const connection = store.get(id);
		const result = await kafka(connection, "consume", input);
		result.records = await decodeRecords(connection, result.records);
		return result;
	});
	ui("produce", async ({ id, subject, keySubject, ...input }) => {
		const connection = store.get(id);
		writable(connection);
		if (subject) input = { ...input, valueBase64: await serialized(connection, subject, input.value) };
		if (keySubject && input.key !== null) input = { ...input, keyBase64: await serialized(connection, keySubject, input.key) };
		const sent = await kafka(connection, "produce", input);
		changed(connection);
		return sent;
	});
	ui("overview", async ({ id }) => kafka(store.get(id), "overview"));
	ui("brokerConfigs", async ({ id, broker }) => kafka(store.get(id), "brokerConfigs", { broker: String(broker) }));
	ui("alterBrokerConfig", async ({ id, ...input }) => {
		const connection = store.get(id);
		writable(connection);
		return kafka(connection, "alterBrokerConfig", { ...input, broker: String(input.broker) });
	});
	ui("addPartitions", async ({ id, ...input }) => {
		const connection = store.get(id);
		writable(connection);
		const done = await kafka(connection, "addPartitions", input);
		changed(connection);
		return done;
	});
	ui("topicConsumers", async ({ id, topic }) => kafka(store.get(id), "topicConsumers", { topic }));
	ui("acls", async ({ id }) => kafka(store.get(id), "acls"));
	ui("createAcl", async ({ id, ...input }) => {
		const connection = store.get(id);
		writable(connection);
		return kafka(connection, "createAcl", input);
	});
	ui("deleteAcl", async ({ id, ...input }) => {
		const connection = store.get(id);
		writable(connection);
		return kafka(connection, "deleteAcl", input);
	});
	ui("services", async ({ id }) => {
		const connection = store.get(id);
		return { name: connection.name, readOnly: connection.readOnly, registry: Boolean(connection.registryUrl), connect: Boolean(connection.connectUrl), ksql: Boolean(connection.ksqlUrl) };
	});
	const registryReads = new Set(["info", "subjects", "subject", "version", "check"]);
	ui("registry", async ({ id, op, args = [] }) => {
		const connection = store.get(id);
		if (!registryReads.has(op)) writable(connection);
		const registry = services(connection).registry;
		if (typeof registry[op] !== "function") throw new Error(`Unknown op: ${op}`);
		return registry[op](...args);
	});
	const connectReads = new Set(["info", "connectors", "connector", "plugins", "validate"]);
	ui("connectApi", async ({ id, op, args = [] }) => {
		const connection = store.get(id);
		if (!connectReads.has(op)) writable(connection);
		const connect = services(connection).connect;
		if (typeof connect[op] !== "function") throw new Error(`Unknown op: ${op}`);
		return connect[op](...args);
	});
	ui("ksqlInfo", async ({ id }) => services(store.get(id)).ksql.info());
	ui("ksql", async ({ id, statement, earliest, limit }) => {
		const connection = store.get(id);
		if (connection.readOnly && !ksqlReads(statement)) throw new Error(t("{0} is read-only: only SELECT, SHOW, LIST, DESCRIBE, EXPLAIN and PRINT run.", connection.name));
		return services(connection).ksql.run(statement, { earliest, limit });
	});
	ui("createTopic", async ({ id, ...input }) => {
		const connection = store.get(id);
		writable(connection);
		return kafka(connection, "createTopic", { ...input, configs: parseProperties(input.configs) });
	});
	ui("deleteTopic", async ({ id, topic }) => {
		const connection = store.get(id);
		writable(connection);
		await kafka(connection, "deleteTopic", { topic });
		changed(connection);
		await kalem.ui.closeEditor(`topic:${id}:${topic}`);
	});
	ui("deleteRecords", async ({ id, topic }) => {
		const connection = store.get(id);
		writable(connection);
		const done = await kafka(connection, "deleteRecords", { topic });
		changed(connection);
		return done;
	});
	ui("alterConfig", async ({ id, ...input }) => {
		const connection = store.get(id);
		writable(connection);
		return kafka(connection, "alterConfig", input);
	});
	ui("resetOffsets", async ({ id, ...input }) => {
		const connection = store.get(id);
		writable(connection);
		if (input.to === "timestamp" && !(input.timestamp > 0)) throw new Error(t("Give the time first."));
		const done = await kafka(connection, "resetOffsets", input);
		changed(connection);
		return done;
	});
	ui("deleteGroup", async ({ id, group }) => {
		const connection = store.get(id);
		writable(connection);
		await kafka(connection, "deleteGroup", { group });
		changed(connection);
		await kalem.ui.closeEditor(`group:${id}:${group}`);
	});
	ui("readOnly", async ({ id }) => store.get(id).readOnly);
	ui("openTopic", async ({ id, topic }) => {
		const connection = store.get(id);
		await kalem.ui.openEditor("topic", { key: `topic:${id}:${topic}`, title: topic, tooltip: `${connection.name} › ${topic}`, data: { id, topic } });
	});
	ui("openGroup", async ({ id, group }) => {
		const connection = store.get(id);
		await kalem.ui.openEditor("group", { key: `group:${id}:${group}`, title: group, tooltip: `${connection.name} › ${group}`, data: { id, group } });
	});

	const VIEWS = {
		cluster: (connection) => ({ title: connection.name, tooltip: t("{0} › Cluster", connection.name) }),
		registry: (connection) => ({ title: t("{0} · Schemas", connection.name), tooltip: t("{0} › Schema Registry", connection.name) }),
		connect: (connection) => ({ title: t("{0} · Connect", connection.name), tooltip: t("{0} › Kafka Connect", connection.name) }),
		ksql: (connection) => ({ title: t("{0} · ksqlDB", connection.name), tooltip: t("{0} › ksqlDB", connection.name) }),
	};
	ui("openView", async ({ id, view, tab }) => {
		const connection = store.get(id);
		await kalem.ui.openEditor(view, { key: `${view}:${id}`, ...VIEWS[view](connection), data: { id, tab } });
	});

	await kalem.commands.register("open", () => kalem.ui.showPane("clusters"));

	const connectionParam = { type: "string", description: "The connection's name (may be left out when there is only one)" };
	await kalem.assistant.registerTool(
		{
			name: "kafka_topics",
			description: "The Kafka clusters set up in Kalem's Kafka pane, or one cluster's topics with their partitions, replication and number of messages.",
			parameters: { type: "object", properties: { connection: connectionParam, filter: { type: "string", description: "Only topics whose name holds this" } }, required: [] },
		},
		async (input) => {
			if (store.all().length === 0) return "No Kafka cluster is set up.";
			const connection = store.find(input?.connection);
			const needle = String(input?.filter ?? "").toLowerCase();
			const topics = (await kafka(connection, "topics")).filter((topic) => topic.name.toLowerCase().includes(needle));
			if (topics.length === 0) return "No topic matches.";
			return [`${connection.name} (${connection.bootstrap}${connection.readOnly ? ", read-only" : ""}):`, ...topics.map((topic) => `${topic.name}: ${topic.partitions} partitions, replication ${topic.replication}, ${topic.messages} messages`)].join("\n");
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "kafka_consume",
			description: "Reads messages from a Kafka topic without joining a consumer group (nothing is committed): the latest ones by default, or from the beginning, an offset or a time. Optionally only those whose key or value holds a text.",
			parameters: {
				type: "object",
				properties: {
					connection: connectionParam,
					topic: { type: "string" },
					from: { type: "string", enum: ["end", "beginning", "offset", "timestamp"] },
					offset: { type: "number" },
					timestamp: { type: "string", description: "ISO date and time, for from=timestamp" },
					partition: { type: "number" },
					limit: { type: "number", description: "At most this many messages (default 20, at most 500)" },
					contains: { type: "string" },
				},
				required: ["topic"],
			},
		},
		async (input) => {
			const connection = store.find(input?.connection);
			const limit = Math.min(500, Number(input.limit) || 20);
			const needle = String(input.contains ?? "");
			const result = await kafka(connection, "consume", {
				topic: input.topic,
				from: input.from ?? "end",
				offset: input.offset ?? 0,
				timestamp: input.timestamp ? Date.parse(input.timestamp) : 0,
				partition: input.partition ?? "",
				limit: needle ? Math.max(limit, 2000) : limit,
			});
			let records = await decodeRecords(connection, result.records);
			if (needle) records = records.filter((record) => `${valueText(record.key) ?? ""}\n${valueText(record.value) ?? ""}`.includes(needle)).slice(-limit);
			if (records.length === 0) return `No message found (${result.total} in the topic).`;
			const text = records.map((record) => `[p${record.partition} @${record.offset} ${new Date(record.timestamp).toISOString()}] key=${valueText(record.key) ?? "null"}${record.headers ? ` headers=${JSON.stringify(record.headers)}` : ""}\n${valueText(record.value) ?? "null"}`).join("\n\n");
			return text.length > TOOL_TEXT ? `${text.slice(0, TOOL_TEXT)}\n…` : text;
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "kafka_groups",
			description: "A Kafka cluster's consumer groups with their state, members and lag; with a group, its lag by topic partition and which member reads each.",
			parameters: { type: "object", properties: { connection: connectionParam, group: { type: "string" } }, required: [] },
		},
		async (input) => {
			const connection = store.find(input?.connection);
			if (input?.group) {
				const group = await kafka(connection, "group", { group: input.group });
				return [`${group.id}: ${group.state}, ${group.members.length} members`, ...group.offsets.map((row) => `${row.topic}-${row.partition}: committed ${row.committed ?? "-"}, end ${row.latest ?? "-"}, lag ${row.lag ?? "-"}${row.owner ? `, read by ${row.owner}` : ""}`)].join("\n");
			}
			const groups = await kafka(connection, "groups");
			if (groups.length === 0) return "No consumer group.";
			return groups.map((group) => `${group.id}: ${group.state}, ${group.members} members, lag ${group.lag}, topics ${group.topics.join(", ") || "-"}`).join("\n");
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "kafka_produce",
			description: "Sends one message to a Kafka topic. The user is asked first; read-only connections refuse it.",
			parameters: {
				type: "object",
				properties: { connection: connectionParam, topic: { type: "string" }, key: { type: "string" }, value: { type: "string" }, headers: { type: "object" }, partition: { type: "number" } },
				required: ["topic", "value"],
			},
			writes: true,
		},
		async (input) => {
			const connection = store.find(input?.connection);
			writable(connection);
			const sent = await kafka(connection, "produce", { topic: input.topic, key: input.key ?? null, value: input.value, headers: input.headers ?? {}, partition: input.partition ?? "" });
			changed(connection);
			return `Sent to ${input.topic} partition ${sent.partition} at offset ${sent.offset}.`;
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "kafka_cluster",
			description: "A Kafka cluster's brokers (with the partitions they lead, their replicas and disk use), its controller, and partitions that are under-replicated or offline.",
			parameters: { type: "object", properties: { connection: connectionParam }, required: [] },
		},
		async (input) => {
			const connection = store.find(input?.connection);
			const info = await kafka(connection, "overview");
			return [
				`${connection.name}: cluster ${info.clusterId}, controller ${info.controller ?? "-"}, ${info.topics} topics, ${info.partitions} partitions, ${info.underReplicated} under-replicated, ${info.offline} offline${info.groups === null ? "" : `, ${info.groups} groups`}`,
				...info.brokers.map((broker) => `broker ${broker.id} ${broker.host}:${broker.port}${broker.rack ? ` rack ${broker.rack}` : ""}${broker.controller ? " (controller)" : ""}: leads ${broker.leaders}, ${broker.replicas} replicas${broker.size === null ? "" : `, ${broker.size} bytes`}`),
				...info.unwell.map((row) => `${row.topic}-${row.partition}: leader ${row.leader ?? "none"}, replicas ${row.replicas.join(",")}, in sync ${row.isr.join(",")}`),
			].join("\n");
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "kafka_schemas",
			description: "The Schema Registry of a Kafka connection: its subjects with their latest version, schema id, type and compatibility; with a subject, its versions and the latest schema (or the version asked).",
			parameters: { type: "object", properties: { connection: connectionParam, subject: { type: "string" }, version: { type: "string", description: "A version number, or latest" }, filter: { type: "string" } }, required: [] },
		},
		async (input) => {
			const connection = store.find(input?.connection);
			const registry = services(connection).registry;
			if (input?.subject) {
				const subject = await registry.subject(input.subject);
				const shown = input.version && input.version !== "latest" ? await registry.version(input.subject, input.version) : subject.latest;
				const text = `${input.subject}: versions ${subject.versions.join(", ")}, compatibility ${subject.compatibility || "(global)"}\nversion ${shown.version}, id ${shown.id}, ${shown.schemaType}:\n${shown.schema}`;
				return text.length > TOOL_TEXT ? `${text.slice(0, TOOL_TEXT)}\n…` : text;
			}
			const needle = String(input?.filter ?? "").toLowerCase();
			const [info, subjects] = await Promise.all([registry.info(), registry.subjects()]);
			const rows = subjects.filter((each) => each.subject.toLowerCase().includes(needle));
			return [`Global compatibility ${info.compatibility}`, ...rows.map((each) => `${each.subject}: id ${each.id}, ${each.type}, version ${each.version}${each.compatibility ? `, ${each.compatibility}` : ""}`)].join("\n");
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "kafka_connectors",
			description: "The Kafka Connect connectors of a Kafka connection with their state and tasks; with a connector, its tasks (and the errors of failed ones), its topics and its config.",
			parameters: { type: "object", properties: { connection: connectionParam, connector: { type: "string" } }, required: [] },
		},
		async (input) => {
			const connection = store.find(input?.connection);
			const connect = services(connection).connect;
			if (input?.connector) {
				const found = await connect.connector(input.connector);
				const text = [
					`${found.name} (${found.type}, ${found.className}): ${found.state} on ${found.worker}${found.status.connector?.trace ? `\n${found.status.connector.trace}` : ""}`,
					...found.status.tasks.map((task) => `task ${task.id}: ${task.state} on ${task.worker_id}${task.trace ? `\n${task.trace}` : ""}`),
					found.topics ? `topics: ${found.topics.join(", ")}` : null,
					`config: ${JSON.stringify(found.config, null, 2)}`,
				]
					.filter(Boolean)
					.join("\n");
				return text.length > TOOL_TEXT ? `${text.slice(0, TOOL_TEXT)}\n…` : text;
			}
			const connectors = await connect.connectors();
			if (connectors.length === 0) return "No connector.";
			return connectors.map((each) => `${each.name} (${each.type}): ${each.state}, ${each.running}/${each.tasks} tasks running${each.failed ? `, ${each.failed} failed` : ""}, ${each.className}`).join("\n");
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "kafka_ksql",
			description: "Runs a ksqlDB statement that only reads (SELECT, SHOW, LIST, DESCRIBE, EXPLAIN, PRINT) on a Kafka connection's ksqlDB. A push query (EMIT CHANGES) without LIMIT gets LIMIT 100.",
			parameters: { type: "object", properties: { connection: connectionParam, statement: { type: "string" }, earliest: { type: "boolean", description: "Read from the beginning of the topics" } }, required: ["statement"] },
		},
		async (input) => {
			const connection = store.find(input?.connection);
			if (!ksqlReads(input.statement)) throw new Error("Only statements that read run here: SELECT, SHOW, LIST, DESCRIBE, EXPLAIN, PRINT.");
			const result = await services(connection).ksql.run(input.statement, { earliest: input.earliest === true });
			const text = result.kind === "rows" ? [result.columns.join(" | "), ...result.rows.map((row) => row.map((cell) => (typeof cell === "string" ? cell : JSON.stringify(cell))).join(" | "))].join("\n") : result.kind === "text" ? result.text : JSON.stringify(result.entities, null, 1);
			return text.length > TOOL_TEXT ? `${text.slice(0, TOOL_TEXT)}\n…` : text;
		},
	);
}
