import { createServer, type Socket } from "node:net";
import type { AddressInfo } from "node:net";

// A stand-in MongoDB server for the NoSQL extension's tests: the wire protocol (OP_MSG, and OP_QUERY
// for the handshake), BSON, and the commands the official driver sends for what the extension does.

export class ObjectId {
	constructor(readonly hex: string) {}
}
export class Long {
	constructor(readonly value: bigint) {}
}

type Value = null | boolean | number | string | Date | ObjectId | Long | Value[] | { [key: string]: Value };
type Doc = { [key: string]: Value };

// --- BSON ---------------------------------------------------------------------------------------

function decode(buffer: Buffer, start = 0): Doc {
	const size = buffer.readInt32LE(start);
	const end = start + size - 1;
	let at = start + 4;
	const out: Doc = {};
	while (at < end) {
		const type = buffer[at++];
		const nameEnd = buffer.indexOf(0, at);
		const name = buffer.toString("utf8", at, nameEnd);
		at = nameEnd + 1;
		let value: Value;
		switch (type) {
			case 0x01:
				value = buffer.readDoubleLE(at);
				at += 8;
				break;
			case 0x02: {
				const length = buffer.readInt32LE(at);
				value = buffer.toString("utf8", at + 4, at + 4 + length - 1);
				at += 4 + length;
				break;
			}
			case 0x03:
			case 0x04: {
				const length = buffer.readInt32LE(at);
				const inner = decode(buffer, at);
				value = type === 0x04 ? Object.values(inner) : inner;
				at += length;
				break;
			}
			case 0x05: {
				const length = buffer.readInt32LE(at);
				value = { $binary: buffer.toString("base64", at + 5, at + 5 + length) };
				at += 5 + length;
				break;
			}
			case 0x07:
				value = new ObjectId(buffer.toString("hex", at, at + 12));
				at += 12;
				break;
			case 0x08:
				value = buffer[at++] === 1;
				break;
			case 0x09:
				value = new Date(Number(buffer.readBigInt64LE(at)));
				at += 8;
				break;
			case 0x0a:
				value = null;
				break;
			case 0x10:
				value = buffer.readInt32LE(at);
				at += 4;
				break;
			case 0x11:
			case 0x12:
				value = new Long(buffer.readBigInt64LE(at));
				at += 8;
				break;
			default:
				throw new Error(`BSON type ${type} is not known to the stand-in`);
		}
		out[name] = value;
	}
	return out;
}

function encode(doc: Doc | Value[]): Buffer {
	const parts: Buffer[] = [];
	const entries = Array.isArray(doc) ? doc.map((value, index) => [String(index), value] as const) : Object.entries(doc);
	for (const [name, value] of entries) {
		if (value === undefined) continue;
		const key = Buffer.from(`${name}\0`);
		const field = (type: number, body: Buffer) => parts.push(Buffer.from([type]), key, body);
		if (value === null) field(0x0a, Buffer.alloc(0));
		else if (typeof value === "boolean") field(0x08, Buffer.from([value ? 1 : 0]));
		else if (typeof value === "number") {
			if (Number.isInteger(value) && Math.abs(value) < 2 ** 31) {
				const body = Buffer.alloc(4);
				body.writeInt32LE(value);
				field(0x10, body);
			} else {
				const body = Buffer.alloc(8);
				body.writeDoubleLE(value);
				field(0x01, body);
			}
		} else if (typeof value === "string") {
			const text = Buffer.from(value, "utf8");
			const body = Buffer.alloc(4);
			body.writeInt32LE(text.length + 1);
			field(0x02, Buffer.concat([body, text, Buffer.from([0])]));
		} else if (value instanceof Date) {
			const body = Buffer.alloc(8);
			body.writeBigInt64LE(BigInt(value.getTime()));
			field(0x09, body);
		} else if (value instanceof ObjectId) field(0x07, Buffer.from(value.hex, "hex"));
		else if (value instanceof Long) {
			const body = Buffer.alloc(8);
			body.writeBigInt64LE(value.value);
			field(0x12, body);
		} else if (Array.isArray(value)) field(0x04, encode(value));
		else field(0x03, encode(value as Doc));
	}
	const body = Buffer.concat(parts);
	const size = Buffer.alloc(4);
	size.writeInt32LE(body.length + 5);
	return Buffer.concat([size, body, Buffer.from([0])]);
}

