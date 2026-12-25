/**
 * Schema Registry payloads (magic byte 0, a 4-byte schema id, then the data) read and written
 * without a library: Avro binary, Protobuf (by its .proto) and JSON Schema.
 */

import { exactJson } from "./layout-json.js";

export function fromBase64(text) {
	const binary = atob(text);
	const out = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) out[index] = binary.charCodeAt(index);
	return out;
}

export function toBase64(bytes) {
	let binary = "";
	for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
	return btoa(binary);
}

const utf8 = new TextDecoder("utf-8", { fatal: false });
const encoder = new TextEncoder();

/** A long as a number when it fits, else as its digits. */
const plain = (big) => (big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big.toString());

class Reader {
	constructor(bytes, at = 0, end = bytes.length) {
		this.bytes = bytes;
		this.at = at;
		this.end = end;
		this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	}

	done() {
		return this.at >= this.end;
	}

	byte() {
		if (this.at >= this.end) throw new Error("The data ends too soon.");
		return this.bytes[this.at++];
	}

	varint() {
		let result = 0n;
		let shift = 0n;
		for (;;) {
			const byte = this.byte();
			result |= BigInt(byte & 0x7f) << shift;
			if ((byte & 0x80) === 0) return result;
			shift += 7n;
			if (shift > 70n) throw new Error("A number in the data is too long.");
		}
	}

	zigzag() {
		const raw = this.varint();
		return (raw >> 1n) ^ -(raw & 1n);
	}

	take(length) {
		if (length < 0 || this.at + length > this.end) throw new Error("The data ends too soon.");
		const out = this.bytes.subarray(this.at, this.at + length);
		this.at += length;
		return out;
	}

	float() {
		const value = this.view.getFloat32(this.at, true);
		this.at += 4;
		return value;
	}

	double() {
		const value = this.view.getFloat64(this.at, true);
		this.at += 8;
		return value;
	}
}

class Writer {
	constructor() {
		this.parts = [];
	}

	bytes(data) {
		this.parts.push(data);
	}

	byte(value) {
		this.parts.push(Uint8Array.of(value));
	}

	varint(big) {
		const out = [];
		let value = BigInt.asUintN(64, BigInt(big));
		do {
			let byte = Number(value & 0x7fn);
			value >>= 7n;
			if (value !== 0n) byte |= 0x80;
			out.push(byte);
		} while (value !== 0n);
		this.parts.push(Uint8Array.from(out));
	}

	zigzag(value) {
		const big = BigInt(value);
		this.varint((big << 1n) ^ (big >> 63n));
	}

	float(value, wide) {
		const buffer = new DataView(new ArrayBuffer(wide ? 8 : 4));
		if (wide) buffer.setFloat64(0, value, true);
		else buffer.setFloat32(0, value, true);
		this.parts.push(new Uint8Array(buffer.buffer));
	}

	result() {
		const length = this.parts.reduce((sum, part) => sum + part.length, 0);
		const out = new Uint8Array(length);
		let at = 0;
		for (const part of this.parts) {
			out.set(part, at);
			at += part.length;
		}
		return out;
	}
}

// --- Avro ----------------------------------------------------------------------------------------

const PRIMITIVES = new Set(["null", "boolean", "int", "long", "float", "double", "bytes", "string"]);

