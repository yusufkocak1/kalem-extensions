import { base64, request } from "./http.js";

/**
 * Each broker behind the same few calls, all over its HTTP management API:
 * `info()`, `queues()`, `browse(queue, count)`, `send(queue, { body, headers })`, `purge(queue)`,
 * `remove(queue, id)` and `move(queue, target, ids)` (`ids` null: every message).
 * A queue is `{ name, vhost?, depth, consumers, … }`; a message `{ id, body, headers, timestamp }`.
 */

export const KINDS = {
	rabbitmq: { name: "RabbitMQ", port: 15672, path: "", note: "Management plugin (15672)" },
	activemq: { name: "ActiveMQ Classic", port: 8161, path: "/api/jolokia", note: "Web console's Jolokia (8161)" },
	artemis: { name: "ActiveMQ Artemis", port: 8161, path: "/console/jolokia", note: "Web console's Jolokia (8161)" },
	ibmmq: { name: "IBM MQ", port: 9443, path: "/ibmmq/rest", note: "mqweb REST API (9443)" },
};

const BATCH = 100;

class BrokerError extends Error {}

function check(response, what) {
	if (response.status === 401) throw new BrokerError("401: the user or password was not accepted.");
	if (response.status === 403) throw new BrokerError(`403: this user may not ${what}.`);
	if (response.status >= 300) {
		const json = response.json ?? {};
		const reason = json.reason ?? json.error?.[0]?.message ?? json.error ?? json.message ?? response.text.slice(0, 300);
		throw new BrokerError(`${response.status}: ${typeof reason === "string" ? reason : JSON.stringify(reason)}`);
	}
	return response;
}

const text = (value) => (value === null || value === undefined ? "" : String(value));

// --- RabbitMQ -------------------------------------------------------------------------------

