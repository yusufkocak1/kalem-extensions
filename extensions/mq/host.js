import { broker, KINDS } from "./brokers.js";
import { connectionStore, newId } from "./connections.js";
import { baseUrl } from "./http.js";
import { translator } from "./i18n.js";

const TOOL_TEXT = 30_000;

function normalize(raw = {}) {
	const kind = Object.hasOwn(KINDS, raw.kind) ? raw.kind : "rabbitmq";
	return {
		id: typeof raw.id === "string" && raw.id !== "" ? raw.id : newId(),
		name: String(raw.name ?? "").trim() || `${KINDS[kind].name} ${baseUrl(raw.url).replace(/^https?:\/\//, "")}`.trim(),
		kind,
		url: baseUrl(raw.url),
		broker: String(raw.broker ?? "").trim(),
		user: String(raw.user ?? "").trim(),
		savePassword: raw.savePassword === true,
		password: String(raw.password ?? ""),
		readOnly: raw.readOnly === true,
	};
}

export async function activate(kalem) {
	const t = translator(kalem.language);
	const store = await connectionStore(kalem, t, { normalize });
	/** id → { product, version, cluster } */
	const sessions = new Map();
	/** id → the queues last listed, by name */
	const known = new Map();

	const snapshot = () => ({ type: "state", connections: store.view(), sessions: Object.fromEntries(sessions), kinds: KINDS });
	const push = () => kalem.ui.post(snapshot());

	function client(connection, given) {
		const used = store.resolved(connection, given);
		if (!used.password && connection.user) throw new Error(t("Type the password of {0}: it is not saved.", connection.name));
		return broker(kalem, connection, used.password);
	}

	async function connect(id, given) {
		const connection = store.get(id);
		try {
			sessions.set(id, await client(connection, given).info());
			return sessions.get(id);
		} finally {
			await push();
		}
	}

	async function queues(connection) {
		if (!sessions.has(connection.id)) await connect(connection.id);
		const list = (await client(connection).queues()).sort((a, b) => a.name.localeCompare(b.name));
		known.set(connection.id, new Map(list.map((each) => [`${each.vhost ?? ""}|${each.name}`, each])));
		return list;
	}

	/** A queue as the broker described it: its vhost, address or broker name come with it. */
	async function queueOf(connection, name, vhost) {
		const key = `${vhost ?? ""}|${name}`;
		if (!known.get(connection.id)?.has(key)) await queues(connection);
		const list = [...(known.get(connection.id)?.values() ?? [])];
		const found = known.get(connection.id)?.get(key) ?? list.find((each) => each.name === name);
		if (!found) throw new Error(t("There is no queue {0} in {1}.", name, connection.name));
		return found;
	}

	const changed = (connection) => kalem.ui.post({ type: "changed", id: connection.id });

	function writable(connection) {
		if (connection.readOnly) throw new Error(t("{0} is read-only.", connection.name));
	}

	const ui = (name, handler) => kalem.ui.handle(name, handler);
	ui("state", async () => snapshot());
	ui("save", async (input) => {
		const saved = await store.save(input);
		sessions.delete(saved.id);
		known.delete(saved.id);
		await push();
		return saved.id;
	});
	ui("removeConnection", async ({ id }) => {
		sessions.delete(id);
		await store.remove(id);
		await push();
	});
	ui("test", async (input) => {
		const connection = normalize(input);
		const info = await broker(kalem, connection, String(input.password ?? "")).info();
		const list = await broker(kalem, connection, String(input.password ?? "")).queues();
		return `${info.product} ${info.version}${info.cluster ? `, ${info.cluster}` : ""}, ${t("{0} queues", list.length)}`;
	});
	ui("connect", async ({ id, password }) => connect(id, password ? { password } : undefined));
	ui("queues", async ({ id }) => queues(store.get(id)));
	ui("readOnly", async ({ id }) => store.get(id).readOnly);
	ui("browse", async ({ id, queue, vhost, count }) => {
		const connection = store.get(id);
		await queues(connection);
		const found = await queueOf(connection, queue, vhost);
		const api = client(connection);
		return { messages: await api.browse(found, Math.min(500, Number(count) || 50)), note: api.browseNote, canRemoveOne: api.canRemoveOne, queue: found };
	});
	ui("send", async ({ id, queue, vhost, body, headers }) => {
		const connection = store.get(id);
		writable(connection);
		await client(connection).send(await queueOf(connection, queue, vhost), { body: String(body ?? ""), headers: headers ?? {} });
		await changed(connection);
	});
	ui("purge", async ({ id, queue, vhost }) => {
		const connection = store.get(id);
		writable(connection);
		await client(connection).purge(await queueOf(connection, queue, vhost));
		await changed(connection);
	});
	ui("removeMessage", async ({ id, queue, vhost, message }) => {
		const connection = store.get(id);
		writable(connection);
		await client(connection).remove(await queueOf(connection, queue, vhost), message);
		await changed(connection);
	});
	ui("move", async ({ id, queue, vhost, target, ids }) => {
		const connection = store.get(id);
		writable(connection);
		await queues(connection);
		const found = await queueOf(connection, queue, vhost);
		const to = await queueOf(connection, target, vhost);
		if (to === found) throw new Error(t("Name another queue: the messages are already in {0}.", queue));
		if (to.vhost !== found.vhost) throw new Error(t("There is no queue {0} in {1}.", target, connection.name));
		try {
			return await client(connection).move(found, target, ids ?? null, found.depth);
		} finally {
			await changed(connection);
		}
	});
	ui("openQueue", async ({ id, queue, vhost }) => {
		const connection = store.get(id);
		await kalem.ui.openEditor("queue", { key: `queue:${id}:${vhost ?? ""}:${queue}`, title: queue, tooltip: `${connection.name} › ${vhost && vhost !== "/" ? `${vhost} › ` : ""}${queue}`, data: { id, queue, vhost: vhost ?? null } });
	});
	ui("openBrowser", async ({ id }) => {
		const connection = store.get(id);
		const console = { rabbitmq: "", activemq: "/admin/", artemis: "/console/", ibmmq: "/ibmmq/console/" }[connection.kind];
		await kalem.ui.openExternal(`${connection.url}${console}`);
	});

	await kalem.commands.register("open", () => kalem.ui.showPane("brokers"));

	const connectionParam = { type: "string", description: "The connection's name (may be left out when there is only one)" };
	const clip = (text) => (text.length > TOOL_TEXT ? `${text.slice(0, TOOL_TEXT)}\n…` : text);
	await kalem.assistant.registerTool(
		{
			name: "mq_queues",
			description: "The message brokers set up in Kalem's MQ pane (RabbitMQ, ActiveMQ Classic, ActiveMQ Artemis, IBM MQ), or one broker's queues with how many messages wait in each and how many consumers read them.",
			parameters: { type: "object", properties: { connection: connectionParam, filter: { type: "string" } }, required: [] },
		},
		async (input) => {
			if (store.all().length === 0) return "No message broker is set up.";
			const connection = store.find(input?.connection);
			const needle = String(input?.filter ?? "").toLowerCase();
			const list = (await queues(connection)).filter((each) => each.name.toLowerCase().includes(needle));
			const session = sessions.get(connection.id);
			return [`${connection.name}: ${session.product} ${session.version}${connection.readOnly ? ", read-only" : ""}`, ...list.map((each) => `${each.vhost && each.vhost !== "/" ? `${each.vhost}/` : ""}${each.name}: ${each.depth} messages, ${each.consumers} consumers`)].join("\n");
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "mq_browse",
			description: "Shows the messages waiting in a queue (at most 100) with their headers, without taking them off the queue (RabbitMQ puts them back, marked redelivered).",
			parameters: { type: "object", properties: { connection: connectionParam, queue: { type: "string" }, vhost: { type: "string" }, count: { type: "number" }, contains: { type: "string" } }, required: ["queue"] },
		},
		async (input) => {
			const connection = store.find(input?.connection);
			const found = await queueOf(connection, input.queue, input.vhost);
			let messages = await client(connection).browse(found, Math.min(100, Number(input.count) || 20));
			if (input.contains) messages = messages.filter((each) => `${each.body}\n${JSON.stringify(each.headers)}`.includes(input.contains));
			if (messages.length === 0) return `No message in ${input.queue}${input.contains ? " matches" : ""} (${found.depth} waiting).`;
			return clip(messages.map((each) => `[${each.id}] ${JSON.stringify(each.headers)}\n${each.body}`).join("\n\n"));
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "mq_send",
			description: "Puts a text message (JSON, XML…) on a queue, with optional headers. The user is asked first; read-only connections refuse it.",
			parameters: { type: "object", properties: { connection: connectionParam, queue: { type: "string" }, vhost: { type: "string" }, body: { type: "string" }, headers: { type: "object" } }, required: ["queue", "body"] },
			writes: true,
		},
		async (input) => {
			const connection = store.find(input?.connection);
			writable(connection);
			await client(connection).send(await queueOf(connection, input.queue, input.vhost), { body: String(input.body), headers: input.headers ?? {} });
			return `Sent to ${input.queue}.`;
		},
	);
}
