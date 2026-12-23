/**
 * Groovy's values here: Integer and Long are a BigInt, BigDecimal a Decimal, double a number, a list an
 * array, a map a Map, and a Java object an Obj, which has only the members given to it.
 */

import { ScriptError } from "./groovy-parser.js";

export class Obj {
	constructor(type, members = {}, { text = () => type, data = null, iterate = null, truth = null } = {}) {
		this.type = type;
		this.members = Object.assign(Object.create(null), members);
		this.text = text;
		this.data = data;
		this.iterate = iterate;
		this.truth = truth;
	}
}

export class Class extends Obj {
	constructor(name, { create = null, statics = {}, constants = {} } = {}) {
		super("Class", { getName: () => name, getSimpleName: () => name }, { text: () => `class ${name}` });
		this.name = name;
		this.create = create;
		this.statics = Object.assign(Object.create(null), statics);
		this.constants = Object.assign(Object.create(null), constants);
	}
}

export class Closure {
	constructor(call, arity) {
		this.call = call;
		this.arity = arity;
	}
}

export class Bytes {
	constructor(data) {
		this.data = data;
	}
}

/** A Groovy exception, one a script can catch. */
export class Thrown extends Error {
	constructor(type, message, line = null) {
		super(message ?? "");
		this.type = type;
		this.line = line;
	}
}

/** `from..to`: a list that knows its ends, for `text[0..-2]`. */
export class Range extends Array {
	static get [Symbol.species]() {
		return Array;
	}
}

const abs = (n) => (n < 0n ? -n : n);

