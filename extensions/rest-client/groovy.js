/**
 * Runs a Groovy script by walking its tree. Nothing is evaluated as JavaScript, and a script reaches only
 * the classes of groovy-library.js and the variables given to it: no files, network or programs.
 */

import { CLASSES, at, matcher, matchesWhole, methodsOf, pattern, plus, range, sprintf } from "./groovy-library.js";
import { ScriptError, nodesOf, parse } from "./groovy-parser.js";
import {
	Class, Closure, Decimal, Obj, Thrown, arithmetic, cast, compare, decimalOf, equals, isA, isNumber, items,
	toDouble, toIndex, toInteger, toText, truth, typeName,
} from "./groovy-values.js";

const MAX_STEPS = 20_000_000;
const MAX_CALLS = 400;
const PACKAGES = new Set(["java", "javax", "groovy", "org", "com", "net"]);
const PRIMITIVES = { int: 0n, long: 0n, short: 0n, byte: 0n, double: 0, float: 0, boolean: false, char: "\0" };

class Signal {
	constructor(kind, value = null) {
		this.kind = kind;
		this.value = value;
	}
}
const BREAK = new Signal("break");
const CONTINUE = new Signal("continue");

class Package {
	constructor(path) {
		this.path = path;
	}
}

class Scope {
	constructor(parent, delegate = null) {
		this.values = new Map();
		this.parent = parent;
		this.delegate = delegate;
	}
	holder(name) {
		for (let scope = this; scope !== null; scope = scope.parent) if (scope.values.has(name)) return scope.values;
		return null;
	}
}

const capital = (name) => name.slice(0, 1).toUpperCase() + name.slice(1);
const unsupported = (type, name) => new ScriptError("Kalem does not have {name} for scripts", { name: type ? `${type}.${name}` : name });

/** What a script needs that is not here: its first syntax error, else the classes. */
export function checkScript(source, extra = []) {
	let tree;
	try {
		tree = parse(source);
	} catch (error) {
		if (error instanceof ScriptError) return [error];
		throw error;
	}
	const own = new Set(extra);
	const missing = new Map();
	for (const node of nodesOf(tree)) {
		const name = node.k === "new" ? node.type : node.k === "name" && /^\p{Lu}[\p{L}\d]*\p{Ll}/u.test(node.name) ? node.name : null;
		if (name === null || own.has(name) || Object.hasOwn(CLASSES, name) || missing.has(name)) continue;
		if (node.k === "name" && [...nodesOf(tree)].some((each) => declares(each, name))) continue;
		missing.set(name, Object.assign(unsupported(null, name), { line: node.line }));
	}
	return [...missing.values()];
}
const declares = (node, name) =>
	(node.k === "declare" && node.items.some((each) => each.name === name)) ||
	(node.k === "assign" && node.target.k === "name" && node.target.name === name) ||
	(node.k === "method" && node.params.some((each) => each.name === name)) ||
	(node.k === "closure" && node.params?.some((each) => each.name === name)) ||
	(node.k === "forIn" && node.variable === name);

/**
 * `variables` and `classes` are the script's own beside Groovy's; `print` takes what it prints and `wait`
 * its sleeps. Resolves with the script's result.
 */