// --- Queries ------------------------------------------------------------------------------------

const plain = (value: Value): unknown => (value instanceof ObjectId ? `oid:${value.hex}` : value instanceof Date ? value.getTime() : value instanceof Long ? Number(value.value) : value);
const same = (a: Value, b: Value) => JSON.stringify(plain(a), (_, inner) => (inner instanceof ObjectId || inner instanceof Long || inner instanceof Date ? plain(inner) : inner)) === JSON.stringify(plain(b), (_, inner) => (inner instanceof ObjectId || inner instanceof Long || inner instanceof Date ? plain(inner) : inner));
const compare = (a: Value, b: Value) => {
	const x = plain(a) as number | string;
	const y = plain(b) as number | string;
	if (x === y) return 0;
	if (x === undefined || x === null) return -1;
	if (y === undefined || y === null) return 1;
	return x < y ? -1 : 1;
};
const get = (doc: Doc, path: string): Value | undefined => path.split(".").reduce<Value | undefined>((value, key) => (value && typeof value === "object" && !(value instanceof Date) ? (value as Doc)[key] : undefined), doc);

function matches(doc: Doc, filter: Doc): boolean {
	return Object.entries(filter ?? {}).every(([key, condition]) => {
		if (key === "$and") return (condition as Doc[]).every((each) => matches(doc, each));
		if (key === "$or") return (condition as Doc[]).some((each) => matches(doc, each));
		const value = get(doc, key);
		const operators = condition && typeof condition === "object" && !(condition instanceof Date) && !(condition instanceof ObjectId) && !(condition instanceof Long) && !Array.isArray(condition) && Object.keys(condition).some((each) => each.startsWith("$")) ? (condition as Doc) : { $eq: condition };
		return Object.entries(operators).every(([operator, expected]) => {
			switch (operator) {
				case "$eq":
					return Array.isArray(value) ? value.some((each) => same(each, expected)) : same(value ?? null, expected);
				case "$ne":
					return !same(value ?? null, expected);
				case "$gt":
					return value !== undefined && compare(value, expected) > 0;
				case "$gte":
					return value !== undefined && compare(value, expected) >= 0;
				case "$lt":
					return value !== undefined && compare(value, expected) < 0;
				case "$lte":
					return value !== undefined && compare(value, expected) <= 0;
				case "$in":
					return (expected as Value[]).some((each) => same(value ?? null, each));
				case "$exists":
					return (value !== undefined) === Boolean(expected);
				case "$regex":
					return new RegExp(String(expected), String(operators.$options ?? "")).test(String(value ?? ""));
				case "$options":
					return true;
				default:
					throw new Error(`unknown operator: ${operator}`);
			}
		});
	});
}

function sortBy(docs: Doc[], sort: Doc) {
	const keys = Object.entries(sort ?? {});
	return keys.length === 0 ? docs : [...docs].sort((a, b) => {
		for (const [key, direction] of keys) {
			const order = compare(get(a, key) ?? null, get(b, key) ?? null) * Number(direction);
			if (order !== 0) return order;
		}
		return 0;
	});
}

function project(doc: Doc, projection: Doc) {
	const keys = Object.entries(projection ?? {}).filter(([key]) => key !== "_id");
	const keepId = projection?._id !== 0;
	if (keys.length === 0) return keepId ? doc : Object.fromEntries(Object.entries(doc).filter(([key]) => key !== "_id"));
	if (keys.every(([, value]) => !value)) return Object.fromEntries(Object.entries(doc).filter(([key]) => !keys.some(([name]) => name === key) && (keepId || key !== "_id")));
	return Object.fromEntries(Object.entries(doc).filter(([key]) => (key === "_id" && keepId) || keys.some(([name, value]) => name === key && value)));
}

