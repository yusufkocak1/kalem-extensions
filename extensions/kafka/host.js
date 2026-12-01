import { javaBridge } from "./bridge.js";
import { connectionStore, newId } from "./connections.js";
import { fetchJars } from "./fetch.js";
import { translator } from "./i18n.js";

export const LIBRARIES = [
	"org.apache.kafka:kafka-clients:4.4.0",
	"org.slf4j:slf4j-api:1.7.36",
	"org.slf4j:slf4j-nop:1.7.36",
	"at.yawk.lz4:lz4-java:1.11.2",
	"org.xerial.snappy:snappy-java:1.1.10.7",
	"com.github.luben:zstd-jni:1.5.7-17",
];
const TOOL_TEXT = 40_000;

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
	if (value.schemaId !== undefined) return `(Schema Registry, schema ${value.schemaId}, ${value.length} bytes)`;
	if (value.base64 !== undefined) return `(binary, ${value.length} bytes, base64 ${value.base64.slice(0, 200)})`;
	return value.text;
};

export async function activate(kalem) {
	const t = translator(kalem.language);
	const store = await connectionStore(kalem, t, { normalize, needsSecret: (connection) => connection.security.startsWith("SASL") });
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

	const snapshot = () => ({ type: "state", connections: store.view(), sessions: Object.fromEntries(sessions) });
	const push = () => kalem.ui.post(snapshot());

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
		if (sessions.has(saved.id)) {
			sessions.delete(saved.id);
			await bridge.command("close", { cid: saved.id }).catch(() => {});
		}
		await push();
		return saved.id;
	});
	ui("removeConnection", async ({ id }) => {
		sessions.delete(id);
		await bridge.command("close", { cid: id }).catch(() => {});
		await store.remove(id);
		await push();
	});
	ui("test", async (input) => {
		const connection = normalize(input);
		const cid = newId("test");
		const info = await bridge.command("connect", { cid, properties: clientProperties(connection, String(input.password ?? "")) });
		await bridge.command("close", { cid }).catch(() => {});
		return info;
	});
	ui("connect", async ({ id, password }) => connect(id, { password }));
	ui("disconnect", async ({ id }) => {
		sessions.delete(id);
		store.forget(id);
		await bridge.command("close", { cid: id }).catch(() => {});
		await push();
	});
	ui("topics", async ({ id, internal }) => kafka(store.get(id), "topics", { internal: internal === true }));
	ui("groups", async ({ id }) => kafka(store.get(id), "groups"));
	ui("topic", async ({ id, topic }) => kafka(store.get(id), "topic", { topic }));
	ui("group", async ({ id, group }) => kafka(store.get(id), "group", { group }));
	ui("consume", async ({ id, ...input }) => kafka(store.get(id), "consume", input));
	ui("produce", async ({ id, ...input }) => {
		const connection = store.get(id);
		writable(connection);
		return kafka(connection, "produce", input);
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
		await kalem.ui.closeEditor(`topic:${id}:${topic}`);
	});
	ui("deleteRecords", async ({ id, topic }) => {
		const connection = store.get(id);
		writable(connection);
		return kafka(connection, "deleteRecords", { topic });
	});
	ui("alterConfig", async ({ id, ...input }) => {
		const connection = store.get(id);
		writable(connection);
		return kafka(connection, "alterConfig", input);
	});
	ui("resetOffsets", async ({ id, ...input }) => {
		const connection = store.get(id);
		writable(connection);
		return kafka(connection, "resetOffsets", input);
	});
	ui("deleteGroup", async ({ id, group }) => {
		const connection = store.get(id);
		writable(connection);
		await kafka(connection, "deleteGroup", { group });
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
			let records = result.records;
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
			return `Sent to ${input.topic} partition ${sent.partition} at offset ${sent.offset}.`;
		},
	);
}