/** Parses Avro schemas (the referenced ones first) into a resolved type tree. */
export function avroSchema(text, references = []) {
	const named = new Map();
	const resolve = (schema, namespace) => {
		if (typeof schema === "string") {
			if (PRIMITIVES.has(schema)) return { type: schema };
			const full = schema.includes(".") || !namespace ? schema : `${namespace}.${schema}`;
			const found = named.get(full) ?? named.get(schema);
			if (!found) throw new Error(`Unknown Avro type ${schema}.`);
			return found;
		}
		if (Array.isArray(schema)) return { type: "union", branches: schema.map((each) => resolve(each, namespace)) };
		const type = schema.type;
		if (typeof type === "object") return { ...resolve(type, namespace), logicalType: schema.logicalType ?? resolve(type, namespace).logicalType };
		if (PRIMITIVES.has(type)) return { type, logicalType: schema.logicalType, scale: schema.scale };
		if (type === "array") return { type, items: resolve(schema.items, namespace) };
		if (type === "map") return { type, values: resolve(schema.values, namespace) };
		if (type === "record" || type === "error" || type === "enum" || type === "fixed") {
			const space = schema.name.includes(".") ? schema.name.slice(0, schema.name.lastIndexOf(".")) : (schema.namespace ?? namespace);
			const full = schema.name.includes(".") || !space ? schema.name : `${space}.${schema.name}`;
			const node = { type: type === "error" ? "record" : type, name: full, short: full.slice(full.lastIndexOf(".") + 1), logicalType: schema.logicalType, scale: schema.scale };
			named.set(full, node);
			if (type === "enum") node.symbols = schema.symbols;
			else if (type === "fixed") node.size = schema.size;
			else node.fields = schema.fields.map((field) => ({ name: field.name, type: resolve(field.type, space), default: field.default }));
			return node;
		}
		throw new Error(`Unknown Avro type ${JSON.stringify(type)}.`);
	};
	for (const each of references) resolve(JSON.parse(each), undefined);
	return resolve(JSON.parse(text), undefined);
}