function rabbitmq(kalem, connection, password) {
	const auth = { Authorization: `Basic ${base64(`${connection.user}:${password}`)}` };
	const call = async (method, path, body, what = "do that") => check(await request(kalem, `${connection.url}/api${path}`, { method, headers: auth, body }), what).json;
	const vhostOf = (queue) => encodeURIComponent(queue.vhost ?? "/");
	const take = (queue, count, requeue, shorten = true) =>
		call("POST", `/queues/${vhostOf(queue)}/${encodeURIComponent(queue.name)}/get`, { count, ackmode: requeue ? "ack_requeue_true" : "ack_requeue_false", encoding: "auto", ...(shorten ? { truncate: 1_000_000 } : {}) }, "read this queue");
	const message = (each, index) => ({
		id: String(each.properties?.message_id ?? `#${index + 1}`),
		body: each.payload_encoding === "base64" ? `⟨base64⟩ ${each.payload}` : text(each.payload),
		headers: { ...(each.properties?.headers ?? {}), ...Object.fromEntries(Object.entries(each.properties ?? {}).filter(([key]) => key !== "headers")), routing_key: each.routing_key, exchange: each.exchange, redelivered: each.redelivered },
		timestamp: each.properties?.timestamp ? each.properties.timestamp * 1000 : null,
		size: each.payload_bytes,
	});
	const publish = (queue, body, headers = {}, properties = {}, encoding = "string") =>
		call("POST", `/exchanges/${vhostOf(queue)}/amq.default/publish`, { properties: { delivery_mode: 2, ...properties, headers }, routing_key: queue.name, payload: body, payload_encoding: encoding }, "send to this queue");
	return {
		browseNote: "RabbitMQ has no browsing: the messages are taken and put back, so they are marked redelivered and may change order.",
		canRemoveOne: false,
		async info() {
			const overview = await call("GET", "/overview", undefined, "see the broker");
			return { product: "RabbitMQ", version: overview.rabbitmq_version ?? overview.management_version ?? "?", cluster: overview.cluster_name ?? "" };
		},
		async queues() {
			const list = await call("GET", "/queues?columns=name,vhost,messages,messages_ready,messages_unacknowledged,consumers,state,type", undefined, "list queues");
			return list.map((each) => ({ name: each.name, vhost: each.vhost, depth: each.messages ?? 0, ready: each.messages_ready ?? 0, unacked: each.messages_unacknowledged ?? 0, consumers: each.consumers ?? 0, state: each.state ?? "", type: each.type ?? "" }));
		},
		async browse(queue, count) {
			return (await take(queue, count, true)).map(message);
		},
		async send(queue, { body, headers }) {
			const result = await publish(queue, body, headers);
			if (result?.routed === false) throw new BrokerError(`The message was not routed: is there a queue called ${queue.name}?`);
		},
		async purge(queue) {
			await call("DELETE", `/queues/${vhostOf(queue)}/${encodeURIComponent(queue.name)}/contents`, undefined, "purge this queue");
		},
		async remove() {
			throw new BrokerError("RabbitMQ cannot delete one message: purge the queue, or move its messages.");
		},
		/**
		 * A classic queue's messages are copied to the target before they are taken off the source, so
		 * a failure leaves copies behind instead of losing messages. A quorum queue puts what was only
		 * looked at behind the others, so there each message is taken alone, and put back on failure.
		 */
		async move(queue, target, ids, depth) {
			if (ids !== null) throw new BrokerError("RabbitMQ moves the messages at the head of the queue, not chosen ones.");
			const to = { ...queue, name: target };
			const copy = async (where, each) => {
				const { headers = {}, ...properties } = each.properties ?? {};
				const result = await publish(where, each.payload, headers, properties, each.payload_encoding);
				if (result?.routed === false) throw new BrokerError(`The message was not routed: is there a queue called ${where.name}?`);
			};
			const keyOf = (each) => JSON.stringify([each.payload, each.payload_encoding, each.properties]);
			let total = null;
			let moved = 0;
			const seen = (batch) => (total ??= Math.max(depth, batch.length + (batch.at(-1)?.message_count ?? 0)));
			const stopped = (error) => new BrokerError(`Moved ${moved} of ${total} messages; the rest are still in ${queue.name}. ${error.message}`);
			const copyTaken = async (each) => {
				try {
					await copy(to, each);
				} catch (error) {
					await copy(queue, each).catch(() => {
						throw new BrokerError(`Moved ${moved} of ${total} messages. ${error.message} This one could not be put back in ${queue.name}: ${text(each.payload)}`);
					});
					throw stopped(error);
				}
				moved++;
			};

			if (queue.type === "quorum") {
				while (total === null || moved < total) {
					const batch = await take(queue, 1, false, false);
					if (batch.length === 0) break;
					seen(batch);
					await copyTaken(batch[0]);
				}
				return moved;
			}

			while (total === null || moved < total) {
				const batch = await take(queue, total === null ? BATCH : Math.min(BATCH, total - moved), true, false);
				if (batch.length === 0) break;
				seen(batch);
				const copied = [];
				let failure = null;
				for (const each of batch) {
					try {
						await copy(to, each);
						copied.push(keyOf(each));
					} catch (error) {
						failure = error;
						break;
					}
				}
				for (let left = copied.length; left > 0; left--) {
					const [each] = await take(queue, 1, false, false);
					if (!each) break;
					const at = copied.indexOf(keyOf(each));
					if (at === -1) await copyTaken(each);
					else {
						copied.splice(at, 1);
						moved++;
					}
				}
				if (failure) throw stopped(failure);
			}
			return moved;
		},
	};
}

// --- ActiveMQ Classic and Artemis, through Jolokia ----------------------------------------

function jolokia(kalem, connection, password, base) {
	const headers = { Authorization: `Basic ${base64(`${connection.user}:${password}`)}`, Origin: connection.url };
	return async (body, what = "do that") => {
		const response = check(await request(kalem, `${connection.url}${base}`, { method: "POST", headers, body }), what);
		const json = response.json;
		if (!json) throw new BrokerError(`${connection.url}${base} did not answer with JSON: is Jolokia there?`);
		if (json.status !== 200) {
			if (json.status === 403) throw new BrokerError(`403: Jolokia refused it (${json.error ?? "access"}); its access rules may not allow this address.`);
			throw new BrokerError(json.error ?? `Jolokia answered ${json.status}`);
		}
		return json.value;
	};
}

