/** The methods and classes Groovy scripts can use. What is not here, a script cannot reach. */

import { DATE_CLASSES } from "./groovy-dates.js";
import { ScriptError } from "./groovy-parser.js";
import {
	Bytes, Class, Closure, Decimal, Obj, Range, Thrown, arithmetic, cast, compare, compareNumbers, decimalOf, entry,
	equals, isNumber, items, toDouble, toIndex, toInteger, toText, truth,
} from "./groovy-values.js";

const MAX_ITEMS = 1_000_000;
const MAX_TEXT = 50_000_000;
const tooBig = () => {
	throw new ScriptError("The script makes something too big");
};

const encoder = new TextEncoder();
const toBytes = (value) => (value instanceof Bytes ? value.data : encoder.encode(toText(value)));
const toBase64 = (data) => {
	let out = "";
	for (let at = 0; at < data.length; at += 8192) out += String.fromCharCode(...data.subarray(at, at + 8192));
	return btoa(out);
};
const fromBase64 = (value) => {
	const text = value instanceof Bytes ? new TextDecoder().decode(value.data) : toText(value);
	try {
		return new Bytes(Uint8Array.from(atob(text.replace(/\s/g, "").replaceAll("-", "+").replaceAll("_", "/")), (each) => each.charCodeAt(0)));
	} catch {
		throw new Thrown("IllegalArgumentException", "Not base64");
	}
};
const toHex = (data) => [...data].map((each) => each.toString(16).padStart(2, "0")).join("");
const decode = (bytes, charset) => {
	try {
		return new TextDecoder(charset === undefined ? "utf-8" : toText(charset)).decode(bytes.data);
	} catch {
		throw new Thrown("UnsupportedEncodingException", toText(charset));
	}
};

// --- Regular expressions ----------------------------------------------------------------------

