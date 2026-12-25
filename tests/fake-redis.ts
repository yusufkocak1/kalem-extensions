import { createServer, type Socket } from "node:net";
import type { AddressInfo } from "node:net";

type Value =
	| { type: "string"; value: string }
	| { type: "hash"; value: Map<string, string> }
	| { type: "list"; value: string[] }
	| { type: "set"; value: Set<string> }
	| { type: "zset"; value: Map<string, number> }
	| { type: "stream"; value: { id: string; fields: string[] }[] };

class Reply {
	constructor(readonly text: string) {}
}
class Failure {
	constructor(readonly text: string) {}
}

type Out = string | number | null | Reply | Failure | Out[];

function encode(value: Out): string {
	if (value === null) return "$-1\r\n";
	if (value instanceof Reply) return `+${value.text}\r\n`;
	if (value instanceof Failure) return `-${value.text}\r\n`;
	if (typeof value === "number") return `:${value}\r\n`;
	if (Array.isArray(value)) return `*${value.length}\r\n${value.map(encode).join("")}`;
	return `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
}

const glob = (pattern: string) =>
	new RegExp(`^${pattern.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "s");

/** A stand-in Redis 7.2 server: the commands Kalem's Redis extension sends, kept in memory. */
export async function fakeRedis({ password = "" } = {}) {
	const dbs = new Map<number, Map<string, Value>>();
	const expiry = new Map<string, number>();
	const commands: string[][] = [];
	const db = (index: number) => {
		if (!dbs.has(index)) dbs.set(index, new Map());
		return dbs.get(index) as Map<string, Value>;
	};
	let streamSeq = 0;

	const seed = db(0);
	seed.set("user:1", { type: "hash", value: new Map([["name", "Ada Lovelace"], ["city", "London"]]) });
	seed.set("user:2", { type: "hash", value: new Map([["name", "Alan Turing"]]) });
	seed.set("session:abc", { type: "string", value: '{"user":1,"roles":["admin"]}' });
	expiry.set("0:session:abc", Date.now() + 3_600_000);
	seed.set("queue:jobs", { type: "list", value: ["a", "b", "c"] });
	seed.set("tags", { type: "set", value: new Set(["red", "blue"]) });
	seed.set("scores", { type: "zset", value: new Map([["ada", 10], ["alan", 7]]) });
	seed.set("events", { type: "stream", value: [{ id: "1700000000000-0", fields: ["kind", "login"] }] });
	seed.set("counter", { type: "string", value: "41" });
	db(3).set("other", { type: "string", value: "x" });

	function run(state: { db: number; authed: boolean }, args: string[]): Out {
		const name = args[0].toUpperCase();
		if (name === "AUTH") {
			const given = args.at(-1);
			if (given !== password) return new Failure("WRONGPASS invalid username-password pair or user is disabled.");
			state.authed = true;
			return new Reply("OK");
		}
		if (password && !state.authed) return new Failure("NOAUTH Authentication required.");
		const keys = db(state.db);
		const ttlKey = (key: string) => `${state.db}:${key}`;
		const get = (key: string) => {
			const at = expiry.get(ttlKey(key));
			if (at !== undefined && at < Date.now()) {
				keys.delete(key);
				expiry.delete(ttlKey(key));
			}
			return keys.get(key);
		};
		const wrong = new Failure("WRONGTYPE Operation against a key holding the wrong kind of value");
		const of = <T extends Value["type"]>(key: string, type: T, create = false): Extract<Value, { type: T }> | null | Failure => {
			const found = get(key);
			if (found === undefined) {
				if (!create) return null;
				const empty = { string: "", hash: new Map(), list: [], set: new Set(), zset: new Map(), stream: [] }[type];
				const made = { type, value: empty } as Extract<Value, { type: T }>;
				keys.set(key, made);
				return made;
			}
			return found.type === type ? (found as Extract<Value, { type: T }>) : wrong;
		};
		switch (name) {
			case "PING":
				return new Reply("PONG");
			case "SELECT":
				state.db = Number(args[1]);
				return new Reply("OK");
			case "CLIENT":
				return new Reply("OK");
			case "INFO":
				if ((args[1] ?? "").toLowerCase() === "keyspace")
					return [...dbs].filter(([, map]) => map.size > 0).map(([index, map]) => `db${index}:keys=${map.size},expires=0`).join("\r\n");
				return "# Server\r\nredis_version:7.2.0\r\nredis_mode:standalone\r\nos:Fake\r\n";
			case "COMMAND":
				return [null];
			case "CONFIG":
				return ["databases", "8"];
			case "DBSIZE":
				return keys.size;
			case "SCAN": {
				let pattern = "*";
				let type = "";
				let count = 10;
				for (let i = 2; i < args.length; i += 2) {
					const option = args[i].toUpperCase();
					if (option === "MATCH") pattern = args[i + 1];
					if (option === "TYPE") type = args[i + 1];
					if (option === "COUNT") count = Number(args[i + 1]);
				}
				const all = [...keys.keys()].sort();
				const start = Number(args[1]);
				const slice = all.slice(start, start + Math.min(count, 4));
				const next = start + 4 >= all.length ? 0 : start + 4;
				return [String(next), slice.filter((key) => glob(pattern).test(key) && (!type || get(key)?.type === type))];
			}
			case "TYPE":
				return new Reply(get(args[1])?.type ?? "none");
			case "PTTL": {
				if (!get(args[1])) return -2;
				const at = expiry.get(ttlKey(args[1]));
				return at === undefined ? -1 : at - Date.now();
			}
			case "MEMORY":
				return get(args[2]) ? 72 : null;
			case "EXPIRE":
				if (!get(args[1])) return 0;
				expiry.set(ttlKey(args[1]), Date.now() + Number(args[2]) * 1000);
				return 1;
			case "PERSIST":
				return expiry.delete(ttlKey(args[1])) ? 1 : 0;
			case "GET": {
				const found = of(args[1], "string");
				return found instanceof Failure ? found : (found?.value ?? null);
			}
			case "STRLEN": {
				const found = of(args[1], "string");
				return found instanceof Failure ? found : (found?.value.length ?? 0);
			}
			case "EXISTS":
				return get(args[1]) ? 1 : 0;
			case "SET": {
				if (get(args[1]) && args.slice(3).some((arg) => arg.toUpperCase() === "NX")) return null;
				keys.set(args[1], { type: "string", value: args[2] });
				if (!args.slice(3).some((arg) => arg.toUpperCase() === "KEEPTTL")) expiry.delete(ttlKey(args[1]));
				return new Reply("OK");
			}
			case "INCR": {
				const found = of(args[1], "string", true);
				if (found instanceof Failure || found === null) return wrong;
				found.value = String(Number(found.value || 0) + 1);
				return Number(found.value);
			}
			case "HGETALL":
			case "HLEN":
			case "HSCAN":
			case "HSET":
			case "HDEL": {
				const found = of(args[1], "hash", name === "HSET");
				if (found instanceof Failure) return found;
				if (name === "HLEN") return found?.value.size ?? 0;
				if (name === "HGETALL") return [...(found?.value ?? new Map<string, string>())].flat();
				if (name === "HSCAN") return ["0", [...(found?.value ?? new Map<string, string>())].flat()];
				if (name === "HDEL") return args.slice(2).filter((field) => found?.value.delete(field)).length;
				let added = 0;
				for (let i = 2; i < args.length; i += 2) {
					if (!found?.value.has(args[i])) added++;
					found?.value.set(args[i], args[i + 1]);
				}
				return added;
			}
			case "LLEN":
			case "LRANGE":
			case "RPUSH":
			case "LSET":
			case "LREM": {
				const found = of(args[1], "list", name === "RPUSH");
				if (found instanceof Failure) return found;
				const list = found?.value ?? [];
				if (name === "LLEN") return list.length;
				if (name === "LRANGE") return list.slice(Number(args[2]), Number(args[3]) === -1 ? undefined : Number(args[3]) + 1);
				if (name === "RPUSH") return list.push(...args.slice(2));
				if (name === "LSET") {
					list[Number(args[2])] = args[3];
					return new Reply("OK");
				}
				const at = list.indexOf(args[3]);
				if (at === -1) return 0;
				list.splice(at, 1);
				return 1;
			}
			case "SCARD":
			case "SSCAN":
			case "SADD":
			case "SREM": {
				const found = of(args[1], "set", name === "SADD");
				if (found instanceof Failure) return found;
				const set = found?.value ?? new Set<string>();
				if (name === "SCARD") return set.size;
				if (name === "SSCAN") return ["0", [...set].sort()];
				if (name === "SADD") return args.slice(2).filter((member) => !set.has(member) && set.add(member)).length;
				return args.slice(2).filter((member) => set.delete(member)).length;
			}
			case "ZCARD":
			case "ZRANGE":
			case "ZADD":
			case "ZREM": {
				const found = of(args[1], "zset", name === "ZADD");
				if (found instanceof Failure) return found;
				const zset = found?.value ?? new Map<string, number>();
				if (name === "ZCARD") return zset.size;
				if (name === "ZADD") {
					const isNew = !zset.has(args[3]);
					zset.set(args[3], Number(args[2]));
					return isNew ? 1 : 0;
				}
				if (name === "ZREM") return zset.delete(args[2]) ? 1 : 0;
				return [...zset]
					.sort((a, b) => a[1] - b[1])
					.slice(Number(args[2]), Number(args[3]) === -1 ? undefined : Number(args[3]) + 1)
					.flatMap(([member, score]) => [member, String(score)]);
			}
			case "XLEN":
			case "XREVRANGE":
			case "XADD": {
				const found = of(args[1], "stream", name === "XADD");
				if (found instanceof Failure) return found;
				const stream = found?.value ?? [];
				if (name === "XLEN") return stream.length;
				if (name === "XADD") {
					const id = `${1700000000001 + streamSeq++}-0`;
					stream.push({ id, fields: args.slice(3) });
					return id;
				}
				return [...stream].reverse().map((entry) => [entry.id, entry.fields]);
			}
			case "RENAMENX": {
				const found = get(args[1]);
				if (!found) return new Failure("ERR no such key");
				if (get(args[2])) return 0;
				keys.set(args[2], found);
				keys.delete(args[1]);
				return 1;
			}
			case "DEL":
			case "UNLINK":
				return args.slice(1).filter((key) => keys.delete(key)).length;
			case "FLUSHALL":
				keys.clear();
				return new Reply("OK");
			default:
				return new Failure(`ERR unknown command '${args[0]}'`);
		}
	}

	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		const state = { db: 0, authed: false };
		let buffer = Buffer.alloc(0);
		// A client that leaves before its answer.
		socket.on("error", () => undefined);
		socket.on("data", (data) => {
			buffer = Buffer.concat([buffer, data]);
			for (;;) {
				const parsed = parse(buffer);
				if (parsed === null) break;
				buffer = buffer.subarray(parsed.used);
				commands.push(parsed.args);
				socket.write(encode(run(state, parsed.args)));
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		port: (server.address() as AddressInfo).port,
		commands,
		value: (key: string, index = 0) => db(index).get(key),
		close: () =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
			}),
	};
}

function parse(buffer: Buffer): { args: string[]; used: number } | null {
	if (buffer.length === 0 || buffer[0] !== 0x2a) return null;
	let at = buffer.indexOf("\r\n");
	if (at === -1) return null;
	const count = Number(buffer.subarray(1, at).toString());
	let offset = at + 2;
	const args: string[] = [];
	for (let i = 0; i < count; i++) {
		at = buffer.indexOf("\r\n", offset);
		if (at === -1) return null;
		const length = Number(buffer.subarray(offset + 1, at).toString());
		const start = at + 2;
		if (buffer.length < start + length + 2) return null;
		args.push(buffer.subarray(start, start + length).toString());
		offset = start + length + 2;
	}
	return { args, used: offset };
}