const browsed = (each, index) => {
	const id = text(each.JMSMessageID ?? each.messageID ?? each.messageId ?? `#${index + 1}`);
	const body = each.Text ?? each.text ?? each.BodyPreview ?? each.bodyPreview ?? (each.ContentMap ? JSON.stringify(each.ContentMap) : "");
	const headers = {};
	for (const [key, value] of Object.entries(each)) {
		if (["Text", "text", "BodyPreview", "bodyPreview", "StringProperties", "BooleanProperties", "IntProperties", "LongProperties", "DoubleProperties", "FloatProperties", "ShortProperties", "ByteProperties", "BodyLength"].includes(key)) continue;
		if (value !== null && typeof value !== "object") headers[key] = value;
	}
	for (const group of ["StringProperties", "IntProperties", "LongProperties", "BooleanProperties", "DoubleProperties"])
		if (each[group] && typeof each[group] === "object") Object.assign(headers, each[group]);
	const time = each.JMSTimestamp ?? each.timestamp;
	return { id, body: Array.isArray(body) ? String.fromCharCode(...body) : text(body), headers, timestamp: time ? new Date(time).getTime() : null };
};

function activemq(kalem, connection, password) {
	const call = jolokia(kalem, connection, password, KINDS.activemq.path);
	const broker = connection.broker || "*";
	const mbean = (queue) => `org.apache.activemq:type=Broker,brokerName=${connection.broker || queue.broker},destinationType=Queue,destinationName=${queue.name}`;
	return {
		browseNote: "",
		canRemoveOne: true,
		async info() {
			const value = await call({ type: "read", mbean: `org.apache.activemq:type=Broker,brokerName=${broker}`, attribute: ["BrokerName", "BrokerVersion"] }, "see the broker");
			const first = Object.values(value).find((each) => each && typeof each === "object" && "BrokerVersion" in each) ?? value;
			return { product: "ActiveMQ Classic", version: first.BrokerVersion ?? "?", cluster: first.BrokerName ?? "" };
		},
		async queues() {
			const value = await call({ type: "read", mbean: `org.apache.activemq:type=Broker,brokerName=${broker},destinationType=Queue,destinationName=*`, attribute: ["Name", "QueueSize", "ConsumerCount", "EnqueueCount", "DequeueCount"] }, "list queues");
			return Object.entries(value).map(([name, each]) => ({ name: each.Name, broker: /brokerName=([^,]+)/.exec(name)?.[1], depth: each.QueueSize ?? 0, consumers: each.ConsumerCount ?? 0, enqueued: each.EnqueueCount, dequeued: each.DequeueCount }));
		},
		async browse(queue, count) {
			const list = (await call({ type: "exec", mbean: mbean(queue), operation: "browse()", arguments: [] }, "read this queue")) ?? [];
			return list.slice(0, count).map(browsed);
		},
		async send(queue, { body, headers }) {
			if (Object.keys(headers).length > 0) await call({ type: "exec", mbean: mbean(queue), operation: "sendTextMessage(java.util.Map,java.lang.String)", arguments: [headers, body] }, "send to this queue");
			else await call({ type: "exec", mbean: mbean(queue), operation: "sendTextMessage(java.lang.String)", arguments: [body] }, "send to this queue");
		},
		async purge(queue) {
			await call({ type: "exec", mbean: mbean(queue), operation: "purge()", arguments: [] }, "purge this queue");
		},
		async remove(queue, id) {
			const done = await call({ type: "exec", mbean: mbean(queue), operation: "removeMessage(java.lang.String)", arguments: [id] }, "delete messages");
			if (done === false) throw new BrokerError(`No message ${id} is in ${queue.name}.`);
		},
		async move(queue, target, ids) {
			if (ids === null) return call({ type: "exec", mbean: mbean(queue), operation: "moveMatchingMessagesTo(java.lang.String,java.lang.String)", arguments: ["", target] }, "move messages");
			for (const id of ids) {
				const done = await call({ type: "exec", mbean: mbean(queue), operation: "moveMessageTo(java.lang.String,java.lang.String)", arguments: [id, target] }, "move messages");
				if (done === false) throw new BrokerError(`No message ${id} is in ${queue.name}.`);
			}
			return ids.length;
		},
	};
}