export class Decimal {
	constructor(n, scale) {
		this.n = scale < 0 ? n * 10n ** BigInt(-scale) : n;
		this.scale = Math.max(0, scale);
	}
	static parse(text) {
		const match = /^\s*([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?\s*$/.exec(text);
		if (!match || (!match[2] && !match[3])) return null;
		const exponent = Number(match[4] ?? 0);
		if (Math.abs(exponent) > 1000) return null;
		const fraction = match[3] ?? "";
		const n = BigInt(match[2] + fraction);
		return new Decimal(match[1] === "-" ? -n : n, fraction.length - exponent);
	}
	static of(value) {
		if (value instanceof Decimal) return value;
		if (typeof value === "bigint") return new Decimal(value, 0);
		return Decimal.parse(String(value)) ?? fail("Not a number: {value}", { value });
	}
	at(scale) {
		return this.n * 10n ** BigInt(scale - this.scale);
	}
	setScale(scale, mode = "HALF_UP") {
		if (scale >= this.scale) return new Decimal(this.at(scale), scale);
		return new Decimal(divideRounded(this.n, 10n ** BigInt(this.scale - scale), mode), scale);
	}
	toString() {
		const digits = abs(this.n).toString().padStart(this.scale + 1, "0");
		const cut = digits.length - this.scale;
		return `${this.n < 0n ? "-" : ""}${digits.slice(0, cut)}${this.scale ? `.${digits.slice(cut)}` : ""}`;
	}
}

function divideRounded(n, by, mode) {
	const quotient = n / by;
	const rest = abs(n % by);
	if (rest === 0n) return quotient;
	const away = quotient + (n < 0n !== by < 0n ? -1n : 1n);
	const twice = rest * 2n;
	const size = abs(by);
	const up = {
		UP: true,
		DOWN: false,
		CEILING: n < 0n === by < 0n,
		FLOOR: n < 0n !== by < 0n,
		HALF_UP: twice >= size,
		HALF_DOWN: twice > size,
		HALF_EVEN: twice > size || (twice === size && quotient % 2n !== 0n),
	}[mode];
	return up ? away : quotient;
}

function divide(a, b) {
	if (b.n === 0n) throw new Thrown("ArithmeticException", "Division by zero");
	let top = a.n * 10n ** BigInt(b.scale);
	let bottom = b.n * 10n ** BigInt(a.scale);
	if (bottom < 0n) [top, bottom] = [-top, -bottom];
	const preferred = Math.max(0, a.scale - b.scale);
	let [x, y] = [abs(top), bottom];
	while (y) [x, y] = [y, x % y];
	let rest = bottom / (x || 1n);
	let [twos, fives] = [0, 0];
	for (; rest % 2n === 0n; twos++) rest /= 2n;
	for (; rest % 5n === 0n; fives++) rest /= 5n;
	const exact = rest === 1n;
	const digits = (each) => abs(each.n).toString().length;
	const scale = exact
		? Math.max(preferred, twos, fives)
		: Math.max(a.scale, b.scale, 10);
	if (exact) return new Decimal(divideRounded(top * 10n ** BigInt(scale), bottom, "HALF_UP"), scale);
	const precision = Math.max(digits(a), digits(b)) + 10;
	const whole = (abs(top) / bottom).toString();
	const kept = whole === "0" ? precision : Math.max(0, precision - whole.length);
	const places = Math.min(scale, kept);
	return new Decimal(divideRounded(top * 10n ** BigInt(places), bottom, "HALF_UP"), places);
}

const fail = (text, values) => {
	throw new ScriptError(text, values);
};

export const isNumber = (value) =>
	typeof value === "number" || typeof value === "bigint" || value instanceof Decimal;

export const toDouble = (value) => (value instanceof Decimal ? Number(value.toString()) : Number(value));

export function toInteger(value) {
	if (typeof value === "bigint") return value;
	if (value instanceof Decimal) return value.setScale(0, "DOWN").n;
	if (typeof value === "number") return Number.isFinite(value) ? BigInt(Math.trunc(value)) : 0n;
	const text = toText(value).trim();
	if (/^[+-]?\d+$/.test(text)) return BigInt(text.replace("+", ""));
	throw new Thrown("NumberFormatException", `For input string: "${text}"`);
}

/** A small whole number, for a position or a count. */
export function toIndex(value) {
	const n = Number(toInteger(value));
	return Number.isSafeInteger(n) ? n : fail("Not a number: {value}", { value: n });
}

export function arithmetic(op, a, b) {
	if (typeof a === "number" || typeof b === "number") {
		const [x, y] = [toDouble(a), toDouble(b)];
		if (op === "+") return x + y;
		if (op === "-") return x - y;
		if (op === "*") return x * y;
		if (op === "/") return x / y;
		if (op === "%") return x % y;
		return x ** y;
	}
	const whole = typeof a === "bigint" && typeof b === "bigint";
	if (op === "**") {
		const power = typeof b === "bigint" ? Number(b) : Number.NaN;
		if (!(power >= 0)) return toDouble(a) ** toDouble(b);
		if (power > 10_000) fail("The number is too big");
		return whole ? a ** b : new Decimal(a.n ** b, a.scale * power);
	}
	if (whole && op !== "/") {
		if (op === "%" && b === 0n) throw new Thrown("ArithmeticException", "Division by zero");
		return op === "+" ? a + b : op === "-" ? a - b : op === "*" ? a * b : a % b;
	}
	const [x, y] = [Decimal.of(a), Decimal.of(b)];
	if (op === "/") return divide(x, y);
	if (op === "*") return new Decimal(x.n * y.n, x.scale + y.scale);
	const scale = Math.max(x.scale, y.scale);
	const [m, n] = [x.at(scale), y.at(scale)];
	if (op === "%" && n === 0n) throw new Thrown("ArithmeticException", "Division by zero");
	return new Decimal(op === "+" ? m + n : op === "-" ? m - n : m % n, scale);
}

export function compareNumbers(a, b) {
	if (typeof a === "number" || typeof b === "number") return Math.sign(toDouble(a) - toDouble(b));
	const [x, y] = [Decimal.of(a), Decimal.of(b)];
	const scale = Math.max(x.scale, y.scale);
	const difference = x.at(scale) - y.at(scale);
	return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

function doubleText(value) {
	if (Number.isNaN(value)) return "NaN";
	if (!Number.isFinite(value)) return value < 0 ? "-Infinity" : "Infinity";
	const size = Math.abs(value);
	if (size !== 0 && (size >= 1e7 || size < 1e-3)) {
		const [digits, exponent] = value.toExponential().split("e");
		return `${digits.includes(".") ? digits : `${digits}.0`}E${Number(exponent)}`;
	}
	return Number.isInteger(value) ? `${Object.is(value, -0) ? "-0" : value}.0` : String(value);
}

export function toText(value, depth = 0) {
	if (value === null || value === undefined) return "null";
	if (typeof value === "string") return value;
	if (typeof value === "number") return doubleText(value);
	if (typeof value === "bigint" || typeof value === "boolean" || value instanceof Decimal) return value.toString();
	if (depth > 20) return "…";
	const inner = (each) => toText(each, depth + 1);
	if (value instanceof Range) return `${inner(value.from)}..${value.open ? "<" : ""}${inner(value.to)}`;
	if (Array.isArray(value)) return `[${value.map(inner).join(", ")}]`;
	if (value instanceof Set) return `[${[...value].map(inner).join(", ")}]`;
	if (value instanceof Map)
		return value.size === 0 ? "[:]" : `[${[...value].map(([key, each]) => `${inner(key)}:${inner(each)}`).join(", ")}]`;
	if (value instanceof Obj) return value.text();
	if (value instanceof Bytes) return `[${[...new Int8Array(value.data)].join(", ")}]`;
	if (value instanceof Thrown) return `${value.type}: ${value.message}`;
	return "Closure";
}

export function truth(value) {
	if (value === null || value === undefined || value === false || value === "") return false;
	if (isNumber(value)) return toDouble(value) !== 0;
	if (Array.isArray(value)) return value.length > 0;
	if (value instanceof Map || value instanceof Set) return value.size > 0;
	if (value instanceof Obj && value.truth) return value.truth();
	return true;
}

export function equals(a, b) {
	if (a === b || (a ?? null) === (b ?? null)) return true;
	if (a === null || b === null || a === undefined || b === undefined) return false;
	if (isNumber(a) && isNumber(b)) return compareNumbers(a, b) === 0;
	if (Array.isArray(a) && Array.isArray(b))
		return a.length === b.length && a.every((each, index) => equals(each, b[index]));
	if (a instanceof Set && b instanceof Set) return a.size === b.size && [...a].every((each) => b.has(each));
	if (a instanceof Map && b instanceof Map)
		return a.size === b.size && [...a].every(([key, value]) => b.has(key) && equals(value, b.get(key)));
	if (a instanceof Obj && b instanceof Obj)
		return a.type === b.type && a.data !== null && toText(a) === toText(b) && a.data.ms === b.data?.ms;
	if (a instanceof Obj && a.type === "GPath") return a.text() === toText(b);
	if (b instanceof Obj && b.type === "GPath") return b.text() === toText(a);
	return false;
}

export function compare(a, b) {
	if (a === null || b === null) return a === b ? 0 : a === null ? -1 : 1;
	if (isNumber(a) && isNumber(b)) return compareNumbers(a, b);
	if (a instanceof Obj && b instanceof Obj && a.data?.ms !== undefined && b.data?.ms !== undefined)
		return Math.sign(a.data.ms - b.data.ms);
	if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
	const text = (each) => (typeof each === "string" || each instanceof Obj ? toText(each) : null);
	const [x, y] = [text(a), text(b)];
	if (x === null || y === null)
		throw new Thrown("GroovyRuntimeException", `Cannot compare ${typeName(a)} with ${typeName(b)}`);
	return x < y ? -1 : x > y ? 1 : 0;
}

export function items(value) {
	if (value === null || value === undefined) return [];
	if (Array.isArray(value)) return value;
	if (typeof value === "string") return [...value];
	if (value instanceof Set) return [...value];
	if (value instanceof Map) return [...value].map(([key, each]) => entry(key, each, value));
	if (value instanceof Bytes) return [...new Int8Array(value.data)].map(BigInt);
	if (value instanceof Obj && value.iterate) return value.iterate();
	return [value];
}

export const entry = (key, value, map = null) =>
	new Obj(
		"Entry",
		{
			getKey: () => key,
			getValue: () => value,
			setValue: (next) => {
				map?.set(key, next);
				return value;
			},
		},
		{ text: () => `${toText(key)}=${toText(value)}`, data: { key, value } },
	);

export function typeName(value) {
	if (value === null || value === undefined) return "null";
	if (typeof value === "string") return "String";
	if (typeof value === "boolean") return "Boolean";
	if (typeof value === "number") return "Double";
	if (typeof value === "bigint")
		return value >= -(2n ** 31n) && value < 2n ** 31n ? "Integer" : value >= -(2n ** 63n) && value < 2n ** 63n ? "Long" : "BigInteger";
	if (value instanceof Decimal) return "BigDecimal";
	if (Array.isArray(value)) return "ArrayList";
	if (value instanceof Map) return "LinkedHashMap";
	if (value instanceof Set) return "LinkedHashSet";
	if (value instanceof Closure) return "Closure";
	if (value instanceof Bytes) return "byte[]";
	return value.type ?? "Object";
}

const KINDS = {
	Object: () => true,
	CharSequence: (value) => typeof value === "string",
	GString: (value) => typeof value === "string",
	Number: isNumber,
	Long: (value) => typeof value === "bigint",
	Collection: (value) => Array.isArray(value) || value instanceof Set,
	Iterable: (value) => Array.isArray(value) || value instanceof Set,
	List: Array.isArray,
	Map: (value) => value instanceof Map,
	HashMap: (value) => value instanceof Map,
	Set: (value) => value instanceof Set,
	HashSet: (value) => value instanceof Set,
	Throwable: (value) => value instanceof Thrown,
	Exception: (value) => value instanceof Thrown && !value.type.endsWith("Error"),
	RuntimeException: (value) => value instanceof Thrown && !value.type.endsWith("Error"),
	Error: (value) => value instanceof Thrown && value.type.endsWith("Error"),
};

export const isA = (value, type) =>
	value !== null &&
	value !== undefined &&
	(typeName(value) === type || (Object.hasOwn(KINDS, type) && KINDS[type](value)));

export function cast(value, type) {
	if (value === null || value === undefined) return type === "boolean" ? false : null;
	switch (type) {
		case "int":
		case "Integer":
		case "long":
		case "Long":
		case "short":
		case "Short":
		case "byte":
		case "Byte":
		case "BigInteger": {
			if (typeof value === "string" && value.length === 1 && !/\d/.test(value)) return BigInt(value.charCodeAt(0));
			const whole = toInteger(value);
			const bits = { int: 32, Integer: 32, long: 64, Long: 64, short: 16, Short: 16, byte: 8, Byte: 8 }[type];
			return bits ? BigInt.asIntN(bits, whole) : whole;
		}
		case "double":
		case "Double":
		case "float":
		case "Float":
			return isNumber(value) ? toDouble(value) : toDouble(decimalOf(value));
		case "BigDecimal":
			return isNumber(value) ? Decimal.of(value) : decimalOf(value);
		case "String":
		case "CharSequence":
			return toText(value);
		case "char":
		case "Character":
			return isNumber(value) ? String.fromCharCode(toIndex(value)) : toText(value).slice(0, 1);
		case "boolean":
		case "Boolean":
			return truth(value);
		case "List":
		case "ArrayList":
		case "LinkedList":
		case "Collection":
			return [...items(value)];
		case "Set":
		case "HashSet":
		case "LinkedHashSet":
			return new Set(items(value));
		case "byte[]":
			return value instanceof Bytes ? value : new Bytes(new Uint8Array(items(value).map(Number)));
	}
	if (type.endsWith("[]")) return [...items(value)];
	return value;
}

export function decimalOf(value) {
	const text = toText(value);
	const found = Decimal.parse(text);
	if (found === null) throw new Thrown("NumberFormatException", `For input string: "${text}"`);
	return found;
}