function aggregate(docs: Doc[], pipeline: Doc[]) {
	let out = docs;
	for (const stage of pipeline) {
		const [name, spec] = Object.entries(stage)[0];
		if (name === "$match") out = out.filter((doc) => matches(doc, spec as Doc));
		else if (name === "$sort") out = sortBy(out, spec as Doc);
		else if (name === "$limit") out = out.slice(0, Number(plain(spec)));
		else if (name === "$skip") out = out.slice(Number(plain(spec)));
		else if (name === "$project") out = out.map((doc) => project(doc, spec as Doc));
		else if (name === "$count") out = [{ [spec as string]: out.length }];
		else if (name === "$group") {
			const groups = new Map<string, Doc>();
			const { _id: by, ...accumulators } = spec as Doc;
			for (const doc of out) {
				const id = typeof by === "string" && by.startsWith("$") ? (get(doc, by.slice(1)) ?? null) : by;
				const key = JSON.stringify(plain(id as Value));
				const group = groups.get(key) ?? { _id: id as Value };
				for (const [field, accumulator] of Object.entries(accumulators)) {
					const sum = (accumulator as Doc).$sum;
					const add = typeof sum === "string" ? Number(plain(get(doc, sum.slice(1)) ?? 0)) : Number(plain(sum));
					group[field] = Number(group[field] ?? 0) + add;
				}
				groups.set(key, group);
			}
			out = [...groups.values()];
		} else throw new Error(`stage ${name} is not known to the stand-in`);
	}
	return out;
}

// --- The server -----------------------------------------------------------------------------------

export function oid(n: number) {
	return new ObjectId(n.toString(16).padStart(24, "0"));
}