function artemis(kalem, connection, password) {
	const call = jolokia(kalem, connection, password, KINDS.artemis.path);
	const broker = connection.broker ? `"${connection.broker}"` : "*";
	const mbean = (queue) => `org.apache.activemq.artemis:broker=${queue.broker},component=addresses,address="${queue.address}",subcomponent=queues,routing-type="${queue.routing}",queue="${queue.name}"`;
	return {
		browseNote: "",
		canRemoveOne: true,
		async info() {
			const value = await call({ type: "read", mbean: `org.apache.activemq.artemis:broker=${broker}`, attribute: ["Version", "Name"] }, "see the broker");
			const first = Object.values(value).find((each) => each && typeof each === "object" && "Version" in each) ?? value;
			return { product: "ActiveMQ Artemis", version: first.Version ?? "?", cluster: first.Name ?? "" };
		},
		async queues() {
			const value = await call(
				{ type: "read", mbean: `org.apache.activemq.artemis:broker=${broker},component=addresses,address=*,subcomponent=queues,routing-type=*,queue=*`, attribute: ["Name", "Address", "MessageCount", "ConsumerCount", "MessagesAdded", "RoutingType"] },
				"list queues",
			);
			return Object.entries(value)
				.map(([name, each]) => ({ name: each.Name, address: each.Address, routing: String(each.RoutingType ?? "ANYCAST").toLowerCase(), broker: /broker=("[^"]+"|[^,]+)/.exec(name)?.[1], depth: each.MessageCount ?? 0, consumers: each.ConsumerCount ?? 0, enqueued: each.MessagesAdded }))
				.filter((each) => !/^\$|^activemq\.management/.test(each.name));
		},
		async browse(queue, count) {
			const list = (await call({ type: "exec", mbean: mbean(queue), operation: "browse()", arguments: [] }, "read this queue")) ?? [];
			return list.slice(0, count).map(browsed);
		},
		async send(queue, { body, headers }) {
			await call({ type: "exec", mbean: mbean(queue), operation: "sendMessage(java.util.Map,int,java.lang.String,boolean,java.lang.String,java.lang.String)", arguments: [headers, 3, body, true, connection.user, password] }, "send to this queue");
		},
		async purge(queue) {
			await call({ type: "exec", mbean: mbean(queue), operation: "removeAllMessages()", arguments: [] }, "purge this queue");
		},
		async remove(queue, id) {
			const done = await call({ type: "exec", mbean: mbean(queue), operation: "removeMessage(long)", arguments: [Number(id)] }, "delete messages");
			if (done === false) throw new BrokerError(`No message ${id} is in ${queue.name}.`);
		},
		async move(queue, target, ids) {
			if (ids === null) return call({ type: "exec", mbean: mbean(queue), operation: "moveMessages(java.lang.String,java.lang.String)", arguments: ["", target] }, "move messages");
			for (const id of ids) await call({ type: "exec", mbean: mbean(queue), operation: "moveMessage(long,java.lang.String)", arguments: [Number(id), target] }, "move messages");
			return ids.length;
		},
	};
}

// --- IBM MQ, through the mqweb REST API ------------------------------------------------------

function ibmmq(kalem, connection, password) {
	const auth = { Authorization: `Basic ${base64(`${connection.user}:${password}`)}`, "ibm-mq-rest-csrf-token": "kalem" };
	const qmgr = () => {
		if (!connection.broker) throw new BrokerError("Give the queue manager's name in the connection.");
		return encodeURIComponent(connection.broker);
	};
	const base = `${connection.url}${KINDS.ibmmq.path}`;
	const call = async (method, path, options = {}, what = "do that") => check(await request(kalem, `${base}${path}`, { method, headers: { ...auth, ...(options.headers ?? {}) }, body: options.body }), what);
	const messaging = (queue) => `/v2/messaging/qmgr/${qmgr()}/queue/${encodeURIComponent(queue.name)}`;
	const read = async (queue, id, destructive) => {
		const response = await call(destructive ? "DELETE" : "GET", `${messaging(queue)}/message${id ? `?messageId=${encodeURIComponent(id)}` : ""}`, {}, "read this queue");
		if (response.status === 204) return null;
		const headers = Object.fromEntries(Object.entries(response.headers ?? {}).filter(([key]) => /^ibm-mq-/i.test(key)).map(([key, value]) => [key.replace(/^ibm-mq-(?:md-)?/i, ""), value]));
		return { id: headers.messageId ?? id ?? "", body: response.text, headers, timestamp: null };
	};
	return {
		browseNote: "",
		canRemoveOne: true,
		async info() {
			const response = await call("GET", `/v2/admin/qmgr/${qmgr()}`, {}, "see the queue manager");
			const found = response.json?.qmgr?.[0] ?? {};
			const installation = await call("GET", "/v2/admin/installation", {}, "see the installation").catch(() => null);
			return { product: "IBM MQ", version: installation?.json?.installation?.[0]?.version ?? "?", cluster: `${found.name ?? connection.broker} (${found.state ?? "?"})` };
		},
		async queues() {
			const response = await call("GET", `/v2/admin/qmgr/${qmgr()}/queue?type=local&status=status.currentDepth,status.openInputCount`, {}, "list queues");
			return (response.json?.queue ?? []).filter((each) => !/^SYSTEM\./.test(each.name)).map((each) => ({ name: each.name, depth: each.status?.currentDepth ?? 0, consumers: each.status?.openInputCount ?? 0 }));
		},
		async browse(queue, count) {
			const response = await call("GET", `${messaging(queue)}/messagelist?limit=${count}`, {}, "read this queue");
			const list = response.json?.messages ?? [];
			const out = [];
			for (const each of list.slice(0, count)) {
				const found = await read(queue, each.messageId, false).catch(() => null);
				out.push({ ...(found ?? { body: "", headers: {} }), id: each.messageId, headers: { ...each, ...(found?.headers ?? {}) }, timestamp: each.putDate ? Date.parse(`${each.putDate}`) || null : null });
			}
			return out;
		},
		async send(queue, { body, headers }) {
			const extra = Object.fromEntries(Object.entries(headers).map(([key, value]) => [`ibm-mq-usr-${key}`, String(value)]));
			await call("POST", `${messaging(queue)}/message`, { headers: { "Content-Type": "text/plain;charset=utf-8", ...extra }, body }, "send to this queue");
		},
		async purge(queue) {
			await call("POST", `/v2/admin/action/qmgr/${qmgr()}/mqsc`, { body: { type: "runCommand", parameters: { command: `CLEAR QLOCAL('${queue.name.replaceAll("'", "''")}')` } } }, "clear this queue");
		},
		async remove(queue, id) {
			if ((await read(queue, id, true)) === null) throw new BrokerError(`No message ${id} is in ${queue.name}.`);
		},
		async move(queue, target, ids, total) {
			let moved = 0;
			const wanted = ids ?? Array.from({ length: total }, () => null);
			for (const id of wanted) {
				const found = await read(queue, id, false);
				if (found === null) break;
				if (!found.id) throw new BrokerError("IBM MQ did not say which message this is, so it was not moved.");
				try {
					await call("POST", `${messaging({ name: target })}/message`, { headers: { "Content-Type": "text/plain;charset=utf-8" }, body: found.body }, "send to that queue");
				} catch (error) {
					throw new BrokerError(`Moved ${moved} of ${wanted.length} messages; the rest are still in ${queue.name}. ${error.message}`);
				}
				await read(queue, found.id, true);
				moved++;
			}
			return moved;
		},
	};
}

export function broker(kalem, connection, password) {
	switch (connection.kind) {
		case "activemq":
			return activemq(kalem, connection, password);
		case "artemis":
			return artemis(kalem, connection, password);
		case "ibmmq":
			return ibmmq(kalem, connection, password);
		default:
			return rabbitmq(kalem, connection, password);
	}
}
