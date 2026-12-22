import { javaBridge } from "./bridge.js";
import { connectionStore, newId } from "./connections.js";
import { translator } from "./i18n.js";
import { formatReply, isBlockedCommand, isWriteCommand, splitCommand } from "./redis.js";

const SCAN_TARGET = 300;
const PAGE = 200;
const TOOL_TEXT = 20_000;

function normalize(raw = {}) {
	const port = Number(raw.port);
	const db = Number(raw.db);
	return {
		id: typeof raw.id === "string" && raw.id !== "" ? raw.id : newId(),
		name: String(raw.name ?? "").trim() || `${String(raw.host ?? "localhost").trim() || "localhost"}:${Number.isInteger(port) && port > 0 ? port : 6379}`,
		host: String(raw.host ?? "localhost").trim() || "localhost",
		port: Number.isInteger(port) && port > 0 ? port : 6379,
		db: Number.isInteger(db) && db >= 0 ? db : 0,
		user: String(raw.user ?? "").trim(),
		savePassword: raw.savePassword === true,
		password: String(raw.password ?? ""),
		tls: raw.tls === true,
		trustAll: raw.trustAll === true,
		readOnly: raw.readOnly === true,
		separator: typeof raw.separator === "string" ? raw.separator.slice(0, 3) : ":",
	};
}