export async function fakeMongo(databases: Record<string, Record<string, Doc[]>>) {
	const indexes = new Map<string, Doc[]>();
	const seen: Doc[] = [];
	let connections = 0;
	const indexesOf = (ns: string) => {
		if (!indexes.has(ns)) indexes.set(ns, [{ v: 2, key: { _id: 1 }, name: "_id_" }]);
		return indexes.get(ns) as Doc[];
	};
	const collection = (db: string, name: string) => {
		databases[db] ??= {};
		databases[db][name] ??= [];
		return databases[db][name];
	};
	const cursor = (ns: string, docs: Doc[]) => ({ cursor: { id: new Long(0n), ns, firstBatch: docs }, ok: 1 });

	function run(command: Doc, connectionId: number): Doc {
		const [name] = Object.keys(command);
		const db = String(command.$db ?? "admin");
		seen.push(command);
		try {
			switch (name.toLowerCase()) {
				case "hello":
				case "ismaster":
					return { helloOk: true, ismaster: true, isWritablePrimary: true, maxBsonObjectSize: 16777216, maxMessageSizeBytes: 48000000, maxWriteBatchSize: 100000, localTime: new Date(), logicalSessionTimeoutMinutes: 30, connectionId, minWireVersion: 0, maxWireVersion: 21, readOnly: false, ok: 1 };
				case "buildinfo":
					return { version: "7.0.12", versionArray: [7, 0, 12, 0], ok: 1 };
				case "ping":
				case "endsessions":
				case "killcursors":
					return { ok: 1 };
				case "listdatabases":
					return { databases: Object.keys(databases).map((each) => ({ name: each, sizeOnDisk: 40960, empty: false })), totalSize: 40960, ok: 1 };
				case "listcollections":
					return cursor(`${db}.$cmd.listCollections`, Object.keys(databases[db] ?? {}).map((each) => ({ name: each, type: "collection", options: {}, info: { readOnly: false } })));
				case "find": {
					const docs = sortBy(collection(db, String(command.find)).filter((doc) => matches(doc, command.filter as Doc)), command.sort as Doc);
					const skip = Number(plain(command.skip ?? 0));
					const limit = command.limit === undefined ? docs.length : Number(plain(command.limit));
					return cursor(`${db}.${command.find}`, docs.slice(skip, skip + limit).map((doc) => project(doc, command.projection as Doc)));
				}
				case "count":
					return { n: collection(db, String(command.count)).filter((doc) => matches(doc, (command.query ?? {}) as Doc)).length, ok: 1 };
				case "aggregate":
					return cursor(`${db}.${command.aggregate}`, aggregate(collection(db, String(command.aggregate)), command.pipeline as Doc[]));
				case "insert": {
					const docs = command.documents as Doc[];
					collection(db, String(command.insert)).push(...docs);
					return { n: docs.length, ok: 1 };
				}
				case "update": {
					let n = 0;
					for (const update of command.updates as Doc[]) {
						const docs = collection(db, String(command.update));
						for (let index = 0; index < docs.length; index++) {
							if (!matches(docs[index], update.q as Doc)) continue;
							const change = update.u as Doc;
							if (Object.keys(change).some((key) => key.startsWith("$"))) Object.assign(docs[index], change.$set ?? {});
							else docs[index] = { _id: docs[index]._id, ...change };
							n++;
							if (!update.multi) break;
						}
					}
					return { n, nModified: n, ok: 1 };
				}
				case "delete": {
					let n = 0;
					for (const each of command.deletes as Doc[]) {
						const docs = collection(db, String(command.delete));
						for (let index = docs.length - 1; index >= 0; index--) {
							if (!matches(docs[index], each.q as Doc)) continue;
							docs.splice(index, 1);
							n++;
							if (Number(plain(each.limit)) === 1) break;
						}
					}
					return { n, ok: 1 };
				}
				case "listindexes":
					return cursor(`${db}.${command.listIndexes}`, indexesOf(`${db}.${command.listIndexes}`));
				case "createindexes": {
					const list = indexesOf(`${db}.${command.createIndexes}`);
					const before = list.length;
					for (const index of command.indexes as Doc[]) list.push({ v: 2, ...index });
					return { createdCollectionAutomatically: false, numIndexesBefore: before, numIndexesAfter: list.length, ok: 1 };
				}
				case "dropindexes": {
					const list = indexesOf(`${db}.${command.dropIndexes}`);
					list.splice(list.findIndex((each) => each.name === command.index), 1);
					return { nIndexesWas: list.length + 1, ok: 1 };
				}
				default:
					return { ok: 0, errmsg: `no such command: '${name}'`, code: 59, codeName: "CommandNotFound" };
			}
		} catch (error) {
			return { ok: 0, errmsg: (error as Error).message, code: 2, codeName: "BadValue" };
		}
	}

	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		const id = ++connections;
		let pending = Buffer.alloc(0);
		socket.on("data", (chunk) => {
			pending = Buffer.concat([pending, chunk]);
			while (pending.length >= 16 && pending.length >= pending.readInt32LE(0)) {
				const length = pending.readInt32LE(0);
				const message = pending.subarray(0, length);
				pending = pending.subarray(length);
				const requestId = message.readInt32LE(4);
				const opCode = message.readInt32LE(12);
				if (opCode === 2004) {
					let at = 20;
					at = message.indexOf(0, at) + 1 + 8;
					const reply = encode(run(decode(message, at), id));
					const head = Buffer.alloc(36);
					head.writeInt32LE(36 + reply.length, 0);
					head.writeInt32LE(id * 1000, 4);
					head.writeInt32LE(requestId, 8);
					head.writeInt32LE(1, 12);
					head.writeInt32LE(0, 16);
					head.writeBigInt64LE(0n, 20);
					head.writeInt32LE(0, 28);
					head.writeInt32LE(1, 32);
					socket.write(Buffer.concat([head, reply]));
				} else if (opCode === 2013) {
					const flags = message.readUInt32LE(16);
					const end = flags & 1 ? length - 4 : length;
					let at = 20;
					let body: Doc = {};
					const sequences: Record<string, Doc[]> = {};
					while (at < end) {
						const kind = message[at++];
						if (kind === 0) {
							body = decode(message, at);
							at += message.readInt32LE(at);
						} else {
							const size = message.readInt32LE(at);
							const stop = at + size;
							const nameEnd = message.indexOf(0, at + 4);
							const name = message.toString("utf8", at + 4, nameEnd);
							let docAt = nameEnd + 1;
							sequences[name] = [];
							while (docAt < stop) {
								sequences[name].push(decode(message, docAt));
								docAt += message.readInt32LE(docAt);
							}
							at = stop;
						}
					}
					const reply = encode(run({ ...body, ...sequences }, id));
					const head = Buffer.alloc(21);
					head.writeInt32LE(21 + reply.length, 0);
					head.writeInt32LE(id * 1000 + 1, 4);
					head.writeInt32LE(requestId, 8);
					head.writeInt32LE(2013, 12);
					head.writeUInt32LE(0, 16);
					head[20] = 0;
					socket.write(Buffer.concat([head, reply]));
				}
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		uri: `mongodb://127.0.0.1:${(server.address() as AddressInfo).port}`,
		databases,
		seen,
		close: () =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
			}),
	};
}
