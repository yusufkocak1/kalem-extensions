import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

const PAYMENT = {
	type: "record",
	name: "Payment",
	namespace: "com.example.billing",
	fields: [
		{ name: "id", type: "string" },
		{ name: "amount", type: "double" },
		{ name: "note", type: ["null", "string"], default: null },
	],
};

/**
 * Stand-ins for the services beside Kafka, each under its own path: a Schema Registry at `/registry`
 * (user `sr`, password `secret`), Kafka Connect at `/connect` and ksqlDB at `/ksql`.
 */
export async function fakeKafkaServices() {
	const requests: string[] = [];
	const schemas: { id: number; schemaType: string; schema: string }[] = [{ id: 1, schemaType: "AVRO", schema: JSON.stringify(PAYMENT) }];
	const subjects = new Map<string, number[]>([["payments-value", [1]]]);
	const configs = new Map<string, string>();
	let global = "BACKWARD";
	const connectors = new Map<string, { config: Record<string, string>; state: string; tasks: string[] }>([
		["orders-sink", { config: { "connector.class": "io.confluent.connect.jdbc.JdbcSinkConnector", "tasks.max": "2", topics: "orders" }, state: "RUNNING", tasks: ["RUNNING", "FAILED"] }],
	]);

	const json = (response: ServerResponse, status: number, value: unknown, type = "application/json") => {
		response.writeHead(status, { "Content-Type": type });
		response.end(value === undefined ? "" : JSON.stringify(value));
	};
	const body = (request: IncomingMessage) =>
		new Promise<string>((resolve) => {
			let text = "";
			request.on("data", (chunk) => (text += chunk));
			request.on("end", () => resolve(text));
		});

	function registry(method: string, path: string, url: URL, input: any): [number, unknown] {
		const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
		const versionOf = (subject: string, version: string) => {
			const versions = subjects.get(subject);
			if (!versions) return null;
			const index = version === "latest" ? versions.length - 1 : Number(version) - 1;
			const id = versions[index];
			if (id === undefined) return null;
			const schema = schemas.find((each) => each.id === id)!;
			return { subject, version: index + 1, id, ...(schema.schemaType === "AVRO" ? {} : { schemaType: schema.schemaType }), schema: schema.schema };
		};
		const notFound: [number, unknown] = [404, { error_code: 40401, message: "Subject not found." }];
		if (parts[0] === "config") {
			const subject = parts[1];
			if (method === "PUT") {
				if (subject) configs.set(subject, input.compatibility);
				else global = input.compatibility;
				return [200, { compatibility: input.compatibility }];
			}
			if (method === "DELETE") {
				configs.delete(subject);
				return [200, { compatibilityLevel: global }];
			}
			if (!subject) return [200, { compatibilityLevel: global }];
			return configs.has(subject) ? [200, { compatibilityLevel: configs.get(subject) }] : [404, { error_code: 40408, message: `Subject '${subject}' does not have subject-level compatibility configured` }];
		}
		if (parts[0] === "mode") return [200, { mode: "READWRITE" }];
		if (parts[0] === "schemas" && parts[1] === "ids") {
			const schema = schemas.find((each) => each.id === Number(parts[2]));
			if (!schema) return [404, { error_code: 40403, message: "Schema not found" }];
			if (parts[3] === "versions")
				return [200, [...subjects].flatMap(([subject, versions]) => versions.flatMap((id, index) => (id === schema.id ? [{ subject, version: index + 1 }] : [])))];
			return [200, { ...(schema.schemaType === "AVRO" ? {} : { schemaType: schema.schemaType }), schema: schema.schema }];
		}
		if (parts[0] === "schemas" && url.searchParams.get("latestOnly") === "true") return [200, [...subjects.keys()].map((subject) => versionOf(subject, "latest"))];
		if (parts[0] === "subjects" && parts.length === 1) return [200, [...subjects.keys()]];
		if (parts[0] === "subjects") {
			const subject = parts[1];
			if (parts.length === 2 && method === "DELETE") {
				const versions = subjects.get(subject);
				if (!versions) return notFound;
				subjects.delete(subject);
				return [200, versions.map((_, index) => index + 1)];
			}
			if (parts[2] === "versions" && parts.length === 3) {
				if (method === "POST") {
					const existing = schemas.find((each) => each.schema === input.schema && each.schemaType === (input.schemaType ?? "AVRO"));
					const id = existing?.id ?? Math.max(...schemas.map((each) => each.id), 0) + 1;
					if (!existing) schemas.push({ id, schemaType: input.schemaType ?? "AVRO", schema: input.schema });
					const versions = subjects.get(subject) ?? [];
					if (!versions.includes(id)) versions.push(id);
					subjects.set(subject, versions);
					return [200, { id }];
				}
				const versions = subjects.get(subject);
				return versions ? [200, versions.map((_, index) => index + 1)] : notFound;
			}
			if (parts[2] === "versions" && method === "DELETE") {
				const versions = subjects.get(subject);
				if (!versions) return notFound;
				versions.splice(Number(parts[3]) - 1, 1);
				if (versions.length === 0) subjects.delete(subject);
				return [200, Number(parts[3])];
			}
			if (parts[2] === "versions") {
				const found = versionOf(subject, parts[3]);
				return found ? [200, found] : notFound;
			}
		}
		if (parts[0] === "compatibility") {
			const latest = versionOf(parts[2], "latest");
			if (!latest) return [404, { error_code: 40401, message: "Subject not found." }];
			const before = JSON.parse(latest.schema);
			const after = JSON.parse(input.schema);
			const added = (after.fields ?? []).filter((field: { name: string; default?: unknown }) => !before.fields.some((old: { name: string }) => old.name === field.name) && field.default === undefined);
			return [200, { is_compatible: added.length === 0, messages: added.map((field: { name: string }) => `READER_FIELD_MISSING_DEFAULT_VALUE: ${field.name}`) }];
		}
		return [404, { error_code: 404, message: "HTTP 404 Not Found" }];
	}

	function status(name: string) {
		const each = connectors.get(name)!;
		return {
			name,
			connector: { state: each.state, worker_id: "connect-1:8083" },
			tasks: each.tasks.map((state, id) => ({ id, state, worker_id: "connect-1:8083", ...(state === "FAILED" ? { trace: "org.apache.kafka.connect.errors.ConnectException: The database is not there" } : {}) })),
			type: name.endsWith("sink") ? "sink" : "source",
		};
	}
	const info = (name: string) => ({ name, config: { ...connectors.get(name)!.config, name }, tasks: [], type: name.endsWith("sink") ? "sink" : "source" });

	function connect(method: string, path: string, input: any): [number, unknown] {
		const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
		if (parts.length === 0) return [200, { version: "3.9.0", commit: "abc", kafka_cluster_id: "kalemTestCluster00000A" }];
		if (parts[0] === "connector-plugins") {
			if (parts[2] === "config") {
				const errors = input.topics ? [] : [{ value: { name: "topics", errors: ["Must configure one of topics or topics.regex"] } }];
				return [200, { name: parts[1], error_count: errors.length, configs: errors }];
			}
			return [
				200,
				[
					{ class: "io.confluent.connect.jdbc.JdbcSinkConnector", type: "sink", version: "10.7.4" },
					{ class: "org.apache.kafka.connect.mirror.MirrorSourceConnector", type: "source", version: "3.9.0" },
				],
			];
		}
		if (parts[0] !== "connectors") return [404, { error_code: 404, message: "HTTP 404 Not Found" }];
		const name = parts[1];
		if (!name) {
			if (method === "POST") {
				if (connectors.has(input.name)) return [409, { error_code: 409, message: `Connector ${input.name} already exists` }];
				connectors.set(input.name, { config: input.config, state: "RUNNING", tasks: ["RUNNING"] });
				return [201, info(input.name)];
			}
			return [200, Object.fromEntries([...connectors.keys()].sort().map((each) => [each, { status: status(each), info: info(each) }]))];
		}
		const each = connectors.get(name);
		if (!each) return [404, { error_code: 404, message: `Connector ${name} not found` }];
		switch (`${method} ${parts.slice(2).join("/")}`) {
			case "GET ":
				return [200, info(name)];
			case "GET status":
				return [200, status(name)];
			case "GET topics":
				return [200, { [name]: { topics: each.config.topics ? each.config.topics.split(",") : [] } }];
			case "PUT config":
				each.config = input;
				return [200, info(name)];
			case "PUT pause":
				each.state = "PAUSED";
				each.tasks = each.tasks.map(() => "PAUSED");
				return [202, undefined];
			case "PUT resume":
				each.state = "RUNNING";
				each.tasks = each.tasks.map(() => "RUNNING");
				return [202, undefined];
			case "POST restart":
				each.tasks = each.tasks.map(() => "RUNNING");
				return [202, status(name)];
			case "DELETE ":
				connectors.delete(name);
				return [204, undefined];
		}
		if (method === "POST" && parts[2] === "tasks" && parts[4] === "restart") {
			each.tasks[Number(parts[3])] = "RUNNING";
			return [204, undefined];
		}
		return [404, { error_code: 404, message: "HTTP 404 Not Found" }];
	}

	const streams = [{ type: "STREAM", name: "PAGEVIEWS", topic: "pageviews", keyFormat: "KAFKA", valueFormat: "JSON", isWindowed: false }];
	function ksql(path: string, input: any): [number, unknown] {
		if (path === "/info") return [200, { KsqlServerInfo: { version: "0.29.0", kafkaClusterId: "kalemTestCluster00000A", ksqlServiceId: "default_", serverStatus: "RUNNING" } }];
		const statement = String(input?.ksql ?? "").trim();
		if (path === "/ksql") {
			if (/^SHOW STREAMS/i.test(statement)) return [200, [{ "@type": "streams", statementText: statement, streams, warnings: [] }]];
			if (/^SHOW TABLES/i.test(statement)) return [200, [{ "@type": "tables", statementText: statement, tables: [], warnings: [] }]];
			if (/^SHOW QUERIES/i.test(statement)) return [200, [{ "@type": "queries", statementText: statement, queries: [], warnings: [] }]];
			const created = /^CREATE STREAM (\w+)/i.exec(statement);
			if (created) {
				streams.push({ type: "STREAM", name: created[1].toUpperCase(), topic: created[1].toLowerCase(), keyFormat: "KAFKA", valueFormat: "JSON", isWindowed: false });
				return [200, [{ "@type": "currentStatus", statementText: statement, commandId: "stream/X/create", commandStatus: { status: "SUCCESS", message: "Stream created" }, commandSequenceNumber: 2 }]];
			}
			return [400, { "@type": "statement_error", error_code: 40001, message: `line 1:1: Syntax Error\nStatement: ${statement}`, statementText: statement, entities: [] }];
		}
		if (path === "/query") {
			if (!/^SELECT/i.test(statement)) return [400, { "@type": "statement_error", error_code: 40001, message: "Not a query" }];
			const limit = Number(/LIMIT (\d+)/i.exec(statement)?.[1] ?? 2);
			const rows = [
				["/home", "ada", 3],
				["/cart", "linus", 1],
			].slice(0, limit);
			return [200, [{ header: { queryId: "transient_PAGEVIEWS_1", schema: "`PAGE` STRING, `USERID` STRING, `VIEWS` INTEGER" } }, ...rows.map((columns) => ({ row: { columns } })), ...(statement.includes("EMIT CHANGES") ? [{ finalMessage: "Limit Reached" }] : [])]];
		}
		return [404, { message: "not found" }];
	}

	const server = createServer(async (request, response) => {
		const url = new URL(request.url ?? "/", "http://localhost");
		const text = await body(request);
		const input = text ? JSON.parse(text) : undefined;
		requests.push(`${request.method} ${url.pathname}${url.search}`);
		if (url.pathname.startsWith("/registry")) {
			if (request.headers.authorization !== `Basic ${Buffer.from("sr:secret").toString("base64")}`) return json(response, 401, { error_code: 401, message: "Unauthorized" });
			const [code, value] = registry(request.method ?? "GET", url.pathname.slice("/registry".length), url, input);
			return json(response, code, value, "application/vnd.schemaregistry.v1+json");
		}
		if (url.pathname.startsWith("/connect")) {
			const [code, value] = connect(request.method ?? "GET", url.pathname.slice("/connect".length), input);
			return json(response, code, value);
		}
		if (url.pathname.startsWith("/ksql")) {
			const [code, value] = ksql(url.pathname.slice("/ksql".length), input);
			return json(response, code, value, "application/vnd.ksql.v1+json");
		}
		json(response, 404, { message: "not found" });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return {
		registry: `${base}/registry`,
		connect: `${base}/connect`,
		ksql: `${base}/ksql`,
		requests,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}