export async function runScript(source, { variables = {}, classes = {}, print = () => {}, wait, stopped = () => false }) {
	const tree = parse(source);
	const methods = new Map();
	const globals = new Scope(null);
	for (const [name, value] of Object.entries(variables)) globals.values.set(name, value);
	let steps = 0;
	let calls = 0;
	let line = null;
	let rested = performance.now();

	const sleep = async (ms) => {
		await wait(Math.max(0, toIndex(ms)));
		rested = performance.now();
		return null;
	};
	const known = {
		...CLASSES,
		Thread: new Class("Thread", { statics: { sleep } }),
		...classes,
	};
	const functions = {
		println: (value = "") => print(toText(value)),
		print: (value) => print(toText(value)),
		printf: (text, ...given) => print(sprintf(text, given)),
		sprintf: (text, ...given) => sprintf(text, given),
		sleep,
	};

	/** A long script lets the pane breathe, and hears Stop. */
	async function rest() {
		if (steps > MAX_STEPS) throw new ScriptError("The script ran too long");
		if (performance.now() - rested < 40) return;
		await new Promise((resolve) => setTimeout(resolve));
		rested = performance.now();
		if (stopped()) throw new ScriptError("Stopped");
	}

	const call = (closure, ...given) => {
		if (!(closure instanceof Closure)) throw new ScriptError("A closure is missing");
		return closure.call(given);
	};

	async function enter(run) {
		calls += 1;
		try {
			if (calls > MAX_CALLS) throw new Thrown("StackOverflowError", "The script calls itself too deep");
			return await run();
		} finally {
			calls -= 1;
		}
	}

	async function bind(params, given, scope) {
		for (const [index, param] of params.entries()) {
			let value;
			if (param.rest) value = given.slice(index);
			else if (index < given.length) value = given[index];
			else if (param.value) value = await evaluate(param.value, scope);
			else value = null;
			scope.values.set(param.name, param.type ? cast(value, param.type) : value);
		}
	}

	function closureOf(node, scope, delegate = null) {
		const { params, body } = node;
		const made = new Closure(
			(given) =>
				enter(async () => {
					const inner = new Scope(scope, made.delegate ?? delegate);
					if (params === null) inner.values.set("it", given[0] ?? null);
					else {
						let values = given;
						if (given.length === 1 && params.length > 1) {
							if (Array.isArray(given[0])) [values] = given;
							else if (given[0] instanceof Obj && given[0].type === "Entry") values = [given[0].data.key, given[0].data.value];
						}
						await bind(params, values, inner);
					}
					const out = await block(body.body, inner);
					return out instanceof Signal ? out.value : out;
				}),
			params === null ? 1 : params.length,
		);
		return made;
	}

	// --- Properties and methods --------------------------------------------------------------------

	async function property(target, name) {
		if (target === null) throw new Thrown("NullPointerException", `Cannot get property '${name}' on null object`);
		if (target instanceof Package) {
			if (!/^\p{Lu}/u.test(name)) return new Package(`${target.path}.${name}`);
			if (Object.hasOwn(known, name)) return known[name];
			throw unsupported(null, `${target.path}.${name}`);
		}
		if (target instanceof Map) return target.get(name) ?? null;
		if (name === "class") return target instanceof Class ? target : classOf(target);
		if (target instanceof Class) {
			if (Object.hasOwn(target.constants, name)) return target.constants[name];
			const getter = target.statics[`get${capital(name)}`];
			if (getter) return getter();
		}
		if (target instanceof Obj) {
			const { members } = target;
			const getter = members[`get${capital(name)}`] ?? members[`is${capital(name)}`];
			if (getter) return getter();
			if (target.type === "GPath") return members.child(name);
			if (members.propertyMissing) return members.propertyMissing(name);
			throw unsupported(target instanceof Class ? target.name : target.type, name);
		}
		const table = methodsOf(target);
		for (const each of [`get${capital(name)}`, `is${capital(name)}`]) if (Object.hasOwn(table, each)) return table[each](target, [], call);
		if (Array.isArray(target) || target instanceof Set) {
			const out = [];
			for (const each of target) out.push(await property(each, name));
			return out;
		}
		if (target instanceof Closure && name === "delegate") return target.delegate ?? null;
		throw unsupported(typeName(target), name);
	}
	const classOf = (value) => (Object.hasOwn(known, typeName(value)) ? known[typeName(value)] : new Class(typeName(value)));

	async function setProperty(target, name, value) {
		if (target === null) throw new Thrown("NullPointerException", `Cannot set property '${name}' on null object`);
		if (target instanceof Map) return void target.set(name, value);
		if (target instanceof Closure && (name === "delegate" || name === "resolveStrategy")) {
			target[name] = value;
			return;
		}
		if (target instanceof Obj && !(target instanceof Class)) {
			const setter = target.members[`set${capital(name)}`];
			if (setter) return void (await setter(value));
			if (target.members.setPropertyMissing) return void (await target.members.setPropertyMissing(name, value));
		}
		throw unsupported(target instanceof Class ? target.name : typeName(target), name);
	}

	/** Methods that every value has. */
	const COMMON = {
		toString: (self) => toText(self),
		equals: (self, [other]) => equals(self, other),
		is: (self, [other]) => self === other,
		getClass: (self) => classOf(self),
		hashCode: (self) => {
			let hash = 0;
			for (const char of toText(self)) hash = (hash * 31 + char.charCodeAt(0)) | 0;
			return BigInt(hash);
		},
		asBoolean: (self) => truth(self),
		asType: (self, [type]) => cast(self, type.name),
		with: async (self, [closure]) => {
			closure.delegate = self;
			return closure.call([self]);
		},
		tap: async (self, [closure]) => {
			closure.delegate = self;
			await closure.call([self]);
			return self;
		},
	};

	function find(target, name) {
		if (target instanceof Class) {
			if (target.statics[name]) return target.statics[name];
			if (name === "newInstance" && target.create) return target.create;
		}
		if (target instanceof Obj) {
			const { members } = target;
			if (members[name]) return members[name];
			if (target.type === "TimeUnit" && name === "sleep") return (n) => sleep(toInteger(n) * BigInt(target.data.size));
		}
		const table = methodsOf(target);
		if (Object.hasOwn(table, name)) return (...given) => table[name](target, given, call);
		if (target instanceof Closure) {
			if (name === "call" || name === "doCall") return (...given) => target.call(given);
			if (name === "curry") return (...first) => new Closure((given) => target.call([...first, ...given]), target.arity - first.length);
			if (name === "setDelegate" || name === "setResolveStrategy") return (value) => setProperty(target, name === "setDelegate" ? "delegate" : "resolveStrategy", value).then(() => null);
		}
		if (target instanceof Map && target.get(name) instanceof Closure) return (...given) => target.get(name).call(given);
		if (Object.hasOwn(COMMON, name)) return (...given) => COMMON[name](target, given);
		return null;
	}

	async function invoke(target, name, given) {
		if (target === null) {
			if (name === "toString") return "null";
			if (name === "equals" || name === "is") return given[0] === null;
			if (["each", "eachWithIndex"].includes(name)) return null;
			if (["collect", "findAll"].includes(name)) return [];
			throw new Thrown("NullPointerException", `Cannot invoke method ${name}() on null object`);
		}
		const method = find(target, name);
		if (method) return use(name, method, given);
		const field = /^(get|set|is)(\p{Lu}.*)$/u.exec(name);
		if (name === "getAt") return element(target, given[0]);
		if (name === "putAt") return setElement(target, given[0], given[1]);
		if (field && target instanceof Obj && !(target instanceof Class) && target.members.propertyMissing) {
			const key = field[2][0].toLowerCase() + field[2].slice(1);
			if (field[1] === "set") return setProperty(target, key, given[0]);
		}
		if ((Array.isArray(target) || target instanceof Obj) && name === "call" && target.members?.call) return target.members.call(...given);
		throw unsupported(target instanceof Class ? target.name : target instanceof Package ? target.path : typeName(target), `${name}()`);
	}

	/** Runs a method; the wrong kind of argument is the script's mistake, not Kalem's. */
	async function use(name, method, given) {
		try {
			return (await method(...given)) ?? null;
		} catch (error) {
			if (error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError)
				throw new ScriptError("{name} does not take these arguments: {values}", {
					name: `${name}()`,
					values: given.map((each) => typeName(each)).join(", ") || "—",
				});
			throw error;
		}
	}

	async function element(target, key) {
		if (target === null) throw new Thrown("NullPointerException", "Cannot invoke method getAt() on null object");
		if (target instanceof Map) return target.get(key) ?? null;
		if (Array.isArray(target) || typeof target === "string") return at(target, key);
		if (target instanceof Set) return at([...target], key);
		if (target instanceof Obj) {
			if (target.members.getAt) return use("getAt", target.members.getAt, [key]);
			if (typeof key === "string") return property(target, key);
		}
		throw unsupported(typeName(target), "getAt()");
	}
	async function setElement(target, key, value) {
		if (target === null) throw new Thrown("NullPointerException", "Cannot invoke method putAt() on null object");
		if (target instanceof Map) target.set(key, value);
		else if (Array.isArray(target)) {
			const n = toIndex(key);
			const place = n < 0 ? n + target.length : n;
			if (place < 0 || place > target.length + 100_000) throw new Thrown("IndexOutOfBoundsException", `Index: ${n}, Size: ${target.length}`);
			while (target.length < place) target.push(null);
			target[place] = value;
		} else if (target instanceof Obj && target.members.putAt) await use("putAt", target.members.putAt, [key, value]);
		else await setProperty(target, toText(key), value);
		return value;
	}

	// --- Expressions ------------------------------------------------------------------------------

	async function lookUp(name, scope) {
		const holder = scope.holder(name);
		if (holder) return holder.get(name);
		if (Object.hasOwn(known, name)) return known[name];
		for (let each = scope; each !== null; each = each.parent)
			if (each.delegate !== null) {
				if (each.delegate instanceof Map ? each.delegate.has(name) : true) {
					try {
						return await property(each.delegate, name);
					} catch (error) {
						if (!(error instanceof ScriptError)) throw error;
					}
				}
			}
		if (Object.hasOwn(PRIMITIVES, name)) return new Class(name);
		if (PACKAGES.has(name)) return new Package(name);
		if (/^\p{Lu}[\p{L}\d]*\p{Ll}/u.test(name)) throw unsupported(null, name);
		throw new ScriptError("There is no variable named {name}", { name });
	}

	async function listOf(nodes, scope) {
		const out = [];
		for (const node of nodes) {
			if (node.k === "spread") out.push(...items(await evaluate(node.value, scope)));
			else out.push(await evaluate(node, scope));
		}
		return out;
	}
	const nameOf = async (node, scope) => (typeof node === "string" ? node : toText(await evaluate(node, scope)));

	async function binary(op, a, b) {
		switch (op) {
			case "+": {
				const out = plus(a, b);
				if (out !== undefined) return out;
				break;
			}
			case "-":
				if (typeof a === "string") return a.replace(toText(b), "");
				if (Array.isArray(a) || a instanceof Set) {
					const gone = Array.isArray(b) || b instanceof Set ? [...b] : [b];
					const kept = [...a].filter((each) => !gone.some((one) => equals(one, each)));
					return a instanceof Set ? new Set(kept) : kept;
				}
				break;
			case "*":
				if (typeof a === "string") return invoke(a, "multiply", [b]);
				if (Array.isArray(a)) return range(1n, b, false).flatMap(() => a);
				break;
			case "<<":
				if (typeof a === "string") return plus(a, toText(b));
				if (typeof a === "bigint" && typeof b === "bigint") return a << BigInt.asUintN(6, b);
				return invoke(a, "leftShift", [b]);
			case ">>":
			case ">>>":
				if (typeof a === "bigint" && typeof b === "bigint") return a >> BigInt.asUintN(6, b);
				break;
			case "&":
			case "|":
			case "^":
				if (typeof a === "bigint" && typeof b === "bigint") return op === "&" ? a & b : op === "|" ? a | b : a ^ b;
				return op === "&" ? truth(a) && truth(b) : op === "|" ? truth(a) || truth(b) : truth(a) !== truth(b);
			case "==":
				return equals(a, b);
			case "!=":
				return !equals(a, b);
			case "===":
				return a === b;
			case "!==":
				return a !== b;
			case "<=>":
				return BigInt(compare(a, b));
			case "<":
				return compare(a, b) < 0;
			case "<=":
				return compare(a, b) <= 0;
			case ">":
				return compare(a, b) > 0;
			case ">=":
				return compare(a, b) >= 0;
			case "=~":
				return matcher(pattern(b), toText(a));
			case "==~":
				return matchesWhole(toText(a), b);
			case "..":
			case "..<":
				return range(a, b, op === "..<");
			case "in":
			case "!in": {
				const has = b instanceof Map ? b.has(a) : b instanceof Class ? isA(a, b.name) : typeof b === "string" ? b.includes(toText(a)) : items(b).some((each) => equals(each, a));
				return has === (op === "in");
			}
		}
		if (["+", "-", "*", "/", "%", "**"].includes(op) && isNumber(a) && isNumber(b)) return arithmetic(op, a, b);
		const named = { "+": "plus", "-": "minus" }[op];
		if (a !== null && named) {
			const method = find(a, named);
			if (method) return use(named, method, [b]);
		}
		if (a === null) throw new Thrown("NullPointerException", `Cannot invoke “${op}” on null object`);
		throw new Thrown("MissingMethodException", `${typeName(a)} ${op} ${typeName(b)}`);
	}

	async function assign(target, value, scope) {
		if (target.k === "name") {
			const holder = scope.holder(target.name);
			if (holder) {
				holder.set(target.name, value);
				return;
			}
			for (let each = scope; each !== null; each = each.parent)
				if (each.delegate instanceof Obj) return setProperty(each.delegate, target.name, value);
			globals.values.set(target.name, value);
		} else if (target.k === "property") {
			const owner = await evaluate(target.target, scope);
			if (owner === null && target.safe) return;
			await setProperty(owner, await nameOf(target.name, scope), value);
		} else if (target.k === "index") await setElement(await evaluate(target.target, scope), await evaluate(target.key, scope), value);
		else {
			const values = items(value);
			for (const [index, each] of target.items.entries()) await assign(each, values[index] ?? null, scope);
		}
	}

	async function evaluate(node, scope) {
		if ((++steps & 1023) === 0) await rest();
		if (node.line) line = node.line;
		switch (node.k) {
			case "value":
				return node.value;
			case "group":
				return evaluate(node.value, scope);
			case "number":
				return numberOf(node);
			case "gstring": {
				let out = "";
				for (const part of node.parts) {
					if (typeof part === "string") out += part;
					else {
						const value = await evaluate(part, scope);
						out += toText(value instanceof Closure ? await value.call([]) : value);
					}
				}
				return out;
			}
			case "name":
				return lookUp(node.name, scope);
			case "list":
				return listOf(node.items, scope);
			case "map": {
				const out = new Map();
				for (const each of node.items) {
					if (each.k === "spread") for (const [key, value] of await evaluate(each.value, scope)) out.set(key, value);
					else out.set(await evaluate(each.key, scope), await evaluate(each.value, scope));
				}
				return out;
			}
			case "closure":
				return closureOf(node, scope);
			case "elvis": {
				const value = await evaluate(node.test, scope);
				return truth(value) ? value : evaluate(node.other, scope);
			}
			case "ternary":
				return evaluate(truth(await evaluate(node.test, scope)) ? node.then : node.other, scope);
			case "binary": {
				if (node.op === "&&") return truth(await evaluate(node.left, scope)) && truth(await evaluate(node.right, scope));
				if (node.op === "||") return truth(await evaluate(node.left, scope)) || truth(await evaluate(node.right, scope));
				const left = await evaluate(node.left, scope);
				return binary(node.op, left, await evaluate(node.right, scope));
			}
			case "unary": {
				const value = await evaluate(node.value, scope);
				if (node.op === "!") return !truth(value);
				if (node.op === "~") return typeof value === "bigint" ? ~value : pattern(value);
				if (node.op === "+") return value;
				if (!isNumber(value)) throw new Thrown("MissingMethodException", `-${typeName(value)}`);
				return typeof value === "number" ? -value : value instanceof Decimal ? new Decimal(-value.n, value.scale) : -value;
			}
			case "step": {
				const value = await evaluate(node.target, scope);
				const next = isNumber(value) ? arithmetic(node.op, value, 1n) : await invoke(value, node.op === "+" ? "next" : "previous", []);
				await assign(node.target, next, scope);
				return node.before ? next : value;
			}
			case "cast":
				return cast(await evaluate(node.value, scope), node.type);
			case "instanceof":
				return isA(await evaluate(node.value, scope), node.type) !== node.not;
			case "assign": {
				let value;
				if (node.op === "") value = await evaluate(node.value, scope);
				else {
					const before = await evaluate(node.target, scope);
					if (node.op === "?") {
						if (truth(before)) return before;
						value = await evaluate(node.value, scope);
					} else value = await binary(node.op, before, await evaluate(node.value, scope));
				}
				await assign(node.target, value, scope);
				return value;
			}
			case "property": {
				const target = await evaluate(node.target, scope);
				const name = await nameOf(node.name, scope);
				if (target === null && (node.safe || node.spread)) return null;
				if (!node.spread) return (await property(target, name)) ?? null;
				const out = [];
				for (const each of items(target)) out.push(each === null ? null : await property(each, name));
				return out;
			}
			case "reference": {
				const target = await evaluate(node.target, scope);
				const name = await nameOf(node.name, scope);
				if (node.target.k === "name" && node.target.name === "this" && methods.has(name))
					return new Closure((given) => callNamed(name, given, scope), 1);
				return new Closure((given) => invoke(target, name, given), 1);
			}
			case "index": {
				const target = await evaluate(node.target, scope);
				return (await element(target, await evaluate(node.key, scope))) ?? null;
			}
			case "call": {
				const given = await listOf(node.args, scope);
				line = node.line;
				return callNamed(node.name, given, scope);
			}
			case "invoke": {
				const target = await evaluate(node.target, scope);
				if (target === null && node.safe) return null;
				const name = await nameOf(node.name, scope);
				const given = await listOf(node.args, scope);
				line = node.line;
				if (!node.spread) return invoke(target, name, given);
				const out = [];
				for (const each of items(target)) out.push(each === null ? null : await invoke(each, name, given));
				return out;
			}
			case "new": {
				if (!Object.hasOwn(known, node.type) || !known[node.type].create) throw unsupported(null, node.type);
				return use(`new ${node.type}`, known[node.type].create, await listOf(node.args, scope));
			}
			case "newArray": {
				const size = toIndex(await evaluate(node.size, scope));
				return range(1n, BigInt(size), false).slice(0, size).map(() => PRIMITIVES[node.type] ?? null);
			}
		}
		throw new ScriptError("Unexpected “{token}”", { token: node.k });
	}

	async function callNamed(name, given, scope) {
		const holder = scope.holder(name);
		if (holder) {
			const value = holder.get(name);
			if (value instanceof Closure) return value.call(given);
			return invoke(value, "call", given);
		}
		if (methods.has(name)) {
			const all = methods.get(name);
			const method =
				all.find((each) => each.params.length === given.length) ??
				all.find((each) => each.params.length > given.length || each.params.at(-1)?.rest);
			if (!method) throw new ScriptError("{name} does not take these arguments: {values}", { name: `${name}()`, values: given.map(typeName).join(", ") || "—" });
			return enter(async () => {
				const inner = new Scope(globals);
				await bind(method.params, given, inner);
				const out = await block(method.body.body, inner);
				return out instanceof Signal ? out.value : out;
			});
		}
		for (let each = scope; each !== null; each = each.parent)
			if (each.delegate !== null) {
				const method = find(each.delegate, name);
				if (method) return use(name, method, given);
			}
		if (Object.hasOwn(functions, name)) return use(name, functions[name], given);
		throw new ScriptError("There is no method named {name}", { name: `${name}()` });
	}

	// --- Statements; each gives its value, or a Signal that leaves its block --------------------------

	async function block(list, scope) {
		let last = null;
		for (const node of list) {
			last = await execute(node, scope);
			if (last instanceof Signal) return last;
		}
		return last;
	}
	const body = (node, scope) => (node.k === "block" ? block(node.body, new Scope(scope)) : execute(node, scope));

	async function repeat(node, scope, test, after) {
		while (await test()) {
			if ((++steps & 1023) === 0) await rest();
			const out = await body(node.body, scope);
			if (out === BREAK) break;
			if (out instanceof Signal && out !== CONTINUE) return out;
			await after?.();
		}
		return null;
	}

	async function execute(node, scope) {
		if (node.line) line = node.line;
		switch (node.k) {
			case "block":
				return body(node, scope);
			case "expression":
				return evaluate(node.value, scope);
			case "declare": {
				let value = null;
				for (const each of node.items) {
					value = each.value === null ? (PRIMITIVES[each.type] ?? null) : await evaluate(each.value, scope);
					if (each.type) value = cast(value, each.type);
					scope.values.set(each.name, value);
				}
				return value;
			}
			case "declareMany": {
				const values = items(await evaluate(node.value, scope));
				for (const [index, each] of node.names.entries())
					scope.values.set(each.name, each.type ? cast(values[index] ?? null, each.type) : (values[index] ?? null));
				return null;
			}
			case "method":
				return null;
			case "if":
				if (truth(await evaluate(node.test, scope))) return body(node.then, scope);
				return node.other ? body(node.other, scope) : null;
			case "while":
				return repeat(node, scope, async () => truth(await evaluate(node.test, scope)));
			case "doWhile": {
				let first = true;
				return repeat(node, scope, async () => {
					if (!first) return truth(await evaluate(node.test, scope));
					first = false;
					return true;
				});
			}
			case "for": {
				const inner = new Scope(scope);
				for (const each of node.start) await execute(each, inner);
				return repeat(
					node,
					inner,
					async () => node.test === null || truth(await evaluate(node.test, inner)),
					async () => {
						for (const each of node.step) await evaluate(each, inner);
					},
				);
			}
			case "forIn": {
				const all = [...items(await evaluate(node.list, scope))];
				let index = 0;
				const inner = new Scope(scope);
				return repeat(node, inner, async () => {
					if (index >= all.length) return false;
					inner.values.clear();
					inner.values.set(node.variable, all[index++]);
					return true;
				});
			}
			case "switch": {
				const subject = await evaluate(node.subject, scope);
				let from = -1;
				for (const [index, each] of node.cases.entries())
					if (each.test !== null && (await fits(await evaluate(each.test, scope), subject))) {
						from = index;
						break;
					}
				if (from < 0) from = node.cases.findIndex((each) => each.test === null);
				if (from < 0) return null;
				const inner = new Scope(scope);
				let last = null;
				for (const each of node.cases.slice(from).flatMap((one) => one.body.body)) {
					const out = await execute(each, inner);
					if (out === BREAK) return last;
					if (out instanceof Signal) return out;
					last = out;
				}
				return last;
			}
			case "try": {
				let out;
				try {
					out = await body(node.body, scope);
				} catch (error) {
					if (!(error instanceof Thrown)) throw error;
					error.line ??= line;
					const caught = node.catches.find((each) => each.types.some((type) => isA(error, type)));
					if (!caught) throw error;
					const inner = new Scope(scope);
					inner.values.set(caught.variable, error);
					out = await body(caught.body, inner);
				} finally {
					if (node.last) {
						const last = await body(node.last, scope);
						if (last instanceof Signal) out = last;
					}
				}
				return out;
			}
			case "return":
				return new Signal("return", node.value === null ? null : await evaluate(node.value, scope));
			case "break":
				return BREAK;
			case "continue":
				return CONTINUE;
			case "throw": {
				const error = await evaluate(node.value, scope);
				if (error instanceof Thrown) error.line = node.line;
				throw error instanceof Thrown ? error : new ScriptError("Unexpected “{token}”", { token: "throw" });
			}
			case "assert": {
				if (truth(await evaluate(node.test, scope))) return null;
				const message = node.message ? toText(await evaluate(node.message, scope)) : `assert ${node.text}`;
				throw new Thrown("AssertionError", message, node.line);
			}
		}
		throw new ScriptError("Unexpected “{token}”", { token: node.k });
	}

	async function fits(test, value) {
		if (test instanceof Class) return isA(value, test.name);
		if (test instanceof Closure) return truth(await test.call([value]));
		if (test instanceof Obj && test.type === "Pattern") return matchesWhole(toText(value), test);
		if (Array.isArray(test) || test instanceof Set) return items(test).some((each) => equals(each, value));
		return equals(test, value);
	}

	for (const node of tree.body)
		if (node.k === "method") methods.set(node.name, [...(methods.get(node.name) ?? []), node]);
	globals.values.set("this", new Obj("Script", { getBinding: () => new Obj("Binding", { getVariables: () => globals.values }) }));
	try {
		const out = await block(tree.body, new Scope(globals));
		return out instanceof Signal ? out.value : out;
	} catch (error) {
		if (error instanceof RangeError) throw Object.assign(new ScriptError("The script calls itself too deep"), { line });
		if (error instanceof ScriptError || error instanceof Thrown) error.line ??= line;
		throw error;
	}
}

function numberOf(node) {
	node.parsed ??= (() => {
		const text = node.text;
		if (/^0x/i.test(text)) return BigInt(text.replace(/[lig]$/i, ""));
		if (/^[\d]+[lig]?$/i.test(text)) return BigInt(text.replace(/[lig]$/i, ""));
		if (/[df]$/i.test(text)) return toDouble(decimalOf(text.slice(0, -1)));
		return decimalOf(text.replace(/g$/i, ""));
	})();
	return node.parsed;
}