export async function activate(kalem) {
	const t = translator(kalem.language);
	const store = await connectionStore(kalem, t, { normalize, needsSecret: () => false });
	/** id → { info, db } */
	const sessions = new Map();
	/** id → Map(command name → flags) */
	const flags = new Map();

	const bridge = javaBridge(kalem, t, {
		file: "RedisBridge.java",
		folder: "redis",
		title: "Redis",
		onExit: () => {
			sessions.clear();
			void push();
		},
	});

	const snapshot = () => ({ type: "state", connections: store.view(), sessions: Object.fromEntries(sessions) });
	const push = () => kalem.ui.post(snapshot());

	async function open(connection, cid, given) {
		const used = store.resolved(connection, given);
		return bridge.command("connect", {
			cid,
			host: used.host,
			port: used.port,
			db: used.db,
			user: used.user,
			password: used.password,
			tls: used.tls,
			trustAll: used.trustAll,
		});
	}

	async function connect(id, password) {
		const connection = store.get(id);
		try {
			const info = await open(connection, connection.id, password ? { password } : undefined);
			sessions.set(connection.id, { info, db: connection.db });
			flags.delete(connection.id);
			return info;
		} finally {
			await push();
		}
	}

	async function ensureConnected(connection) {
		if (!sessions.has(connection.id)) await connect(connection.id);
	}

	/** Runs commands on a connection, in `db` or the one selected, reconnecting once when the connection was lost. */
	async function run(connection, commands, db) {
		await ensureConnected(connection);
		const target = db ?? sessions.get(connection.id).db;
		try {
			return await bridge.command("run", { cid: connection.id, db: target, commands });
		} catch (error) {
			if (!error.closed) throw error;
			const { db: selected } = sessions.get(connection.id) ?? { db: target };
			sessions.delete(connection.id);
			await connect(connection.id);
			sessions.get(connection.id).db = selected;
			await push();
			return bridge.command("run", { cid: connection.id, db: target, commands });
		}
	}

	async function one(connection, args, db) {
		const [reply] = await run(connection, [args], db);
		if (reply.error !== undefined) throw new Error(reply.error);
		return reply.value;
	}

	async function commandFlags(connection, name) {
		let known = flags.get(connection.id);
		if (known === undefined) flags.set(connection.id, (known = new Map()));
		const key = name.toLowerCase();
		if (!known.has(key)) {
			let found = null;
			try {
				const info = await one(connection, ["COMMAND", "INFO", key]);
				if (Array.isArray(info) && Array.isArray(info[0])) found = (info[0][2] ?? []).map(String);
			} catch {
				// Some services turn COMMAND off: the known list decides then.
			}
			known.set(key, found);
		}
		return known.get(key);
	}

	/** Refuses what the connection or the caller may not run. */
	async function check(connection, args, { allowWrite }) {
		const name = String(args[0] ?? "");
		const blocked = isBlockedCommand(args);
		if (blocked) throw new Error(t(blocked));
		const writes = isWriteCommand(args, await commandFlags(connection, name));
		if (writes && connection.readOnly) throw new Error(t("{0} is read-only: {1} changes data.", connection.name, name.toUpperCase()));
		if (writes && !allowWrite) throw new Error(t("{0} changes data.", name.toUpperCase()));
		return writes;
	}

	/** Runs a typed command; a SELECT that worked is remembered as the connection's database. */
	async function typed(connection, args) {
		if (/^select$/i.test(args[0]) && /^\d+$/.test(args[1] ?? "")) {
			await run(connection, [["PING"]], Number(args[1]));
			sessions.get(connection.id).db = Number(args[1]);
			await push();
			return { value: "OK" };
		}
		const [reply] = await run(connection, [args]);
		return reply;
	}

	const tell = (message) => void kalem.ui.post(message).catch(() => {});

	/** The keys a typed command changed, as they are now, for the pane's tree. */
	async function tellTouched(connection, args) {
		const name = args[0].toUpperCase();
		const db = sessions.get(connection.id)?.db;
		if (/^(FLUSHDB|FLUSHALL|SWAPDB|EVAL|EVALSHA|FCALL|RESTORE|EXEC)$/.test(name)) return tell({ type: "changed", id: connection.id });
		const keys = /^(DEL|UNLINK|RENAME|RENAMENX)$/.test(name) ? args.slice(1) : name === "MSET" || name === "MSETNX" ? args.slice(1).filter((_, index) => index % 2 === 0) : args.slice(1, 2);
		if (keys.length === 0) return;
		const found = await run(connection, keys.flatMap((key) => [["TYPE", key], ["PTTL", key]]), db).catch(() => null);
		if (found) tell({ type: "keys", id: connection.id, db, keys: keys.map((key, index) => ({ key, type: String(found[index * 2]?.value ?? "none"), ttl: Number(found[index * 2 + 1]?.value ?? -1) })) });
	}

	async function scan(connection, { pattern = "*", cursor = "0", type = "", target = SCAN_TARGET, db }) {
		const keys = [];
		let next = String(cursor);
		let rounds = 0;
		do {
			const args = ["SCAN", next, "MATCH", pattern || "*", "COUNT", "1000"];
			if (type) args.push("TYPE", type);
			const [found, rest] = await one(connection, args, db);
			next = String(found);
			keys.push(...rest.map(String));
			rounds++;
		} while (next !== "0" && keys.length < target && rounds < 50);
		const details = keys.length === 0 ? [] : await run(connection, keys.flatMap((key) => [["TYPE", key], ["PTTL", key]]), db);
		return {
			cursor: next,
			keys: keys.map((key, index) => ({
				key,
				type: details[index * 2]?.value ?? "?",
				ttl: Number(details[index * 2 + 1]?.value ?? -1),
			})),
		};
	}

	async function keyInfo(connection, key, page = {}, db) {
		const [type, ttl, memory] = await run(connection, [["TYPE", key], ["PTTL", key], ["MEMORY", "USAGE", key]], db);
		const kind = String(type.value ?? "none");
		const out = { key, type: kind, ttl: Number(ttl.value ?? -2), memory: memory.value ?? null };
		const offset = Number(page.offset) || 0;
		const cursor = String(page.cursor ?? "0");
		const end = offset + PAGE - 1;
		const read = async (commands) => (await run(connection, commands, db)).map((each) => {
			if (each.error !== undefined) throw new Error(each.error);
			return each.value;
		});
		if (kind === "string") {
			const [value, length] = await read([["GET", key], ["STRLEN", key]]);
			Object.assign(out, { value, length });
		} else if (kind === "hash") {
			const [length, [nextCursor, flat]] = await read([["HLEN", key], ["HSCAN", key, cursor, "COUNT", String(PAGE)]]);
			const items = [];
			for (let i = 0; i < flat.length; i += 2) items.push({ field: flat[i], value: flat[i + 1] });
			Object.assign(out, { length, items, cursor: String(nextCursor) });
		} else if (kind === "set") {
			const [length, [nextCursor, members]] = await read([["SCARD", key], ["SSCAN", key, cursor, "COUNT", String(PAGE)]]);
			Object.assign(out, { length, items: members.map((member) => ({ member })), cursor: String(nextCursor) });
		} else if (kind === "list") {
			const [length, values] = await read([["LLEN", key], ["LRANGE", key, String(offset), String(end)]]);
			Object.assign(out, { length, offset, items: values.map((value, index) => ({ index: offset + index, value })) });
		} else if (kind === "zset") {
			const [length, flat] = await read([["ZCARD", key], ["ZRANGE", key, String(offset), String(end), "WITHSCORES"]]);
			const items = [];
			for (let i = 0; i < flat.length; i += 2) items.push({ member: flat[i], score: flat[i + 1] });
			Object.assign(out, { length, offset, items });
		} else if (kind === "stream") {
			const from = page.before ? `(${page.before}` : "+";
			const [length, entries] = await read([["XLEN", key], ["XREVRANGE", key, from, "-", "COUNT", String(PAGE)]]);
			Object.assign(out, {
				length,
				items: entries.map(([id, fields]) => {
					const values = {};
					for (let i = 0; i < fields.length; i += 2) values[fields[i]] = fields[i + 1];
					return { id, fields: values };
				}),
			});
		} else if (kind === "ReJSON-RL") {
			const [value] = await read([["JSON.GET", key]]);
			out.value = value;
		}
		return out;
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
	ui("remove", async ({ id }) => {
		sessions.delete(id);
		await bridge.command("close", { cid: id }).catch(() => {});
		await store.remove(id);
		await push();
	});
	ui("test", async (input) => {
		const connection = normalize({ ...input, id: "test" });
		const cid = newId("test");
		const info = await bridge.command("connect", { cid, ...connection, password: String(input.password ?? "") });
		await bridge.command("close", { cid }).catch(() => {});
		return info;
	});
	ui("connect", async ({ id, password }) => connect(id, password));
	ui("disconnect", async ({ id }) => {
		sessions.delete(id);
		store.forget(id);
		await bridge.command("close", { cid: id }).catch(() => {});
		await push();
	});
	ui("databases", async ({ id }) => {
		const connection = store.get(id);
		try {
			const [, count] = await one(connection, ["CONFIG", "GET", "databases"]);
			const keyspace = String(await one(connection, ["INFO", "keyspace"]));
			const sizes = {};
			for (const match of keyspace.matchAll(/^db(\d+):keys=(\d+)/gm)) sizes[match[1]] = Number(match[2]);
			return { count: Number(count) || 16, sizes };
		} catch {
			return { count: 16, sizes: {} };
		}
	});
	ui("select", async ({ id, db }) => {
		const connection = store.get(id);
		await typed(connection, ["SELECT", String(db)]);
	});
	ui("scan", async ({ id, pattern, cursor, type, db }) => {
		const connection = store.get(id);
		const result = await scan(connection, { pattern, cursor, type, db });
		result.total = await one(connection, ["DBSIZE"], db).catch(() => null);
		return result;
	});
	ui("key", async ({ id, key, page, db }) => {
		const info = await keyInfo(store.get(id), key, page, db);
		tell({ type: "keys", id, db: db ?? sessions.get(id)?.db, keys: [{ key, type: info.type, ttl: info.ttl }] });
		return info;
	});
	ui("renamed", async ({ id, db, from, to }) => {
		await openKey(store.get(id), to, db);
		await kalem.ui.closeEditor(`${id}\n${db}\n${from}`);
	});
	ui("write", async ({ id, commands, db }) => {
		const connection = store.get(id);
		for (const args of commands) await check(connection, args, { allowWrite: true });
		const replies = await run(connection, commands, db);
		const failed = replies.find((each) => each.error !== undefined);
		if (failed) throw new Error(failed.error);
		return replies.map((each) => each.value);
	});
	ui("console", async ({ id, line }) => {
		const connection = store.get(id);
		const args = splitCommand(line);
		if (args.length === 0) return null;
		const writes = await check(connection, args, { allowWrite: true });
		const reply = await typed(connection, args);
		if (writes && reply.error === undefined) await tellTouched(connection, args);
		return reply;
	});
	ui("openKey", async ({ id, key, db }) => openKey(store.get(id), key, db));

	async function openKey(connection, key, db) {
		const at = db ?? sessions.get(connection.id)?.db ?? connection.db;
		await kalem.ui.openEditor("key", { key: `${connection.id}\n${at}\n${key}`, title: key, tooltip: `${connection.name} › db${at} › ${key}`, data: { id: connection.id, key, db: at } });
	}
	ui("openConsole", async ({ id }) => openConsole(id));

	async function openConsole(id) {
		const connection = store.get(id);
		await kalem.ui.openEditor("console", { key: `console:${id}`, title: `${connection.name} — Redis`, tooltip: `${connection.host}:${connection.port}`, data: { id } });
	}

	await kalem.commands.register("open", () => kalem.ui.showPane("keys"));
	await kalem.commands.register("console", async () => {
		const all = store.all();
		if (all.length === 0) {
			await kalem.ui.showPane("keys");
			return;
		}
		await openConsole(all[0].id);
	});

	const clip = (text) => (text.length > TOOL_TEXT ? `${text.slice(0, TOOL_TEXT)}\n… (${text.length - TOOL_TEXT} more characters)` : text);
	const connectionParam = { type: "string", description: "The connection's name (may be left out when there is only one)" };

	await kalem.assistant.registerTool(
		{
			name: "redis_connections",
			description: "The Redis connections set up in Kalem's Redis pane: address, database, whether they are read-only and connected.",
			parameters: { type: "object", properties: {}, required: [] },
		},
		async () => {
			const all = store.all();
			if (all.length === 0) return "No Redis connection is set up.";
			return all
				.map((each) => {
					const session = sessions.get(each.id);
					return `- ${each.name}: ${each.host}:${each.port} db ${session?.db ?? each.db}${each.tls ? ", TLS" : ""}${each.readOnly ? ", read-only" : ""}, ${session ? `connected (Redis ${session.info.redis_version ?? session.info.valkey_version ?? "?"})` : "not connected"}`;
				})
				.join("\n");
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "redis_keys",
			description: "Finds keys in Redis with SCAN (never KEYS): a glob pattern such as user:* and optionally a type (string, hash, list, set, zset, stream). Returns each key with its type and time to live.",
			parameters: {
				type: "object",
				properties: { connection: connectionParam, pattern: { type: "string" }, type: { type: "string" }, limit: { type: "number" } },
				required: [],
			},
		},
		async (input) => {
			const connection = store.find(input?.connection);
			const limit = Math.min(1000, Number(input?.limit) || 100);
			const result = await scan(connection, { pattern: input?.pattern || "*", type: input?.type ?? "", target: limit });
			if (result.keys.length === 0) return `No key matches ${input?.pattern || "*"}.`;
			const lines = result.keys.slice(0, limit).map((each) => `${each.key} (${each.type}${each.ttl >= 0 ? `, expires in ${Math.round(each.ttl / 1000)}s` : ""})`);
			return `${lines.join("\n")}${result.cursor !== "0" || result.keys.length > limit ? "\n… more keys match." : ""}`;
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "redis_get",
			description: "A Redis key's type, time to live and value (a string, a hash's fields, a list's or a sorted set's first items, a set's members, a stream's latest entries).",
			parameters: { type: "object", properties: { connection: connectionParam, key: { type: "string" } }, required: ["key"] },
		},
		async (input) => {
			const info = await keyInfo(store.find(input?.connection), String(input.key));
			if (info.type === "none") return `There is no key ${input.key}.`;
			const text = (value) => (value !== null && typeof value === "object" ? value.text : value);
			const items = info.items ?? [];
			const value = {
				hash: () => Object.fromEntries(items.map((item) => [text(item.field), text(item.value)])),
				list: () => items.map((item) => text(item.value)),
				set: () => items.map((item) => text(item.member)),
				zset: () => items.map((item) => ({ member: text(item.member), score: Number(item.score) })),
				stream: () => items.map((item) => ({ id: item.id, ...Object.fromEntries(Object.entries(item.fields).map(([name, each]) => [name, text(each)])) })),
			}[info.type]?.() ?? text(info.value);
			const head = [`${info.key}: ${info.type}`, info.length !== undefined ? `length ${info.length}${items.length < info.length && items.length > 0 ? ` (first ${items.length} shown)` : ""}` : "", info.ttl >= 0 ? `expires in ${Math.round(info.ttl / 1000)}s` : "no expiry"].filter(Boolean).join(", ");
			return clip(`${head}\n${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`);
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "redis_command",
			description: "Runs one Redis command that only reads (GET, HGETALL, LRANGE, ZRANGE, TTL, INFO, MEMORY USAGE, XRANGE…) and returns the reply as redis-cli shows it. Commands that change data are refused here: use redis_write.",
			parameters: { type: "object", properties: { connection: connectionParam, command: { type: "string", description: "The command as typed in redis-cli" } }, required: ["command"] },
		},
		async (input) => {
			const connection = store.find(input?.connection);
			const args = splitCommand(String(input.command ?? ""));
			if (args.length === 0) throw new Error("Give a command.");
			if (/^keys$/i.test(args[0])) throw new Error("KEYS blocks the server: use redis_keys, which scans.");
			await check(connection, args, { allowWrite: false }).catch((error) => {
				throw new Error(`${error.message} Use redis_write, which the user approves.`);
			});
			const reply = await typed(connection, args);
			return clip(reply.error !== undefined ? `(error) ${reply.error}` : formatReply(reply.value));
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "redis_write",
			description: "Runs one Redis command that changes data (SET, HSET, DEL, EXPIRE, LPUSH…). The user is asked first; read-only connections refuse it.",
			parameters: { type: "object", properties: { connection: connectionParam, command: { type: "string" } }, required: ["command"] },
			writes: true,
		},
		async (input) => {
			const connection = store.find(input?.connection);
			const args = splitCommand(String(input.command ?? ""));
			if (args.length === 0) throw new Error("Give a command.");
			await check(connection, args, { allowWrite: true });
			const reply = await typed(connection, args);
			if (reply.error === undefined) await tellTouched(connection, args);
			return reply.error !== undefined ? `(error) ${reply.error}` : formatReply(reply.value);
		},
	);
}
