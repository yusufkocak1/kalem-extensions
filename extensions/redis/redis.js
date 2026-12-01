/** Redis commands as redis-cli reads and shows them. */

/** `SET "a b" 'c'` → ["SET", "a b", "c"], with redis-cli's escapes in double quotes. */
export function splitCommand(line) {
	const args = [];
	const text = String(line ?? "");
	let i = 0;
	while (i < text.length) {
		while (i < text.length && /\s/.test(text[i])) i++;
		if (i >= text.length) break;
		let arg = "";
		let quoted = false;
		while (i < text.length && !/\s/.test(text[i])) {
			const c = text[i];
			if (c === '"') {
				quoted = true;
				i++;
				while (i < text.length && text[i] !== '"') {
					if (text[i] === "\\" && i + 1 < text.length) {
						const next = text[i + 1];
						if (next === "x" && /^[0-9a-fA-F]{2}$/.test(text.slice(i + 2, i + 4))) {
							arg += String.fromCharCode(Number.parseInt(text.slice(i + 2, i + 4), 16));
							i += 4;
							continue;
						}
						arg += { n: "\n", r: "\r", t: "\t", b: "\b", a: "\x07" }[next] ?? next;
						i += 2;
						continue;
					}
					arg += text[i++];
				}
				if (i >= text.length) throw new Error("Unbalanced quotes");
				i++;
			} else if (c === "'") {
				quoted = true;
				i++;
				while (i < text.length && text[i] !== "'") {
					if (text[i] === "\\" && text[i + 1] === "'") {
						arg += "'";
						i += 2;
						continue;
					}
					arg += text[i++];
				}
				if (i >= text.length) throw new Error("Unbalanced quotes");
				i++;
			} else {
				arg += c;
				i++;
			}
		}
		if (arg !== "" || quoted) args.push(arg);
	}
	return args;
}

const quote = (text) =>
	`"${String(text).replace(/[\\"]/g, (c) => `\\${c}`).replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t")}"`;

/** A reply as redis-cli prints it. */
export function formatReply(value, indent = "") {
	if (value === null || value === undefined) return "(nil)";
	if (typeof value === "number") return `(integer) ${value}`;
	if (typeof value === "string") return quote(value);
	if (Array.isArray(value)) {
		if (value.length === 0) return "(empty array)";
		const width = String(value.length).length;
		return value
			.map((item, index) => {
				const label = `${String(index + 1).padStart(width)}) `;
				const inner = formatReply(item, indent + " ".repeat(label.length));
				return `${index === 0 ? "" : indent}${label}${inner}`;
			})
			.join("\n");
	}
	if (typeof value === "object" && "error" in value) return `(error) ${value.error}`;
	if (typeof value === "object" && "text" in value) return `${value.binary ? `"${value.text}"` : quote(value.text)}${value.clipped ? ` … (${value.length} bytes)` : ""}`;
	return JSON.stringify(value);
}

/** Text of a value from the helper: a string, or a clipped or binary one. */
export const textOf = (value) => (value !== null && typeof value === "object" ? value.text : String(value ?? ""));

const WRITES = new Set(
	"append bitfield bitop blmove blmpop blpop brpop brpoplpush bzmpop bzpopmax bzpopmin copy decr decrby del eval evalsha expire expireat fcall flushall flushdb geoadd georadius georadiusbymember getdel getex getset hdel hexpire hincrby hincrbyfloat hmset hpersist hset hsetnx incr incrby incrbyfloat linsert lmove lmpop lpop lpush lpushx lrem lset ltrim migrate move mset msetnx persist pexpire pexpireat pfadd pfmerge psetex publish rename renamenx restore rpop rpoplpush rpush rpushx sadd sdiffstore set setbit setex setnx setrange sinterstore smove spop srem sunionstore swapdb unlink xack xadd xautoclaim xclaim xdel xgroup xsetid xtrim zadd zdiffstore zincrby zinterstore zmpop zpopmax zpopmin zrangestore zrem zremrangebylex zremrangebyrank zremrangebyscore zunionstore json.set json.del json.forget json.arrappend json.arrinsert json.arrpop json.arrtrim json.clear json.merge json.mset json.numincrby json.nummultby json.strappend json.toggle".split(
		" ",
	),
);

/** Administrative commands that change the server, refused on read-only connections too. */
const ADMIN = /^(?:shutdown|debug|replicaof|slaveof|failover|module|bgsave|bgrewriteaof|save|cluster)$/i;
const ADMIN_SUBCOMMANDS = {
	config: /^(?:set|rewrite|resetstat)$/i,
	script: /^(?:flush|load|kill)$/i,
	function: /^(?:delete|flush|load|restore|kill)$/i,
	client: /^(?:kill|pause|unpause|no-evict|no-touch)$/i,
	acl: /^(?:setuser|deluser|load|save|dryrun)$/i,
	memory: /^(?:purge)$/i,
	latency: /^(?:reset)$/i,
	slowlog: /^(?:reset)$/i,
};

/** Whether a command changes data; `flags` are the server's (COMMAND INFO), when it gives them. */
export function isWriteCommand(args, flags) {
	const name = String(args[0] ?? "").toLowerCase();
	const sub = String(args[1] ?? "");
	if (ADMIN.test(name)) return true;
	if (ADMIN_SUBCOMMANDS[name]?.test(sub)) return true;
	if (WRITES.has(name)) return true;
	if (name === "sort") return args.some((arg) => /^store$/i.test(String(arg)));
	return Array.isArray(flags) && flags.includes("write");
}

/** Commands that turn the connection into something else: a console of single replies cannot show them. */
export function isBlockedCommand(args) {
	const name = String(args[0] ?? "").toLowerCase();
	if (/^(?:subscribe|psubscribe|ssubscribe|monitor|sync|psync|reset|quit|hello)$/.test(name))
		return "This command is not supported in Kalem's console.";
	if (name === "client" && /^(?:reply|tracking)$/i.test(String(args[1] ?? ""))) return "This command is not supported in Kalem's console.";
	return null;
}