function decimal(bytes, scale = 0) {
	if (bytes.length === 0) return "0";
	let big = 0n;
	for (const byte of bytes) big = (big << 8n) | BigInt(byte);
	if (bytes[0] & 0x80) big -= 1n << BigInt(bytes.length * 8);
	const negative = big < 0n;
	let digits = (negative ? -big : big).toString();
	if (scale > 0) {
		digits = digits.padStart(scale + 1, "0");
		digits = `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
	}
	return negative ? `-${digits}` : digits;
}

function readAvro(node, reader) {
	switch (node.type) {
		case "null":
			return null;
		case "boolean":
			return reader.byte() !== 0;
		case "int":
			return Number(reader.zigzag());
		case "long":
			return plain(reader.zigzag());
		case "float":
			return reader.float();
		case "double":
			return reader.double();
		case "bytes": {
			const data = reader.take(Number(reader.zigzag()));
			return node.logicalType === "decimal" ? decimal(data, node.scale) : toBase64(data);
		}
		case "string":
			return utf8.decode(reader.take(Number(reader.zigzag())));
		case "fixed": {
			const data = reader.take(node.size);
			return node.logicalType === "decimal" ? decimal(data, node.scale) : toBase64(data);
		}
		case "enum":
			return node.symbols[Number(reader.zigzag())] ?? null;
		case "union": {
			const branch = node.branches[Number(reader.zigzag())];
			if (!branch) throw new Error("A union's branch is not in the schema.");
			return readAvro(branch, reader);
		}
		case "array":
		case "map": {
			const out = node.type === "array" ? [] : {};
			for (;;) {
				let count = Number(reader.zigzag());
				if (count === 0) return out;
				if (count < 0) {
					count = -count;
					reader.zigzag();
				}
				for (let index = 0; index < count; index++) {
					if (node.type === "array") out.push(readAvro(node.items, reader));
					else {
						const key = utf8.decode(reader.take(Number(reader.zigzag())));
						out[key] = readAvro(node.values, reader);
					}
				}
			}
		}
		case "record": {
			const out = {};
			for (const field of node.fields) out[field.name] = readAvro(field.type, reader);
			return out;
		}
		default:
			throw new Error(`Cannot read Avro ${node.type}.`);
	}
}

const isInt = (value) => typeof value === "bigint" || Number.isInteger(value);

function fits(node, value) {
	switch (node.type) {
		case "null":
			return value === null;
		case "boolean":
			return typeof value === "boolean";
		case "int":
		case "long":
			return isInt(value) || (typeof value === "string" && /^-?\d+$/.test(value));
		case "float":
		case "double":
			return typeof value === "number" || typeof value === "bigint";
		case "bytes":
		case "fixed":
		case "string":
			return typeof value === "string";
		case "enum":
			return node.symbols.includes(value);
		case "array":
			return Array.isArray(value);
		case "map":
			return value !== null && typeof value === "object" && !Array.isArray(value);
		case "record":
			return value !== null && typeof value === "object" && !Array.isArray(value) && node.fields.every((field) => field.name in value || field.default !== undefined || fits(field.type, null));
		default:
			return false;
	}
}

const branchName = (node) => node.name ?? node.type;

function writeAvro(node, value, writer, path) {
	const fail = (what) => {
		throw new Error(`${path || "The value"}: ${what}`);
	};
	switch (node.type) {
		case "null":
			if (value !== null) fail("should be null");
			return;
		case "boolean":
			if (typeof value !== "boolean") fail("should be true or false");
			writer.byte(value ? 1 : 0);
			return;
		case "int":
		case "long":
			if (!fits(node, value)) fail(`should be a whole number (${node.type})`);
			writer.zigzag(value);
			return;
		case "float":
		case "double":
			if (!fits(node, value)) fail("should be a number");
			writer.float(Number(value), node.type === "double");
			return;
		case "string": {
			if (typeof value !== "string") fail("should be a text");
			const data = encoder.encode(value);
			writer.zigzag(data.length);
			writer.bytes(data);
			return;
		}
		case "bytes":
		case "fixed": {
			if (typeof value !== "string") fail("should be base64 text");
			const data = fromBase64(value);
			if (node.type === "fixed" && data.length !== node.size) fail(`should be ${node.size} bytes`);
			if (node.type === "bytes") writer.zigzag(data.length);
			writer.bytes(data);
			return;
		}
		case "enum": {
			const at = node.symbols.indexOf(value);
			if (at === -1) fail(`should be one of ${node.symbols.join(", ")}`);
			writer.zigzag(at);
			return;
		}
		case "union": {
			let at = -1;
			let inner = value;
			if (value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 1) {
				const [key] = Object.keys(value);
				const named = node.branches.findIndex((branch) => branchName(branch) === key || branch.short === key);
				if (named !== -1) {
					at = named;
					inner = value[key];
				}
			}
			if (at === -1) at = node.branches.findIndex((branch) => fits(branch, value));
			if (at === -1) fail(`fits none of ${node.branches.map(branchName).join(", ")}`);
			writer.zigzag(at);
			writeAvro(node.branches[at], inner, writer, path);
			return;
		}
		case "array":
			if (!Array.isArray(value)) fail("should be a list");
			if (value.length > 0) {
				writer.zigzag(value.length);
				value.forEach((each, index) => writeAvro(node.items, each, writer, `${path}[${index}]`));
			}
			writer.zigzag(0);
			return;
		case "map": {
			if (value === null || typeof value !== "object") fail("should be an object");
			const entries = Object.entries(value);
			if (entries.length > 0) {
				writer.zigzag(entries.length);
				for (const [key, each] of entries) {
					const data = encoder.encode(key);
					writer.zigzag(data.length);
					writer.bytes(data);
					writeAvro(node.values, each, writer, `${path}.${key}`);
				}
			}
			writer.zigzag(0);
			return;
		}
		case "record":
			if (value === null || typeof value !== "object" || Array.isArray(value)) fail(`should be an object (${node.short})`);
			for (const field of node.fields) {
				const given = field.name in value ? value[field.name] : field.default !== undefined ? field.default : fits(field.type, null) ? null : fail(`${field.name} is missing`);
				writeAvro(field.type, given, writer, path ? `${path}.${field.name}` : field.name);
			}
			return;
		default:
			fail(`cannot write Avro ${node.type}`);
	}
}

// --- Protobuf ------------------------------------------------------------------------------------

const SCALARS = new Set(["double", "float", "int32", "int64", "uint32", "uint64", "sint32", "sint64", "fixed32", "fixed64", "sfixed32", "sfixed64", "bool", "string", "bytes"]);

/** The messages and enums of a .proto file: just what reading and writing needs. */
export function protoSchema(text, references = []) {
	const messages = new Map();
	const enums = new Map();
	const order = [];
	const parse = (source) => {
		const tokens = source
			.replace(/\/\/.*$/gm, "")
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.match(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z_][\w.]*|-?\d[\w.]*|[{}=;<>,[\]()]/g) ?? [];
		let at = 0;
		let pkg = "";
		const skipStatement = () => {
			let depth = 0;
			while (at < tokens.length) {
				const token = tokens[at++];
				if (token === "{") depth++;
				else if (token === "}") {
					depth--;
					if (depth <= 0) return;
				} else if (token === ";" && depth === 0) return;
			}
		};
		const block = (scope, into) => {
			while (at < tokens.length && tokens[at] !== "}") {
				const token = tokens[at];
				if (token === "message") {
					const name = tokens[at + 1];
					at += 3;
					const full = scope ? `${scope}.${name}` : name;
					const message = { name: full, fields: [], scope: full };
					messages.set(full, message);
					if (!scope || scope === pkg) order.push(full);
					block(full, message);
					at++;
				} else if (token === "enum") {
					const name = tokens[at + 1];
					at += 3;
					const values = new Map();
					while (tokens[at] !== "}") {
						if (tokens[at] === "option" || tokens[at] === "reserved") {
							skipStatement();
							continue;
						}
						const symbol = tokens[at];
						const number = Number(tokens[at + 2]);
						values.set(number, symbol);
						while (tokens[at] !== ";") at++;
						at++;
					}
					at++;
					enums.set(scope ? `${scope}.${name}` : name, values);
				} else if (token === "oneof") {
					at += 3;
					block(scope, into);
					at++;
				} else if (into && (token === "repeated" || token === "optional" || token === "required" || token === "map" || SCALARS.has(token) || /^[A-Za-z_.]/.test(token)) && !["option", "reserved", "extensions", "extend", "service", "syntax", "package", "import"].includes(token)) {
					let repeated = false;
					if (token === "repeated" || token === "optional" || token === "required") {
						repeated = token === "repeated";
						at++;
					}
					let type = tokens[at];
					let key = null;
					if (type === "map") {
						key = tokens[at + 2];
						type = tokens[at + 4];
						at += 6;
						repeated = true;
					} else at++;
					const name = tokens[at];
					const number = Number(tokens[at + 2]);
					while (tokens[at] !== ";") at++;
					at++;
					into.fields.push({ name, number, type, repeated, key, scope });
				} else if (token === "package") {
					pkg = tokens[at + 1];
					at += 3;
					if (!scope) {
						scope = pkg;
					}
				} else skipStatement();
			}
		};
		block("", null);
		return pkg;
	};
	for (const each of references) parse(each);
	const pkg = parse(text);
	const own = order.filter((name) => !pkg || name.startsWith(`${pkg}.`) || !name.includes("."));
	const lookup = (map, type, scope) => {
		if (type.startsWith(".")) return map.get(type.slice(1));
		let current = scope;
		for (;;) {
			const found = map.get(current ? `${current}.${type}` : type);
			if (found !== undefined) return found;
			if (!current) return map.get(type);
			current = current.includes(".") ? current.slice(0, current.lastIndexOf(".")) : "";
		}
	};
	return { messages, enums, top: own.length > 0 ? own : order, lookup };
}

const PROTO_VARINT = new Set(["int32", "int64", "uint32", "uint64", "sint32", "sint64", "bool"]);

function readProtoScalar(type, wire, reader, schema, field) {
	if (wire === 0) {
		const raw = reader.varint();
		if (type === "bool") return raw !== 0n;
		if (type === "sint32" || type === "sint64") return plain((raw >> 1n) ^ -(raw & 1n));
		if (type === "int32" || type === "int64") return plain(BigInt.asIntN(64, raw));
		const values = type && schema.lookup(schema.enums, type, field.scope);
		if (values) return values.get(Number(BigInt.asIntN(32, raw))) ?? Number(raw);
		return plain(raw);
	}
	if (wire === 1) {
		const data = reader.take(8);
		const view = new DataView(data.buffer, data.byteOffset, 8);
		if (type === "double") return view.getFloat64(0, true);
		if (type === "sfixed64") return plain(view.getBigInt64(0, true));
		return plain(view.getBigUint64(0, true));
	}
	if (wire === 5) {
		const data = reader.take(4);
		const view = new DataView(data.buffer, data.byteOffset, 4);
		if (type === "float") return view.getFloat32(0, true);
		if (type === "sfixed32") return view.getInt32(0, true);
		return view.getUint32(0, true);
	}
	throw new Error(`Unknown wire type ${wire}.`);
}

function looksText(bytes) {
	const text = utf8.decode(bytes);
	return !text.includes("�") && !/[\u0000-\u0008\u000E-\u001F]/.test(text) ? text : null;
}

function readProto(message, reader, schema) {
	const out = {};
	while (!reader.done()) {
		const tag = Number(reader.varint());
		const number = tag >>> 3;
		const wire = tag & 7;
		const field = message?.fields.find((each) => each.number === number);
		const name = field?.name ?? String(number);
		let value;
		if (wire === 2) {
			const length = Number(reader.varint());
			const inner = new Reader(reader.bytes, reader.at, reader.at + length);
			reader.at += length;
			const type = field?.type;
			if (field?.key) {
				const entry = readProto({ fields: [{ name: "key", number: 1, type: field.key, scope: field.scope }, { name: "value", number: 2, type, scope: field.scope }] }, inner, schema);
				out[name] = { ...(out[name] ?? {}), [String(entry.key)]: entry.value };
				continue;
			}
			if (type === "string") value = utf8.decode(inner.bytes.subarray(inner.at, inner.end));
			else if (type === "bytes") value = toBase64(inner.bytes.subarray(inner.at, inner.end));
			else if (type && SCALARS.has(type)) {
				value = [];
				const wireOf = PROTO_VARINT.has(type) ? 0 : ["double", "fixed64", "sfixed64"].includes(type) ? 1 : 5;
				while (!inner.done()) value.push(readProtoScalar(type, wireOf, inner, schema, field));
				out[name] = [...(out[name] ?? []), ...value];
				continue;
			} else {
				const nested = type ? schema.lookup(schema.messages, type, field.scope) : undefined;
				if (nested) value = readProto(nested, inner, schema);
				else {
					const bytes = inner.bytes.subarray(inner.at, inner.end);
					try {
						value = type ? readProto(null, inner, schema) : (looksText(bytes) ?? readProto(null, inner, schema));
					} catch {
						value = looksText(bytes) ?? toBase64(bytes);
					}
				}
			}
		} else value = readProtoScalar(field?.type, wire, reader, schema, field ?? {});
		if (field?.repeated) out[name] = [...(out[name] ?? []), value];
		else if (!field && name in out) out[name] = [...[out[name]].flat(), value];
		else out[name] = value;
	}
	return out;
}

/** The message indexes after the schema id: which message of the .proto this is. */
function protoMessage(reader, schema) {
	const count = Number(reader.zigzag());
	const path = count === 0 ? [0] : Array.from({ length: count }, () => Number(reader.zigzag()));
	let message = schema.messages.get(schema.top[path[0]]);
	for (const index of path.slice(1)) {
		const nested = [...schema.messages.values()].filter((each) => each.name.startsWith(`${message.name}.`) && !each.name.slice(message.name.length + 1).includes("."));
		message = nested[index];
	}
	return message;
}

function writeProto(message, value, writer, schema, path) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path || "The value"}: should be an object (${message.name})`);
	for (const [name, given] of Object.entries(value)) {
		const field = message.fields.find((each) => each.name === name);
		if (!field) throw new Error(`${path ? `${path}.` : ""}${name} is not a field of ${message.name}.`);
		const where = path ? `${path}.${name}` : name;
		if (field.key) {
			for (const [key, each] of Object.entries(given ?? {})) {
				const entry = new Writer();
				writeProtoField({ number: 1, type: field.key, scope: field.scope }, field.key === "string" ? key : /^(?:true|false)$/.test(key) ? key === "true" : Number(key), entry, schema, where);
				writeProtoField({ number: 2, type: field.type, scope: field.scope }, each, entry, schema, where);
				const bytes = entry.result();
				writer.varint((field.number << 3) | 2);
				writer.varint(bytes.length);
				writer.bytes(bytes);
			}
			continue;
		}
		for (const each of field.repeated ? (Array.isArray(given) ? given : [given]) : [given]) {
			if (each === null || each === undefined) continue;
			writeProtoField(field, each, writer, schema, where);
		}
	}
}

