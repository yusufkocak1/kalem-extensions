/** JSONPath over a JSON text: `$.a.b`, `['a']`, `[0]`, `[-1]`, `[1:3]`, `[*]`, `..a` and `[?(@.a == 'x')]`. */

/** Numbers that would lose digits (long ids, 10.50) stay as they are written. */
const exact = (_key, value, context) =>
	typeof value === "number" && context?.source !== undefined && String(value) !== context.source ? JSON.rawJSON(context.source) : value;

const OPEN = "\uE001";
const TOKEN = /"(?:\\.|[^"\\])*"|\{\{[^}]*\}\}|\$\{[^}]*\}/g;

/** The document of a JSON text; `{{name}}` outside its strings is taken too. Throws `not-json`. */
function parse(text) {
	const source = String(text ?? "").trim().replace(TOKEN, (token) => (token.startsWith('"') ? token : JSON.stringify(`${OPEN}${token}${OPEN}`)));
	try {
		return JSON.parse(source, exact);
	} catch {
		throw new Error("not-json");
	}
}
const write = (value, indent) =>
	JSON.stringify(value, null, indent).replace(new RegExp(`"${OPEN}((?:\\\\.|[^"\\\\])*?)${OPEN}"`, "g"), (_, token) => JSON.parse(`"${token}"`));

const isContainer = (value) => value !== null && typeof value === "object" && !JSON.isRawJSON(value);
const plain = (value) => (JSON.isRawJSON(value) ? Number(value.rawJSON) : value);

/** A found value as a text: a string as it is, the rest as JSON. */
export const jsonText = (value) => (typeof value === "string" ? value : JSON.stringify(value));

const NAME = /[\p{L}\p{N}_$-]+/uy;