export function pattern(source) {
	if (source instanceof Obj && source.type === "Pattern") return source;
	const text = toText(source);
	return compiled(text, "");
}
function compiled(source, given) {
	let flags = given;
	const body = source
		.replace(/^\(\?([imsx]+)\)/, (_, found) => {
			flags += found.replace("x", "");
			return "";
		})
		.replaceAll("\\p{Alpha}", "[A-Za-z]")
		.replaceAll("\\p{Digit}", "\\d")
		.replaceAll("\\p{Alnum}", "[A-Za-z0-9]")
		.replaceAll("\\p{Upper}", "[A-Z]")
		.replaceAll("\\p{Lower}", "[a-z]")
		.replaceAll("\\p{Punct}", "[!-\\/:-@\\[-`{-~]")
		.replaceAll("\\Z", "$")
		.replaceAll("\\z", "$")
		.replaceAll("\\A", "^")
		.replace(/\\Q([\s\S]*?)(?:\\E|$)/g, (_, literal) => literal.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&"));
	const unique = [...new Set(flags)].join("");
	let regex;
	try {
		regex = new RegExp(body, `g${unique}${/\\p\{/.test(body) ? "u" : ""}`);
	} catch (error) {
		throw new Thrown("PatternSyntaxException", error.message);
	}
	const self = new Obj(
		"Pattern",
		{
			matcher: (text) => matcher(self, toText(text)),
			pattern: () => source,
			split: (text) => split(toText(text), self),
		},
		{ text: () => source, data: { regex, whole: new RegExp(`^(?:${body})$`, regex.flags.replace("g", "")) } },
	);
	return self;
}

export const matchesWhole = (text, source) => pattern(source).data.whole.test(text);

export function matcher(source, text) {
	const all = [...text.matchAll(source.data.regex)];
	let current = null;
	let at = -1;
	const groups = (match) => (match.length === 1 ? match[0] : [...match].map((each) => each ?? null));
	const now = () => {
		if (current === null) throw new Thrown("IllegalStateException", "No match found");
		return current;
	};
	return new Obj(
		"Matcher",
		{
			find: () => {
				at += 1;
				current = all[at] ?? null;
				return current !== null;
			},
			matches: () => {
				current = source.data.whole.exec(text);
				return current !== null;
			},
			group: (key = 0n) =>
				(typeof key === "bigint" ? now()[Number(key)] : now().groups?.[toText(key)]) ?? null,
			groupCount: () => BigInt(new RegExp(`${source.data.regex.source}|`, source.data.regex.flags).exec("").length - 1),
			start: () => BigInt(now().index),
			end: () => BigInt(now().index + now()[0].length),
			getAt: (index) => {
				const n = toIndex(index);
				const found = all.at(n);
				if (!found) throw new Thrown("IndexOutOfBoundsException", `index is out of range ${n} (index = ${n})`);
				return groups(found);
			},
			getCount: () => BigInt(all.length),
			size: () => BigInt(all.length),
			hasGroup: () => all.some((each) => each.length > 1),
			replaceAll: (to) => text.replace(source.data.regex, replacement(to)),
			replaceFirst: (to) => text.replace(new RegExp(source.data.regex.source, source.data.regex.flags.replace("g", "")), replacement(to)),
			reset: () => {
				at = -1;
				current = null;
				return null;
			},
		},
		{ text: () => `java.util.regex.Matcher[pattern=${source.text()}]`, iterate: () => all.map(groups), truth: () => all.length > 0 },
	);
}

/** Java's `$1` and `\$` in a replacement. */
const replacement =
	(to) =>
	(...found) => {
		const groups = found.slice(0, found.findIndex((each) => typeof each === "number"));
		return toText(to).replace(/\\(.)|\$(\d)/gs, (_, escaped, group) => escaped ?? groups[Number(group)] ?? "");
	};

function split(text, by) {
	if (text === "") return [""];
	const parts = text.split(new RegExp(by.data.regex.source.replace(/\((?!\?)/g, "(?:"), by.data.regex.flags));
	while (parts.length > 1 && parts.at(-1) === "") parts.pop();
	return parts;
}

// --- XML, as XmlSlurper reads it ------------------------------------------------------------------

const localName = (name) => name.split(":").at(-1);

export function gpath(nodes, name = "") {
	const elements = nodes.filter((each) => typeof each !== "string");
	const text = () => nodes.map((each) => (typeof each === "string" ? each : each.textContent)).join("");
	const child = (key) => {
		if (key === "**") return depthFirst();
		if (key === "*") return gpath(elements.flatMap((each) => [...each.children]), "*");
		if (key === "..") return gpath(elements.map((each) => each.parentElement).filter(Boolean), "..");
		if (key.startsWith("@")) {
			const wanted = localName(key.slice(1));
			return gpath(
				elements.flatMap((each) => [...each.attributes].filter((one) => one.localName === wanted).map((one) => one.value)),
				key,
			);
		}
		const wanted = localName(key);
		return gpath(elements.flatMap((each) => [...each.children].filter((one) => one.localName === wanted)), wanted);
	};
	const depthFirst = () => gpath(elements.flatMap((each) => [each, ...each.getElementsByTagName("*")]), "**");
	const number = (type) => () => cast(text().trim(), type);
	return new Obj(
		"GPath",
		{
			text,
			child,
			name: () => elements[0]?.localName ?? name,
			children: () => child("*"),
			childNodes: () => child("*"),
			parent: () => child(".."),
			depthFirst,
			breadthFirst: depthFirst,
			attributes: () =>
				new Map([...(elements[0]?.attributes ?? [])].filter((each) => each.prefix !== "xmlns").map((each) => [each.name, each.value])),
			size: () => BigInt(nodes.length),
			isEmpty: () => nodes.length === 0,
			getAt: (index) => {
				if (typeof index === "string") return child(index);
				const found = nodes.at(toIndex(index));
				return gpath(found === undefined ? [] : [found], name);
			},
			declareNamespace: () => gpath(nodes, name),
			toInteger: number("int"),
			toLong: number("long"),
			toDouble: number("double"),
			toBigDecimal: number("BigDecimal"),
		},
		{
			text,
			data: { nodes },
			iterate: () => nodes.map((each) => gpath([each], name)),
			truth: () => nodes.length > 0,
		},
	);
}

export function parseXml(source) {
	const doc = new DOMParser().parseFromString(toText(source).trim(), "application/xml");
	const bad = doc.querySelector("parsererror");
	if (bad) throw new Thrown("SAXParseException", bad.textContent.replace(/\s+/g, " ").trim().slice(0, 200));
	return doc;
}

export const escapeXml = (value) =>
	toText(value)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");

// --- JSON -------------------------------------------------------------------------------------------

function fromJson(source) {
	const revive = (_key, value, context) => {
		if (typeof value === "number") {
			const text = context?.source ?? String(value);
			return /^-?\d+$/.test(text) ? BigInt(text) : decimalOf(text);
		}
		return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Decimal)
			? new Map(Object.entries(value))
			: value;
	};
	try {
		return JSON.parse(toText(source), revive);
	} catch (error) {
		if (error instanceof SyntaxError) throw new Thrown("JsonException", error.message);
		throw error;
	}
}
function toJson(value, indent = null, depth = 0) {
	const [open, close, colon] =
		indent === null ? ["", "", ":"] : [`\n${indent.repeat(depth + 1)}`, `\n${indent.repeat(depth)}`, ": "];
	if (depth > 100) tooBig();
	if (value === null || value === undefined) return "null";
	if (typeof value === "boolean") return String(value);
	if (isNumber(value)) return typeof value === "number" ? String(value) : toText(value);
	const inner = (each) => toJson(each, indent, depth + 1);
	if (value instanceof Map)
		return value.size === 0
			? "{}"
			: `{${[...value].map(([key, each]) => `${open}${JSON.stringify(toText(key))}${colon}${inner(each)}`).join(",")}${close}}`;
	if (Array.isArray(value) || value instanceof Set)
		return items(value).length === 0 ? "[]" : `[${items(value).map((each) => open + inner(each)).join(",")}${close}]`;
	return JSON.stringify(toText(value));
}

// --- Methods, each `(self, args, call)`; `call(closure, …)` runs a closure ---------------------------

async function sorted(list, by, call) {
	const order =
		by instanceof Closure
			? by.arity === 2
				? async (a, b) => Number(toInteger(await call(by, a, b)))
				: null
			: compare;
	if (order === null) {
		const keyed = [];
		for (const each of list) keyed.push([await call(by, each), each]);
		return keyed.sort((a, b) => compare(a[0], b[0])).map((each) => each[1]);
	}
	if (order === compare) return [...list].sort(compare);
	const merge = async (part) => {
		if (part.length < 2) return part;
		const middle = part.length >> 1;
		const [left, right] = [await merge(part.slice(0, middle)), await merge(part.slice(middle))];
		const out = [];
		while (left.length && right.length) out.push((await order(left[0], right[0])) <= 0 ? left.shift() : right.shift());
		return [...out, ...left, ...right];
	};
	return merge([...list]);
}

const filter = async (list, test, call) => {
	const out = [];
	for (const each of list) if (truth(test === undefined ? each : await call(test, each))) out.push(each);
	return out;
};
/** What a map's findAll, sort… give is a map again. */
const alike = (self, list) =>
	self instanceof Map
		? new Map(list.map((each) => [each.data.key, each.data.value]))
		: self instanceof Set
			? new Set(list)
			: self instanceof Obj && self.type === "GPath"
				? gpath(list.flatMap((each) => each.data.nodes))
				: list;

const best = async (self, by, call, sign) => {
	let found = null;
	let top = null;
	const pair = by instanceof Closure && by.arity === 2;
	for (const each of items(self)) {
		const key = by && !pair ? await call(by, each) : each;
		const wins =
			found === null || (pair ? Number(toInteger(await call(by, each, found))) : compare(key, top)) * sign > 0;
		if (wins) [found, top] = [each, key];
	}
	return found;
};

/** For all that holds items: lists, sets, maps, strings, XML nodes. */
const EACH = {
	each: async (self, [closure], call) => {
		for (const each of items(self)) await call(closure, each);
		return self;
	},
	eachWithIndex: async (self, [closure], call) => {
		let index = 0n;
		for (const each of items(self))
			await (closure.arity === 3 ? call(closure, each.data.key, each.data.value, index++) : call(closure, each, index++));
		return self;
	},
	collect: async (self, [closure], call) => {
		const out = [];
		for (const each of items(self)) out.push(closure ? await call(closure, each) : each);
		return out;
	},
	collectEntries: async (self, [closure], call) => {
		const out = new Map();
		for (const each of items(self)) {
			const made = closure ? await call(closure, each) : each;
			if (made instanceof Map) for (const [key, value] of made) out.set(key, value);
			else if (made instanceof Obj) out.set(made.data.key, made.data.value);
			else out.set(made[0], made[1]);
		}
		return out;
	},
	collectMany: async (self, [closure], call) => {
		const out = [];
		for (const each of items(self)) out.push(...items(await call(closure, each)));
		return out;
	},
	find: async (self, [test], call) => {
		for (const each of items(self)) if (truth(test ? await call(test, each) : each)) return each;
		return self instanceof Obj && self.type === "GPath" ? gpath([]) : null;
	},
	findAll: async (self, [test], call) => alike(self, await filter(items(self), test, call)),
	findIndexOf: async (self, [test], call) => {
		let index = 0n;
		for (const each of items(self)) {
			if (truth(await call(test, each))) return index;
			index += 1n;
		}
		return -1n;
	},
	any: async (self, [test], call) => (await filter(items(self), test, call)).length > 0,
	every: async (self, [test], call) => {
		const all = items(self);
		return (await filter(all, test, call)).length === all.length;
	},
	count: async (self, [test], call) =>
		BigInt(
			(test instanceof Closure
				? await filter(items(self), test, call)
				: items(self).filter((each) => test === undefined || equals(each, test))
			).length,
		),
	inject: async (self, given, call) => {
		const all = [...items(self)];
		const closure = given.at(-1);
		let value = given.length > 1 ? given[0] : all.shift();
		for (const each of all)
			value = await (closure.arity === 3 ? call(closure, value, each.data.key, each.data.value) : call(closure, value, each));
		return value ?? null;
	},
	sum: async (self, given, call) => {
		const closure = given.find((each) => each instanceof Closure);
		let total = given.find((each) => !(each instanceof Closure)) ?? null;
		for (const each of items(self)) {
			const value = closure ? await call(closure, each) : each;
			total = total === null ? value : plus(total, value);
		}
		return total;
	},
	min: (self, [by], call) => best(self, by, call, -1),
	max: (self, [by], call) => best(self, by, call, 1),
	groupBy: async (self, [closure], call) => {
		const out = new Map();
		for (const each of items(self)) {
			const key = await call(closure, each);
			if (!out.has(key)) out.set(key, []);
			out.get(key).push(each);
		}
		if (self instanceof Map) for (const [key, list] of out) out.set(key, alike(self, list));
		return out;
	},
	sort: async (self, given, call) => {
		const out = await sorted(items(self), given.find((each) => each instanceof Closure), call);
		if (Array.isArray(self) && given[0] !== false) self.splice(0, self.length, ...out);
		return Array.isArray(self) ? (given[0] === false ? out : self) : alike(self, out);
	},
	join: (self, [by = ""]) => {
		const out = items(self).map((each) => toText(each)).join(toText(by));
		return out.length > MAX_TEXT ? tooBig() : out;
	},
	toList: (self) => [...items(self)],
	toSet: (self) => new Set(items(self)),
	size: (self) => BigInt(items(self).length),
	isEmpty: (self) => items(self).length === 0,
	iterator: (self) => {
		const all = [...items(self)];
		return new Obj("Iterator", { hasNext: () => all.length > 0, next: () => all.shift() ?? null });
	},
};

const LIST = {
	...EACH,
	add: (self, given) => {
		if (self.length >= MAX_ITEMS) tooBig();
		if (given.length > 1) self.splice(toIndex(given[0]), 0, given[1]);
		else self.push(given[0]);
		return true;
	},
	leftShift: (self, [value]) => {
		self.push(value);
		return self;
	},
	addAll: (self, [more]) => {
		for (const each of items(more)) self.push(each);
		return true;
	},
	push: (self, [value]) => {
		self.push(value);
		return true;
	},
	pop: (self) => self.pop() ?? null,
	get: (self, [index]) => {
		const n = toIndex(index);
		if (n < 0 || n >= self.length) throw new Thrown("IndexOutOfBoundsException", `Index: ${n}, Size: ${self.length}`);
		return self[n];
	},
	set: (self, [index, value]) => {
		const before = self[toIndex(index)] ?? null;
		self[toIndex(index)] = value;
		return before;
	},
	remove: (self, [what]) => {
		if (typeof what === "bigint") return self.splice(Number(what), 1)[0] ?? null;
		const at = self.findIndex((each) => equals(each, what));
		if (at >= 0) self.splice(at, 1);
		return at >= 0;
	},
	removeAt: (self, [index]) => self.splice(toIndex(index), 1)[0] ?? null,
	removeAll: async (self, [what], call) => {
		const gone = what instanceof Closure ? await filter(self, what, call) : self.filter((each) => items(what).some((one) => equals(one, each)));
		self.splice(0, self.length, ...self.filter((each) => !gone.includes(each)));
		return gone.length > 0;
	},
	clear: (self) => {
		self.length = 0;
		return null;
	},
	contains: (self, [value]) => self.some((each) => equals(each, value)),
	containsAll: (self, [all]) => items(all).every((value) => self.some((each) => equals(each, value))),
	indexOf: (self, [value]) => BigInt(self.findIndex((each) => equals(each, value))),
	getLength: (self) => BigInt(self.length),
	first: (self) => (self.length ? self[0] : missing()),
	last: (self) => (self.length ? self.at(-1) : missing()),
	head: (self) => (self.length ? self[0] : missing()),
	tail: (self) => self.slice(1),
	init: (self) => self.slice(0, -1),
	take: (self, [n]) => self.slice(0, toIndex(n)),
	takeRight: (self, [n]) => (toIndex(n) === 0 ? [] : self.slice(-toIndex(n))),
	drop: (self, [n]) => self.slice(toIndex(n)),
	subList: (self, [from, to]) => self.slice(toIndex(from), toIndex(to)),
	reverse: (self) => [...self].reverse(),
	unique: (self) => {
		const out = self.filter((each, index) => self.findIndex((one) => equals(one, each)) === index);
		self.splice(0, self.length, ...out);
		return self;
	},
	flatten: (self) => self.flat(50),
	collate: (self, [n]) => {
		const size = Math.max(1, toIndex(n));
		return Array.from({ length: Math.ceil(self.length / size) }, (_, index) => self.slice(index * size, (index + 1) * size));
	},
	transpose: (self) => Array.from({ length: Math.min(...self.map((each) => each.length)) }, (_, index) => self.map((each) => each[index])),
	intersect: (self, [other]) => self.filter((each) => items(other).some((one) => equals(one, each))),
	plus: (self, [other]) => plus(self, other),
	toArray: (self) => [...self],
	asType: (self) => self,
	withIndex: (self) => self.map((each, index) => [each, BigInt(index)]),
	shuffle: (self) => {
		shuffle(self);
		return null;
	},
	shuffled: (self) => shuffle([...self]),
	getIndices: (self) => self.map((_, index) => BigInt(index)),
};
const missing = () => {
	throw new Thrown("NoSuchElementException", "Cannot access an element of an empty List");
};
function shuffle(list) {
	for (let at = list.length - 1; at > 0; at--) {
		const other = Math.floor(Math.random() * (at + 1));
		[list[at], list[other]] = [list[other], list[at]];
	}
	return list;
}

const SET = {
	...EACH,
	add: (self, [value]) => self.size !== self.add(value).size,
	leftShift: (self, [value]) => self.add(value),
	addAll: (self, [more]) => {
		for (const each of items(more)) self.add(each);
		return true;
	},
	contains: (self, [value]) => self.has(value),
	remove: (self, [value]) => self.delete(value),
	clear: (self) => {
		self.clear();
		return null;
	},
	first: (self) => items(self)[0] ?? missing(),
};

const MAP = {
	...EACH,
	get: (self, [key, other]) => {
		if (!self.has(key) && other !== undefined) self.set(key, other);
		return self.get(key) ?? null;
	},
	getOrDefault: (self, [key, other]) => (self.has(key) ? self.get(key) : other),
	put: (self, [key, value]) => {
		const before = self.get(key) ?? null;
		self.set(key, value);
		return before;
	},
	putAll: (self, [more]) => {
		for (const [key, value] of more) self.set(key, value);
		return null;
	},
	leftShift: (self, [more]) => {
		if (more instanceof Map) for (const [key, value] of more) self.set(key, value);
		else self.set(more.data.key, more.data.value);
		return self;
	},
	containsKey: (self, [key]) => self.has(key),
	containsValue: (self, [value]) => [...self.values()].some((each) => equals(each, value)),
	remove: (self, [key]) => {
		const before = self.get(key) ?? null;
		self.delete(key);
		return before;
	},
	clear: (self) => {
		self.clear();
		return null;
	},
	keySet: (self) => new Set(self.keys()),
	values: (self) => [...self.values()],
	entrySet: (self) => items(self),
	subMap: (self, [keys]) => new Map(items(keys).filter((key) => self.has(key)).map((key) => [key, self.get(key)])),
};

const capitalize = (text) => text.slice(0, 1).toUpperCase() + text.slice(1);
const pad = (self, size, by, make) => {
	const missingSize = toIndex(size) - self.length;
	if (missingSize > MAX_TEXT) tooBig();
	return missingSize <= 0 ? self : make(toText(by ?? " ").repeat(missingSize).slice(0, missingSize), missingSize);
};
function substring(self, from, to = BigInt(self.length)) {
	const [start, end] = [toIndex(from), toIndex(to)];
	if (start < 0 || end > self.length || start > end)
		throw new Thrown("StringIndexOutOfBoundsException", `begin ${start}, end ${end}, length ${self.length}`);
	return self.slice(start, end);
}
const WHOLE = new Set(["int", "long", "Integer", "Long", "BigInteger"]);
/** A text as a number; `cast` alone would take "x" for its character code. */
const numeric = (value, type) => cast(typeof value === "string" && WHOLE.has(type) ? toInteger(value) : value, type);
const parsed = (type) => (self) => numeric(self.trim(), type);
const isType = (type) => (self) => {
	try {
		numeric(self.trim(), type);
		return self.trim() !== "";
	} catch {
		return false;
	}
};

const STRING = {
	...EACH,
	length: (self) => BigInt(self.length),
	size: (self) => BigInt(self.length),
	isEmpty: (self) => self === "",
	isBlank: (self) => self.trim() === "",
	isAllWhitespace: (self) => self.trim() === "",
	trim: (self) => self.trim(),
	strip: (self) => self.trim(),
	toUpperCase: (self) => self.toUpperCase(),
	toLowerCase: (self) => self.toLowerCase(),
	capitalize: (self) => capitalize(self),
	uncapitalize: (self) => self.slice(0, 1).toLowerCase() + self.slice(1),
	substring: (self, [from, to]) => substring(self, from, to),
	subSequence: (self, [from, to]) => substring(self, from, to),
	charAt: (self, [index]) => substring(self, index, BigInt(toIndex(index) + 1)),
	codePointAt: (self, [index]) => BigInt(self.codePointAt(toIndex(index)) ?? 0),
	indexOf: (self, [what, from]) => BigInt(self.indexOf(toText(what), from === undefined ? 0 : toIndex(from))),
	lastIndexOf: (self, [what]) => BigInt(self.lastIndexOf(toText(what))),
	contains: (self, [what]) => self.includes(toText(what)),
	startsWith: (self, [what]) => self.startsWith(toText(what)),
	endsWith: (self, [what]) => self.endsWith(toText(what)),
	equalsIgnoreCase: (self, [other]) => other !== null && self.toLowerCase() === toText(other).toLowerCase(),
	compareTo: (self, [other]) => BigInt(compare(self, toText(other))),
	compareToIgnoreCase: (self, [other]) => BigInt(compare(self.toLowerCase(), toText(other).toLowerCase())),
	concat: (self, [other]) => self + toText(other),
	plus: (self, [other]) => self + toText(other),
	replace: async (self, [from, to], call) =>
		from instanceof Map
			? [...from].reduce((out, [key, value]) => out.replaceAll(toText(key), () => toText(value)), self)
			: self.replaceAll(toText(from), () => toText(to)),
	replaceAll: async (self, [from, to], call) => {
		if (!(to instanceof Closure)) return self.replace(pattern(from).data.regex, replacement(to));
		let out = "";
		let at = 0;
		for (const match of self.matchAll(pattern(from).data.regex)) {
			out += self.slice(at, match.index) + toText(await call(to, ...(to.arity > 1 ? match : [match.length > 1 ? [...match] : match[0]])));
			at = match.index + match[0].length;
		}
		return out + self.slice(at);
	},
	replaceFirst: (self, [from, to]) => {
		const { regex } = pattern(from).data;
		return self.replace(new RegExp(regex.source, regex.flags.replace("g", "")), replacement(to));
	},
	matches: (self, [regex]) => matchesWhole(self, regex),
	split: (self, [by, limit]) => {
		if (by === undefined) return self.trim() === "" ? [] : self.trim().split(/\s+/);
		if (limit === undefined || toIndex(limit) === 0) return split(self, pattern(by));
		const parts = self.split(new RegExp(pattern(by).data.regex.source));
		const n = toIndex(limit);
		if (n < 0 || parts.length <= n) return parts;
		const out = [];
		let rest = self;
		while (out.length < n - 1) {
			const match = new RegExp(pattern(by).data.regex.source).exec(rest);
			out.push(rest.slice(0, match.index));
			rest = rest.slice(match.index + match[0].length);
		}
		return [...out, rest];
	},
	tokenize: (self, [by = " \t\n\r\f"]) => {
		const cuts = new Set(toText(by));
		const out = [""];
		for (const char of self) cuts.has(char) ? out.push("") : (out[out.length - 1] += char);
		return out.filter((each) => each !== "");
	},
	readLines: (self) => self.split(/\r?\n/),
	eachLine: async (self, [closure], call) => {
		for (const each of self.split(/\r?\n/)) await call(closure, each);
		return null;
	},
	toList: (self) => [...self],
	getChars: (self) => [...self],
	toCharArray: (self) => [...self],
	reverse: (self) => [...self].reverse().join(""),
	padLeft: (self, [size, by]) => pad(self, size, by, (fill) => fill + self),
	padRight: (self, [size, by]) => pad(self, size, by, (fill) => self + fill),
	center: (self, [size, by]) => pad(self, size, by, (fill, n) => fill.slice(0, n >> 1) + self + fill.slice(n >> 1)),
	repeat: (self, [n]) => times(self, n),
	multiply: (self, [n]) => times(self, n),
	minus: (self, [what]) => self.replace(toText(what), ""),
	take: (self, [n]) => self.slice(0, toIndex(n)),
	takeRight: (self, [n]) => (toIndex(n) === 0 ? "" : self.slice(-toIndex(n))),
	drop: (self, [n]) => self.slice(toIndex(n)),
	stripIndent: (self) => {
		const lines = self.split("\n");
		const least = Math.min(...lines.filter((each) => each.trim() !== "").map((each) => /^\s*/.exec(each)[0].length));
		return lines.map((each) => each.slice(Number.isFinite(least) ? least : 0)).join("\n");
	},
	stripMargin: (self) => self.split("\n").map((each) => each.replace(/^\s*\|/, "")).join("\n"),
	count: (self, [what]) => BigInt(self.split(toText(what)).length - 1),
	toInteger: parsed("int"),
	toLong: parsed("long"),
	toDouble: parsed("double"),
	toFloat: parsed("double"),
	toBigDecimal: parsed("BigDecimal"),
	toBigInteger: parsed("BigInteger"),
	toBoolean: (self) => ["true", "y", "1"].includes(self.trim().toLowerCase()),
	isInteger: isType("int"),
	isLong: isType("long"),
	isNumber: isType("BigDecimal"),
	isBigDecimal: isType("BigDecimal"),
	isDouble: isType("double"),
	getBytes: (self) => new Bytes(encoder.encode(self)),
	decodeBase64: (self) => fromBase64(self),
	decodeHex: (self) => new Bytes(Uint8Array.from(self.match(/../g) ?? [], (each) => Number.parseInt(each, 16))),
	intern: (self) => self,
	format: (self, given) => sprintf(self, given),
	find: async (self, [what], call) => {
		if (what instanceof Closure) return EACH.find(self, [what], call);
		return self.match(new RegExp(pattern(what).data.regex.source))?.[0] ?? null;
	},
	findAll: async (self, [what], call) =>
		what instanceof Closure ? EACH.findAll(self, [what], call) : [...self.matchAll(pattern(what).data.regex)].map((each) => each[0]),
	execute: () => {
		throw new ScriptError("Kalem does not run programs from a script");
	},
	next: (self) => self.slice(0, -1) + String.fromCharCode(self.charCodeAt(self.length - 1) + 1),
	isDigit: (self) => /^\p{Nd}$/u.test(self),
	isLetter: (self) => /^\p{L}$/u.test(self),
};
const times = (self, n) => (self.length * toIndex(n) > MAX_TEXT ? tooBig() : self.repeat(Math.max(0, toIndex(n))));

const NUMBER = {
	times: async (self, [closure], call) => {
		for (let n = 0n; n < toInteger(self); n++) await call(closure, n);
		return null;
	},
	upto: async (self, [to, closure], call) => {
		for (let n = self; n <= toInteger(to); n++) await call(closure, n);
		return null;
	},
	downto: async (self, [to, closure], call) => {
		for (let n = self; n >= toInteger(to); n--) await call(closure, n);
		return null;
	},
	step: async (self, [to, by, closure], call) => {
		for (let n = self; compareNumbers(by, 0n) > 0 ? compareNumbers(n, to) < 0 : compareNumbers(n, to) > 0; n = arithmetic("+", n, by)) {
			if (compareNumbers(by, 0n) === 0) tooBig();
			await call(closure, n);
		}
		return null;
	},
	abs: (self) => (compareNumbers(self, 0n) < 0 ? arithmetic("-", 0n, self) : self),
	intdiv: (self, [by]) => {
		if (by === 0n) throw new Thrown("ArithmeticException", "Division by zero");
		return toInteger(self) / toInteger(by);
	},
	mod: (self, [by]) => arithmetic("%", self, by),
	toInteger: (self) => cast(self, "int"),
	toLong: (self) => cast(self, "long"),
	toBigInteger: (self) => toInteger(self),
	toDouble: (self) => toDouble(self),
	toFloat: (self) => toDouble(self),
	toBigDecimal: (self) => cast(self, "BigDecimal"),
	intValue: (self) => cast(self, "int"),
	longValue: (self) => cast(self, "long"),
	doubleValue: (self) => toDouble(self),
	round: (self, [places]) => {
		if (typeof self === "bigint") return self;
		if (places === undefined) return typeof self === "number" ? BigInt(Math.floor(self + 0.5)) : self.setScale(0);
		const out = Decimal.of(self).setScale(toIndex(places));
		return typeof self === "number" ? toDouble(out) : out;
	},
	trunc: (self, [places = 0n]) => Decimal.of(self).setScale(toIndex(places), "DOWN"),
	setScale: (self, [places, mode]) => {
		const kept = Decimal.of(self);
		if (mode === undefined && toIndex(places) < kept.scale && compareNumbers(kept.setScale(toIndex(places), "DOWN"), kept) !== 0)
			throw new Thrown("ArithmeticException", "Rounding necessary");
		return kept.setScale(toIndex(places), typeof mode === "bigint" ? ROUNDING[Number(mode)] : mode === undefined ? "DOWN" : toText(mode));
	},
	scale: (self) => BigInt(Decimal.of(self).scale),
	stripTrailingZeros: (self) => {
		let out = Decimal.of(self);
		while (out.scale > 0 && out.n % 10n === 0n) out = new Decimal(out.n / 10n, out.scale - 1);
		return out;
	},
	toPlainString: (self) => Decimal.of(self).toString(),
	power: (self, [by]) => arithmetic("**", self, by),
	pow: (self, [by]) => arithmetic("**", self, by),
	plus: (self, [other]) => plus(self, other),
	add: (self, [other]) => arithmetic("+", self, other),
	minus: (self, [other]) => arithmetic("-", self, other),
	subtract: (self, [other]) => arithmetic("-", self, other),
	multiply: (self, [other]) => arithmetic("*", self, other),
	div: (self, [other]) => arithmetic("/", self, other),
	negate: (self) => arithmetic("-", 0n, self),
	compareTo: (self, [other]) => BigInt(compareNumbers(self, other)),
};
const ROUNDING = ["UP", "DOWN", "CEILING", "FLOOR", "HALF_UP", "HALF_DOWN", "HALF_EVEN"];

const BYTES = {
	...EACH,
	encodeBase64: (self) => toBase64(self.data),
	encodeHex: (self) => toHex(self.data),
	getLength: (self) => BigInt(self.data.length),
};

const THROWN = {
	getMessage: (self) => self.message,
	getLocalizedMessage: (self) => self.message,
	printStackTrace: () => null,
	getStackTrace: () => [],
	getCause: () => null,
};

/** A value's methods by its kind; an Obj has its own. */
export function methodsOf(value) {
	if (typeof value === "string") return STRING;
	if (isNumber(value)) return NUMBER;
	if (Array.isArray(value)) return LIST;
	if (value instanceof Map) return MAP;
	if (value instanceof Set) return SET;
	if (value instanceof Bytes) return BYTES;
	if (value instanceof Thrown) return THROWN;
	if (value instanceof Obj && value.iterate) return EACH;
	return {};
}

export function plus(a, b) {
	if (isNumber(a) && isNumber(b)) return arithmetic("+", a, b);
	if (typeof a === "string" || typeof b === "string") {
		const out = toText(a) + toText(b);
		return out.length > MAX_TEXT ? tooBig() : out;
	}
	if (Array.isArray(a)) return [...a, ...(Array.isArray(b) || b instanceof Set ? b : [b])];
	if (a instanceof Set) return new Set([...a, ...(Array.isArray(b) || b instanceof Set ? b : [b])]);
	if (a instanceof Map && b instanceof Map) return new Map([...a, ...b]);
	return undefined;
}

export function range(from, to, open) {
	const out = new Range();
	Object.assign(out, { from, to, open });
	const letters = typeof from === "string" && typeof to === "string";
	const [a, b] = letters ? [BigInt(from.charCodeAt(0)), BigInt(to.charCodeAt(0))] : [toInteger(from), toInteger(to)];
	if ((a > b ? a - b : b - a) > BigInt(MAX_ITEMS)) tooBig();
	const push = (n) => out.push(letters ? String.fromCharCode(Number(n)) : n);
	if (a <= b) for (let n = a; open ? n < b : n <= b; n++) push(n);
	else for (let n = a; open ? n > b : n >= b; n--) push(n);
	return out;
}

/** What `list[…]` or `text[…]` gives. */
export function at(self, index) {
	const size = self.length;
	const text = typeof self === "string";
	const place = (each) => {
		const n = toIndex(each);
		return n < 0 ? n + size : n;
	};
	if (Array.isArray(index)) {
		let places = index.map(place);
		if (index instanceof Range) {
			let [first, last] = [place(index.from), place(index.to)];
			if (index.open) last += toIndex(index.from) <= toIndex(index.to) || toIndex(index.to) < 0 ? -1 : 1;
			places = [];
			if (index.length > 0 || toIndex(index.to) < 0) {
				if (first <= last) for (let n = first; n <= last; n++) places.push(n);
				else if (!(index.open && last === first - 1)) for (let n = first; n >= last; n--) places.push(n);
			}
		}
		const out = places.map((n) => {
			if (n < 0 || n >= size) throw new Thrown("StringIndexOutOfBoundsException", `index ${n}, length ${size}`);
			return self[n];
		});
		return text ? out.join("") : out;
	}
	const n = place(index);
	if (n >= 0 && n < size) return self[n];
	if (text) throw new Thrown("StringIndexOutOfBoundsException", `index ${n}, length ${size}`);
	return null;
}

/** Java's String.format. */
export function sprintf(text, given) {
	const values = given.length === 1 && Array.isArray(given[0]) ? given[0] : given;
	let next = 0;
	return toText(text).replace(/%(?:(\d+)\$)?([-#+ 0,(]*)(\d+)?(?:\.(\d+))?(t[A-Za-z]|[A-Za-z%])/g, (whole, place, flags, width, precision, kind) => {
		if (kind === "%") return "%";
		if (kind === "n") return "\n";
		const index = place ? Number(place) - 1 : next++;
		if (index >= values.length) throw new Thrown("MissingFormatArgumentException", `Format specifier '${whole}'`);
		const value = values[index];
		let out;
		if (kind === "s" || kind === "S") out = toText(value).slice(0, precision === undefined ? undefined : Number(precision));
		else if (kind === "d") {
			if (typeof value !== "bigint") throw new Thrown("IllegalFormatConversionException", `d != ${toText(value)}`);
			out = value.toString();
		} else if (kind === "f") {
			if (!isNumber(value) || typeof value === "bigint") throw new Thrown("IllegalFormatConversionException", `f != ${toText(value)}`);
			out = Decimal.of(value).setScale(precision === undefined ? 6 : Number(precision)).toString();
		} else if (kind === "x" || kind === "X") out = toInteger(value).toString(16);
		else if (kind === "c" || kind === "b") out = toText(value);
		else throw new ScriptError("Kalem does not know “{token}” in a format", { token: whole });
		if (kind === "X" || kind === "S") out = out.toUpperCase();
		if (flags.includes(",")) out = out.replace(/\d+/, (digits) => digits.replace(/\B(?=(\d{3})+$)/g, ","));
		if (flags.includes("+") && !out.startsWith("-")) out = `+${out}`;
		const size = Number(width ?? 0);
		if (flags.includes("-")) return out.padEnd(size);
		if (flags.includes("0")) return out.startsWith("-") ? `-${out.slice(1).padStart(size - 1, "0")}` : out.padStart(size, "0");
		return out.padStart(size);
	});
}

// --- Classes --------------------------------------------------------------------------------------

const randomBelow = (n) => BigInt(Math.floor(Math.random() * Number(n)));

const random = () =>
	new Obj("Random", {
		nextInt: (a, b) => {
			if (a === undefined) return BigInt(Math.floor(Math.random() * 2 ** 32) - 2 ** 31);
			const [low, high] = b === undefined ? [0n, a] : [a, b];
			if (high <= low) throw new Thrown("IllegalArgumentException", "bound must be positive");
			return low + randomBelow(high - low);
		},
		nextLong: (a, b) => {
			if (a !== undefined) return b === undefined ? randomBelow(a) : a + randomBelow(b - a);
			return crypto.getRandomValues(new BigInt64Array(1))[0];
		},
		nextDouble: () => Math.random(),
		nextFloat: () => Math.random(),
		nextBoolean: () => Math.random() < 0.5,
	});

const uuid = (text) => new Obj("UUID", { toString: () => text }, { text: () => text, data: { uuid: text } });

const DIGITS = "0123456789";
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const pick = (from) => (size) =>
	Array.from({ length: Math.min(toIndex(size), MAX_ITEMS) }, () => from[Math.floor(Math.random() * from.length)]).join("");

function builder(start = "") {
	const data = { text: typeof start === "bigint" ? "" : toText(start) };
	const append = (value) => {
		data.text += toText(value);
		if (data.text.length > MAX_TEXT) tooBig();
		return self;
	};
	const self = new Obj(
		"StringBuilder",
		{
			append,
			leftShift: append,
			insert: (at, value) => {
				data.text = data.text.slice(0, toIndex(at)) + toText(value) + data.text.slice(toIndex(at));
				return self;
			},
			reverse: () => {
				data.text = [...data.text].reverse().join("");
				return self;
			},
			setLength: (size) => {
				data.text = data.text.slice(0, toIndex(size));
				return null;
			},
			deleteCharAt: (at) => {
				data.text = data.text.slice(0, toIndex(at)) + data.text.slice(toIndex(at) + 1);
				return self;
			},
			length: () => BigInt(data.text.length),
			toString: () => data.text,
		},
		{ text: () => data.text },
	);
	return self;
}

const double = (run) => (...given) => run(...given.map(toDouble));
const MATH = {
	abs: (n) => NUMBER.abs(n),
	max: (a, b) => (compareNumbers(a, b) >= 0 ? a : b),
	min: (a, b) => (compareNumbers(a, b) <= 0 ? a : b),
	random: () => Math.random(),
	round: (n) => (typeof n === "bigint" ? n : BigInt(Math.floor(toDouble(n) + 0.5))),
	floor: double(Math.floor),
	ceil: double(Math.ceil),
	sqrt: double(Math.sqrt),
	pow: double(Math.pow),
	log: double(Math.log),
	log10: double(Math.log10),
	exp: double(Math.exp),
	sin: double(Math.sin),
	cos: double(Math.cos),
};

const digest = (algorithm) => {
	const name = toText(algorithm).toUpperCase().replace(/^SHA-?/, "SHA-");
	if (!["SHA-1", "SHA-256", "SHA-384", "SHA-512"].includes(name))
		throw new ScriptError("Kalem does not have {name} for scripts", { name: toText(algorithm) });
	let data = new Uint8Array();
	const update = (more) => {
		data = Uint8Array.from([...data, ...toBytes(more)]);
		return null;
	};
	return new Obj("MessageDigest", {
		update,
		digest: async (more) => {
			if (more !== undefined) update(more);
			return new Bytes(new Uint8Array(await crypto.subtle.digest(name, data)));
		},
	});
};

const slurper = (type) =>
	new Class(type, {
		create: () =>
			new Obj(type, {
				parseText: (text) => gpath([parseXml(text).documentElement]),
				setFeature: () => null,
				setKeepIgnorableWhitespace: () => null,
			}),
	});

const base64 = {
	getEncoder: () =>
		new Obj("Base64.Encoder", {
			encodeToString: (bytes) => toBase64(toBytes(bytes)),
			encode: (bytes) => new Bytes(encoder.encode(toBase64(toBytes(bytes)))),
		}),
	getDecoder: () => new Obj("Base64.Decoder", { decode: fromBase64 }),
};
const collection = (name, make) => new Class(name, { create: (from) => make(typeof from === "bigint" ? [] : items(from)) });
const boxed = (type, constants = {}, more = {}) =>
	new Class(type, {
		create: (value) => numeric(value, type),
		statics: { valueOf: (value) => numeric(value, type), [`parse${type === "Integer" ? "Int" : type}`]: (value) => numeric(value, type), toString: (value) => toText(value), ...more },
		constants,
	});
const radix = { toHexString: (n) => BigInt.asUintN(32, n).toString(16), toBinaryString: (n) => BigInt.asUintN(32, n).toString(2) };

const EXCEPTIONS = [
	"Exception", "RuntimeException", "IllegalArgumentException", "IllegalStateException", "AssertionError", "Error",
	"UnsupportedOperationException", "NullPointerException", "NumberFormatException", "TimeoutException", "IOException",
];

export const CLASSES = {
	...DATE_CLASSES,
	...Object.fromEntries(EXCEPTIONS.map((name) => [name, new Class(name, { create: (message) => new Thrown(name, message === undefined ? "" : toText(message)) })])),
	UUID: new Class("UUID", {
		statics: { randomUUID: () => uuid(crypto.randomUUID()), fromString: (text) => uuid(toText(text)) },
	}),
	Random: new Class("Random", { create: random }),
	SecureRandom: new Class("SecureRandom", { create: random }),
	ThreadLocalRandom: new Class("ThreadLocalRandom", { statics: { current: random } }),
	RandomStringUtils: new Class("RandomStringUtils", {
		statics: { randomNumeric: pick(DIGITS), randomAlphabetic: pick(LETTERS), randomAlphanumeric: pick(LETTERS + DIGITS) },
	}),
	Math: new Class("Math", { statics: MATH, constants: { PI: Math.PI, E: Math.E } }),
	System: new Class("System", {
		statics: {
			currentTimeMillis: () => BigInt(Date.now()),
			nanoTime: () => BigInt(Math.round(performance.now() * 1e6)),
			lineSeparator: () => "\n",
			getProperty: () => null,
			getenv: () => null,
		},
	}),
	Object: new Class("Object", { create: () => new Obj("Object") }),
	String: new Class("String", {
		create: (from = "", charset) => (from instanceof Bytes ? decode(from, charset) : Array.isArray(from) ? from.join("") : toText(from)),
		statics: { format: (text, ...given) => (text instanceof Obj ? sprintf(given[0], given.slice(1)) : sprintf(text, given)), valueOf: (value) => toText(value), join: (by, ...given) => (given.length === 1 ? items(given[0]) : given).map((each) => toText(each)).join(toText(by)) },
	}),
	Character: new Class("Character", {
		statics: { isDigit: STRING.isDigit, isLetter: STRING.isLetter, toUpperCase: (char) => char.toUpperCase(), toLowerCase: (char) => char.toLowerCase() },
	}),
	Integer: boxed("Integer", { MAX_VALUE: 2147483647n, MIN_VALUE: -2147483648n }, radix),
	Long: boxed("Long", { MAX_VALUE: 9223372036854775807n, MIN_VALUE: -9223372036854775808n }, radix),
	Double: boxed("Double"),
	Float: boxed("Float"),
	Boolean: new Class("Boolean", { statics: { parseBoolean: (text) => toText(text).toLowerCase() === "true", valueOf: (text) => toText(text).toLowerCase() === "true" }, constants: { TRUE: true, FALSE: false } }),
	BigDecimal: boxed("BigDecimal", { ZERO: new Decimal(0n, 0), ONE: new Decimal(1n, 0), TEN: new Decimal(10n, 0), ...Object.fromEntries(ROUNDING.map((name, index) => [`ROUND_${name}`, BigInt(index)])) }),
	BigInteger: boxed("BigInteger", { ZERO: 0n, ONE: 1n, TEN: 10n }),
	RoundingMode: new Class("RoundingMode", { constants: Object.fromEntries(ROUNDING.map((name) => [name, name])) }),
	DecimalFormat: new Class("DecimalFormat", {
		create: (shape) => {
			const text = toText(shape);
			const found = /^([^#0,.]*)([#0,]*)(?:\.([0#]*))?([^#0,.]*)$/.exec(text);
			if (!found) throw new ScriptError("Kalem does not know “{token}” in a format", { token: text });
			const [, before, whole, fraction = "", after] = found;
			const least = (whole.match(/0/g) ?? []).length;
			const kept = (fraction.match(/0/g) ?? []).length;
			return new Obj("DecimalFormat", {
				format: (value) => {
					let [head, tail = ""] = Decimal.of(value).setScale(fraction.length, "HALF_EVEN").toString().replace("-", "").split(".");
					while (tail.length > kept && tail.endsWith("0")) tail = tail.slice(0, -1);
					head = head.replace(/^0+/, "").padStart(least, "0");
					const size = whole.includes(",") ? whole.length - whole.lastIndexOf(",") - 1 : 0;
					if (size > 0) head = head.replace(new RegExp(`\\B(?=(\\d{${size}})+$)`, "g"), ",");
					return `${compareNumbers(value, 0n) < 0 ? "-" : ""}${before}${head}${tail ? `.${tail}` : ""}${after}`;
				},
			});
		},
	}),
	StringBuilder: new Class("StringBuilder", { create: builder }),
	StringBuffer: new Class("StringBuffer", { create: builder }),
	ArrayList: collection("ArrayList", (list) => [...list]),
	LinkedList: collection("LinkedList", (list) => [...list]),
	HashSet: collection("HashSet", (list) => new Set(list)),
	LinkedHashSet: collection("LinkedHashSet", (list) => new Set(list)),
	...Object.fromEntries(
		["HashMap", "LinkedHashMap", "TreeMap"].map((name) => [name, new Class(name, { create: (from) => new Map(from instanceof Map ? from : []) })]),
	),
	Arrays: new Class("Arrays", { statics: { asList: (...given) => (given.length === 1 && Array.isArray(given[0]) ? given[0] : given), toString: (list) => toText(list) } }),
	Collections: new Class("Collections", {
		statics: {
			shuffle: (list) => (shuffle(list), null),
			reverse: (list) => (list.reverse(), null),
			sort: (list) => (list.sort(compare), null),
			max: (list) => EACH.max(list, []),
			min: (list) => EACH.min(list, []),
		},
	}),
	Pattern: new Class("Pattern", {
		statics: {
			compile: (source, flags = 0n) => {
				const n = toIndex(flags);
				return compiled(toText(source), `${n & 2 ? "i" : ""}${n & 8 ? "m" : ""}${n & 32 ? "s" : ""}`);
			},
			matches: (source, text) => matchesWhole(toText(text), source),
			quote: (text) => `\\Q${toText(text)}\\E`,
		},
		constants: { CASE_INSENSITIVE: 2n, MULTILINE: 8n, DOTALL: 32n },
	}),
	JsonSlurper: new Class("JsonSlurper", { create: () => new Obj("JsonSlurper", { parseText: fromJson }) }),
	JsonSlurperClassic: new Class("JsonSlurperClassic", { create: () => new Obj("JsonSlurperClassic", { parseText: fromJson }) }),
	JsonOutput: new Class("JsonOutput", {
		statics: { toJson: (value) => toJson(value), prettyPrint: (text) => toJson(fromJson(text), "    ") },
	}),
	JsonBuilder: new Class("JsonBuilder", {
		create: (value) => new Obj("JsonBuilder", { toPrettyString: () => toJson(value, "    ") }, { text: () => toJson(value) }),
	}),
	XmlSlurper: slurper("XmlSlurper"),
	XmlParser: slurper("XmlParser"),
	XmlUtil: new Class("XmlUtil", {
		statics: {
			escapeXml,
			serialize: (value) =>
				value instanceof Obj && value.type === "GPath"
					? value.data.nodes.map((each) => new XMLSerializer().serializeToString(each)).join("")
					: new XMLSerializer().serializeToString(parseXml(value)),
		},
	}),
	StringEscapeUtils: new Class("StringEscapeUtils", { statics: { escapeXml, escapeXml10: escapeXml, escapeXml11: escapeXml } }),
	Base64: new Class("Base64", {
		statics: { ...base64, encodeBase64String: (bytes) => toBase64(toBytes(bytes)), decodeBase64: fromBase64 },
	}),
	MessageDigest: new Class("MessageDigest", { statics: { getInstance: digest } }),
	DigestUtils: new Class("DigestUtils", {
		statics: Object.fromEntries(
			["1", "256", "512"].map((size) => [
				`sha${size}Hex`,
				async (value) => toHex((await digest(`SHA-${size}`).members.digest(value)).data),
			]),
		),
	}),
	URLEncoder: new Class("URLEncoder", {
		statics: { encode: (text) => new URLSearchParams([["", toText(text)]]).toString().slice(1) },
	}),
	URLDecoder: new Class("URLDecoder", {
		statics: { decode: (text) => decodeURIComponent(toText(text).replaceAll("+", " ")) },
	}),
	TimeUnit: new Class("TimeUnit", {
		constants: Object.fromEntries(
			[["MILLISECONDS", 1], ["SECONDS", 1000], ["MINUTES", 60_000], ["HOURS", 3_600_000], ["DAYS", 86_400_000]].map(([name, size]) => [
				name,
				new Obj("TimeUnit", { toMillis: (n) => n * BigInt(size), toSeconds: (n) => (n * BigInt(size)) / 1000n }, { text: () => name, data: { size } }),
			]),
		),
	}),
	StandardCharsets: new Class("StandardCharsets", { constants: { UTF_8: "UTF-8", ISO_8859_1: "ISO-8859-1", US_ASCII: "US-ASCII" } }),
	SimpleEntry: new Class("SimpleEntry", { create: (key, value) => entry(key, value) }),
};