function writeProtoField(field, value, writer, schema, path) {
	const type = field.type;
	const tag = (wire) => writer.varint((field.number << 3) | wire);
	if (type === "string" || type === "bytes") {
		const data = type === "string" ? encoder.encode(String(value)) : fromBase64(String(value));
		tag(2);
		writer.varint(data.length);
		writer.bytes(data);
	} else if (type === "bool") {
		tag(0);
		writer.varint(value ? 1 : 0);
	} else if (type === "sint32" || type === "sint64") {
		tag(0);
		writer.zigzag(value);
	} else if (PROTO_VARINT.has(type)) {
		tag(0);
		writer.varint(BigInt(value));
	} else if (type === "double" || type === "float") {
		tag(type === "double" ? 1 : 5);
		writer.float(Number(value), type === "double");
	} else if (["fixed64", "sfixed64", "fixed32", "sfixed32"].includes(type)) {
		const wide = type.endsWith("64");
		const view = new DataView(new ArrayBuffer(wide ? 8 : 4));
		if (wide) view.setBigUint64(0, BigInt.asUintN(64, BigInt(value)), true);
		else view.setUint32(0, Number(value) >>> 0, true);
		tag(wide ? 1 : 5);
		writer.bytes(new Uint8Array(view.buffer));
	} else {
		const values = schema.lookup(schema.enums, type, field.scope);
		if (values) {
			const number = typeof value === "number" ? value : [...values].find(([, symbol]) => symbol === value)?.[0];
			if (number === undefined) throw new Error(`${path}: should be one of ${[...values.values()].join(", ")}`);
			tag(0);
			writer.varint(BigInt(number));
			return;
		}
		const nested = schema.lookup(schema.messages, type, field.scope);
		if (!nested) throw new Error(`${path}: the type ${type} is not in the schema.`);
		const inner = new Writer();
		writeProto(nested, value, inner, schema, path);
		const bytes = inner.result();
		tag(2);
		writer.varint(bytes.length);
		writer.bytes(bytes);
	}
}