function readPath(path) {
	const source = String(path ?? "").trim();
	const wrong = (at) => new Error(`${source.slice(0, at)}⟨${source.slice(at) || "…"}⟩`);
	if (source[0] !== "$") throw wrong(0);
	const steps = [];
	let at = 1;
	const name = () => {
		NAME.lastIndex = at;
		const found = NAME.exec(source);
		if (!found) throw wrong(at);
		at = NAME.lastIndex;
		return found[0];
	};
	/** Where the `]` of a `[` is, past the strings and brackets inside it. */
	const close = () => {
		let depth = 0;
		let quote = null;
		for (let i = at; i < source.length; i++) {
			const char = source[i];
			if (quote !== null) {
				if (char === "\\") i += 1;
				else if (char === quote) quote = null;
			} else if (char === "'" || char === '"') quote = char;
			else if (char === "[") depth += 1;
			else if (char === "]" && --depth === 0) return i;
		}
		throw wrong(at);
	};
	while (at < source.length) {
		const start = at;
		const deep = source.startsWith("..", at);
		if (deep) at += 2;
		else if (source[at] === ".") at += 1;
		if (source[at] === "[") {
			const end = close();
			const inner = source.slice(at + 1, end).trim();
			at = end + 1;
			const quoted = /^(['"])([\s\S]*)\1$/.exec(inner);
			const slice = /^(-?\d*)\s*:\s*(-?\d*)$/.exec(inner);
			if (inner === "*") steps.push({ deep, all: true });
			else if (/^-?\d+$/.test(inner)) steps.push({ deep, index: Number(inner) });
			else if (slice) steps.push({ deep, from: slice[1] === "" ? undefined : Number(slice[1]), to: slice[2] === "" ? undefined : Number(slice[2]), slice: true });
			else if (inner.startsWith("?")) steps.push({ deep, filter: readFilter(inner.slice(1).trim(), () => wrong(start)) });
			else if (quoted) steps.push({ deep, key: quoted[2].replace(/\\(.)/g, "$1") });
			else throw wrong(start);
		} else if (at === start) throw wrong(at);
		else if (source[at] === "*") {
			at += 1;
			steps.push({ deep, all: true });
		} else steps.push({ deep, key: name() });
	}
	return steps;
}

const COMPARE = /^(@(?:[^=!<>~'"\s]|\[[^\]]*\])*)\s*(?:(==|!=|<=|>=|<|>|=~)\s*([\s\S]+))?$/;

/** Splits a condition at `&&` or `||`, but not inside its strings. */
function split(text, by) {
	const out = [""];
	let quote = null;
	for (let i = 0; i < text.length; i++) {
		if (quote === null && text.startsWith(by, i)) {
			out.push("");
			i += by.length - 1;
			continue;
		}
		if (quote !== null && text[i] === quote) quote = null;
		else if (quote === null && (text[i] === "'" || text[i] === '"')) quote = text[i];
		out[out.length - 1] += text[i];
	}
	return out.map((each) => each.trim());
}

function readFilter(source, wrong) {
	const text = source.startsWith("(") && source.endsWith(")") ? source.slice(1, -1).trim() : source;
	const any = split(text, "||");
	if (any.length > 1) {
		const tests = any.map((each) => readFilter(each, wrong));
		return (item) => tests.some((test) => test(item));
	}
	const every = split(text, "&&");
	if (every.length > 1) {
		const tests = every.map((each) => readFilter(each, wrong));
		return (item) => tests.every((test) => test(item));
	}
	const found = COMPARE.exec(text);
	if (!found) throw wrong();
	const [, left, operator, right] = found;
	const steps = readPath(`$${left.slice(1)}`);
	const valueOf = (item) => walk(item, steps)[0];
	if (operator === undefined) return (item) => valueOf(item) !== undefined;
	if (operator === "=~") {
		const pattern = /^\/([\s\S]*)\/(i?)$/.exec(right.trim());
		if (!pattern) throw wrong();
		const test = new RegExp(pattern[1], pattern[2]);
		return (item) => test.test(jsonText(valueOf(item)?.value) ?? "");
	}
	const quoted = /^(['"])([\s\S]*)\1$/.exec(right.trim());
	let wanted;
	try {
		wanted = quoted ? quoted[2] : JSON.parse(right);
	} catch {
		throw wrong();
	}
	return (item) => {
		const hit = valueOf(item);
		const value = hit === undefined ? undefined : plain(hit.value);
		if (operator === "==") return value === wanted;
		if (operator === "!=") return value !== wanted;
		if (typeof value !== typeof wanted) return false;
		return { "<": value < wanted, "<=": value <= wanted, ">": value > wanted, ">=": value >= wanted }[operator];
	};
}

/** What the steps find from a value, each with the object it is in. */
function walk(root, steps) {
	let found = [{ value: root, parent: null, key: null }];
	for (const step of steps) {
		const next = [];
		const take = (value) => {
			if (!isContainer(value)) return;
			const list = Array.isArray(value);
			const add = (key) => {
				if (Object.hasOwn(value, key)) next.push({ value: value[key], parent: value, key });
			};
			if (step.key !== undefined) add(step.key);
			else if (step.index !== undefined) {
				if (list) add(step.index < 0 ? value.length + step.index : step.index);
			} else if (step.slice) {
				if (list) for (const key of [...value.keys()].slice(step.from, step.to)) add(key);
			} else for (const key of Object.keys(value)) if (step.all || step.filter(value[key])) add(key);
		};
		const dive = (value) => {
			take(value);
			if (isContainer(value)) for (const each of Object.values(value)) dive(each);
		};
		for (const each of found) (step.deep ? dive : take)(each.value);
		found = next;
	}
	return found;
}

/** The first value a JSONPath finds, as a text; null when nothing matches. */
export function jsonValue(text, path) {
	const [hit] = walk(parse(text), readPath(path));
	return hit === undefined ? null : (jsonText(hit.value) ?? null);
}

/** The text with the first value a JSONPath finds changed, its type kept when the new one fits it; null when nothing matches. */
export function jsonSet(text, path, value) {
	const root = parse(text);
	const [hit] = walk(root, readPath(path));
	if (hit === undefined || hit.parent === null) return null;
	const old = hit.value;
	let next = value;
	if (typeof old !== "string" || (old.startsWith(OPEN) && old.endsWith(OPEN)))
		try {
			next = JSON.parse(value, exact);
		} catch {
			// Not JSON: it goes in as a string.
		}
	hit.parent[hit.key] = next;
	const indent = /^\s*[[{][^\S\n]*\r?\n([ \t]+)/.exec(text)?.[1] ?? (text.trim().includes("\n") ? 2 : undefined);
	return write(root, indent);
}

/** The document of a JSON text to show; null when it is not JSON. */
export function jsonDocument(text) {
	try {
		return { value: JSON.parse(String(text ?? "").trim(), exact) };
	} catch {
		return null;
	}
}

export const childPath = (path, key) =>
	typeof key === "number" ? `${path}[${key}]` : /^[\p{L}_][\p{L}\p{N}_]*$/u.test(key) ? `${path}.${key}` : `${path}['${key.replace(/[\\']/g, "\\$&")}']`;

export const isJsonContainer = isContainer;
