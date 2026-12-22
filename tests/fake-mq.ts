import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

interface Message {
	id: string;
	body: string;
	headers: Record<string, string>;
	time: number;
}

/**
 * Four stand-in brokers on one server, each at its own prefix and with its own web API:
 * RabbitMQ at /rabbit (guest:guest), ActiveMQ Classic at /amq (admin:admin, Jolokia),
 * ActiveMQ Artemis at /artemis (admin:admin, Jolokia) and IBM MQ at /ibm (mqadmin:passw0rd,
 * queue manager QM1).
 */
export async function fakeMq({ quorum = false } = {}) {
	let seq = 1;
	const message = (body: string, headers: Record<string, string> = {}): Message => ({ id: `ID:${seq++}`, body, headers, time: Date.parse("2026-11-20T10:00:00Z") + seq * 1000 });
	const brokers = {
		rabbit: new Map<string, Message[]>([
			["orders", [message('{"order":1,"total":42}', { source: "shop" }), message('{"order":2,"total":7}')]],
			["orders.dlq", [message('{"order":0,"error":"timeout"}')]],
		]),
		amq: new Map<string, Message[]>([
			["invoices", [message("<invoice id='1'/>"), message("<invoice id='2'/>")]],
			["invoices.DLQ", []],
		]),
		artemis: new Map<string, Message[]>([["payments", [message('{"payment":9}')]]]),
		ibm: new Map<string, Message[]>([["DEV.QUEUE.1", [message("hello from MQ")]], ["SYSTEM.DEFAULT.LOCAL.QUEUE", []]]),
	};
	const requests: string[] = [];
	/** How many more messages RabbitMQ accepts before it answers with an error. */
	let accepts = Number.POSITIVE_INFINITY;
	const json = (response: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}) => {
		response.writeHead(status, { "Content-Type": "application/json", ...headers });
		response.end(value === undefined ? "" : JSON.stringify(value));
	};
	const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

	function rabbit(method: string, path: string, body: string, response: ServerResponse) {
		const queues = brokers.rabbit;
		if (path === "/api/overview") return json(response, 200, { rabbitmq_version: "3.13.7", cluster_name: "rabbit@local" });
		if (path.startsWith("/api/queues?")) return json(response, 200, [...queues].map(([name, list]) => ({ name, vhost: "/", messages: list.length, messages_ready: list.length, messages_unacknowledged: 0, consumers: name === "orders" ? 1 : 0, state: "running", type: quorum ? "quorum" : "classic" })));
		let match = /^\/api\/queues\/%2F\/([^/]+)\/get$/.exec(path);
		if (match && method === "POST") {
			const list = queues.get(decodeURIComponent(match[1])) ?? [];
			const request = JSON.parse(body);
			const taken = list.slice(0, request.count);
			if (request.ackmode === "ack_requeue_false") list.splice(0, taken.length);
			else if (quorum) list.push(...list.splice(0, taken.length));
			const left = request.ackmode === "ack_requeue_false" ? list.length : list.length - taken.length;
			return json(response, 200, taken.map((each, index) => ({ message_count: left + taken.length - 1 - index, payload: each.body, payload_bytes: each.body.length, payload_encoding: "string", redelivered: request.ackmode === "ack_requeue_true", exchange: "", routing_key: decodeURIComponent(match?.[1] ?? ""), properties: { message_id: each.id, timestamp: Math.floor(each.time / 1000), headers: each.headers } })));
		}
		match = /^\/api\/queues\/%2F\/([^/]+)\/contents$/.exec(path);
		if (match && method === "DELETE") {
			queues.get(decodeURIComponent(match[1]))?.splice(0);
			return json(response, 204, undefined);
		}
		if (path === "/api/exchanges/%2F/amq.default/publish" && method === "POST") {
			const request = JSON.parse(body);
			const list = queues.get(request.routing_key);
			if (accepts <= 0) return json(response, 500, { error: "internal_error", reason: "disk alarm" });
			if (!list) return json(response, 200, { routed: false });
			accepts--;
			list.push({ ...message(request.payload, request.properties?.headers ?? {}), id: request.properties?.message_id ?? `ID:${seq++}` });
			return json(response, 200, { routed: true });
		}
		json(response, 404, { error: "Object Not Found", reason: "Not Found" });
	}

	/** Jolokia of ActiveMQ Classic or Artemis: reads of patterns and operations on queues. */
	function jolokia(kind: "amq" | "artemis", request: { type: string; mbean: string; operation?: string; arguments?: unknown[] }, response: ServerResponse) {
		const queues = brokers[kind];
		const ok = (value: unknown) => json(response, 200, { status: 200, value, request });
		if (request.type === "read") {
			if (kind === "amq" && request.mbean === "org.apache.activemq:type=Broker,brokerName=*") return ok({ "org.apache.activemq:brokerName=localhost,type=Broker": { BrokerName: "localhost", BrokerVersion: "6.1.4" } });
			if (kind === "artemis" && request.mbean === "org.apache.activemq.artemis:broker=*") return ok({ 'org.apache.activemq.artemis:broker="0.0.0.0"': { Version: "2.38.0", Name: "0.0.0.0" } });
			if (kind === "amq") return ok(Object.fromEntries([...queues].map(([name, list]) => [`org.apache.activemq:brokerName=localhost,destinationName=${name},destinationType=Queue,type=Broker`, { Name: name, QueueSize: list.length, ConsumerCount: 0, EnqueueCount: list.length, DequeueCount: 0 }])));
			return ok(
				Object.fromEntries(
					[...queues].map(([name, list]) => [`org.apache.activemq.artemis:address="${name}",broker="0.0.0.0",component=addresses,queue="${name}",routing-type="anycast",subcomponent=queues`, { Name: name, Address: name, MessageCount: list.length, ConsumerCount: 2, MessagesAdded: list.length, RoutingType: "ANYCAST" }]),
				),
			);
		}
		const name = kind === "amq" ? /destinationName=([^,]+)/.exec(request.mbean)?.[1] : /queue="([^"]+)"/.exec(request.mbean)?.[1];
		const list = queues.get(name ?? "");
		if (!list) return json(response, 200, { status: 404, error: `javax.management.InstanceNotFoundException : ${request.mbean}` });
		const args = request.arguments ?? [];
		switch (request.operation) {
			case "browse()":
				return ok(kind === "amq" ? list.map((each) => ({ JMSMessageID: each.id, Text: each.body, JMSTimestamp: each.time, JMSDeliveryMode: "PERSISTENT", StringProperties: each.headers })) : list.map((each) => ({ messageID: Number(each.id.slice(3)), text: each.body, timestamp: each.time, durable: true, StringProperties: each.headers })));
			case "sendTextMessage(java.lang.String)":
				list.push(message(String(args[0])));
				return ok(each(list).id);
			case "sendTextMessage(java.util.Map,java.lang.String)":
			case "sendMessage(java.util.Map,int,java.lang.String,boolean,java.lang.String,java.lang.String)": {
				const [headers, ...rest] = args as [Record<string, string>, ...unknown[]];
				list.push(message(String(request.operation?.startsWith("sendText") ? rest[0] : rest[1]), headers));
				return ok(each(list).id);
			}
			case "purge()":
			case "removeAllMessages()":
				return ok((list.splice(0), null));
			case "removeMessage(java.lang.String)":
			case "removeMessage(long)": {
				const at = list.findIndex((each) => each.id === String(args[0]) || each.id === `ID:${args[0]}`);
				if (at === -1) return ok(false);
				list.splice(at, 1);
				return ok(true);
			}
			case "moveMessageTo(java.lang.String,java.lang.String)": {
				const at = list.findIndex((each) => each.id === String(args[0]));
				const target = queues.get(String(args[1]));
				if (at === -1 || !target) return ok(false);
				target.push(...list.splice(at, 1));
				return ok(true);
			}
			case "moveMatchingMessagesTo(java.lang.String,java.lang.String)":
			case "moveMessages(java.lang.String,java.lang.String)": {
				const target = queues.get(String(args[1]));
				if (!target) return json(response, 200, { status: 500, error: "No such destination" });
				const moved = list.splice(0);
				target.push(...moved);
				return ok(moved.length);
			}
			default:
				return json(response, 200, { status: 400, error: `No operation ${request.operation}` });
		}
	}
	const each = (list: Message[]) => list[list.length - 1];

	function ibm(method: string, url: URL, body: string, response: ServerResponse, headers: Record<string, string | string[] | undefined>) {
		const queues = brokers.ibm;
		const path = url.pathname.replace(/^\/ibmmq\/rest/, "");
		if (method !== "GET" && !headers["ibm-mq-rest-csrf-token"]) return json(response, 403, { error: [{ message: "MQWB0115E: The CSRF token is missing." }] });
		if (path === "/v2/admin/qmgr/QM1") return json(response, 200, { qmgr: [{ name: "QM1", state: "running" }] });
		if (path === "/v2/admin/installation") return json(response, 200, { installation: [{ name: "Installation1", version: "9.4.1.0" }] });
		if (path === "/v2/admin/qmgr/QM1/queue") return json(response, 200, { queue: [...queues].map(([name, list]) => ({ name, type: "local", status: { currentDepth: list.length, openInputCount: 0 } })) });
		if (path === "/v2/admin/action/qmgr/QM1/mqsc") {
			const command = JSON.parse(body).parameters.command as string;
			const name = /CLEAR QLOCAL\('([^']+)'\)/.exec(command)?.[1] ?? "";
			queues.get(name)?.splice(0);
			return json(response, 200, { overallCompletionCode: 0, overallReasonCode: 0 });
		}
		const match = /^\/v2\/messaging\/qmgr\/QM1\/queue\/([^/]+)\/(message|messagelist)$/.exec(path);
		const list = queues.get(decodeURIComponent(match?.[1] ?? ""));
		if (!match || !list) return json(response, 404, { error: [{ message: "MQWB0009E: Could not find the queue" }] });
		if (match[2] === "messagelist") return json(response, 200, { messages: list.slice(0, Number(url.searchParams.get("limit") ?? 10)).map((each) => ({ messageId: each.id, format: "MQSTR", putDate: new Date(each.time).toISOString() })) });
		if (method === "POST") {
			const extra = Object.fromEntries(Object.entries(headers).filter(([key]) => key.startsWith("ibm-mq-usr-")).map(([key, value]) => [key.slice(11), String(value)]));
			list.push(message(body, extra));
			return json(response, 201, undefined);
		}
		const wanted = url.searchParams.get("messageId");
		const at = wanted ? list.findIndex((each) => each.id === wanted) : 0;
		if (at === -1 || list.length === 0) return json(response, 204, undefined);
		const found = list[at];
		if (method === "DELETE") list.splice(at, 1);
		response.writeHead(200, { "Content-Type": "text/plain;charset=utf-8", "ibm-mq-md-messageId": found.id, "ibm-mq-md-format": "MQSTR" });
		response.end(found.body);
	}

	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const body = Buffer.concat(chunks).toString();
		const url = new URL(request.url ?? "/", "http://localhost");
		const method = request.method ?? "GET";
		requests.push(`${method} ${url.pathname}${url.search}`);
		const [, prefix] = url.pathname.split("/");
		const rest = request.url?.slice(prefix.length + 1) ?? "/";
		if (prefix === "rabbit") {
			if (request.headers.authorization !== basic("guest", "guest")) return json(response, 401, { error: "not_authorized", reason: "Login failed" });
			return rabbit(method, rest, body, response);
		}
		if (prefix === "amq" || prefix === "artemis") {
			if (request.headers.authorization !== basic("admin", "admin")) return json(response, 401, { error: "unauthorized" });
			if (!request.headers.origin) return json(response, 200, { status: 403, error: "Origin null is not allowed to call this agent" });
			return jolokia(prefix, JSON.parse(body), response);
		}
		if (prefix === "ibm") {
			if (request.headers.authorization !== basic("mqadmin", "passw0rd")) return json(response, 401, { error: [{ message: "MQWB0111E: The user ID or password is wrong" }] });
			return ibm(method, new URL(rest, "http://localhost"), body, response, request.headers);
		}
		json(response, 404, {});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return { url, requests, accept: (count: number) => (accepts = count), queue: (broker: keyof typeof brokers, name: string) => brokers[broker].get(name), close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