// --- Both ways -----------------------------------------------------------------------------------

/** `{ schemaId, data }` of a Schema Registry payload, or null when it is not one. */
export function framed(bytes) {
	if (bytes.length < 5 || bytes[0] !== 0) return null;
	return { schemaId: new DataView(bytes.buffer, bytes.byteOffset).getInt32(1), data: bytes.subarray(5) };
}

/** Reads the data after the header with its schema (`{ schemaType, schema, references }` as the registry gives it). */
export function decodeWith(schema, data) {
	const type = schema.schemaType ?? "AVRO";
	if (type === "JSON") return exactJson(utf8.decode(data));
	if (type === "PROTOBUF") {
		const parsed = (schema.parsed ??= protoSchema(schema.schema, schema.referenced ?? []));
		const reader = new Reader(data);
		const message = protoMessage(reader, parsed);
		return readProto(message, reader, parsed);
	}
	const parsed = (schema.parsed ??= avroSchema(schema.schema, schema.referenced ?? []));
	const reader = new Reader(data);
	const value = readAvro(parsed, reader);
	if (!reader.done()) throw new Error("Bytes are left after the Avro value: it was not written with this schema.");
	return value;
}

/** The JSON typed for a value, as `encodeWith` takes it: no digit of a large number is lost. */
export function parseFor(schema, text) {
	if (schema.schemaType === "JSON") return exactJson(text);
	return JSON.parse(text, (_key, value, context) => (typeof value === "number" && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source) ? BigInt(context.source) : value));
}

/** The payload for a value written with a schema of the registry: the header and the data. */
export function encodeWith(schema, id, value) {
	const type = schema.schemaType ?? "AVRO";
	const writer = new Writer();
	writer.byte(0);
	const header = new DataView(new ArrayBuffer(4));
	header.setInt32(0, id);
	writer.bytes(new Uint8Array(header.buffer));
	if (type === "JSON") writer.bytes(encoder.encode(JSON.stringify(value)));
	else if (type === "PROTOBUF") {
		const parsed = (schema.parsed ??= protoSchema(schema.schema, schema.referenced ?? []));
		writer.byte(0);
		writeProto(parsed.messages.get(parsed.top[0]), value, writer, parsed, "");
	} else writeAvro((schema.parsed ??= avroSchema(schema.schema, schema.referenced ?? [])), value, writer, "");
	return writer.result();
}
