/** Groovy, as the scripts of SoapUI's Groovy steps use it, read into a tree for groovy.js to run. */

export class ScriptError extends Error {
	constructor(text, values = {}, line = null) {
		super(Object.entries(values).reduce((out, [key, value]) => out.replaceAll(`{${key}}`, String(value)), text));
		this.text = text;
		this.values = values;
		this.line = line;
	}
}

const OPERATORS = [
	">>>=", "<=>", "**=", "...", "..<", "?.", "?:", "*.", ".&", "==~", "=~", "===", "!==", "==", "!=", "<=", ">=",
	"&&", "||", "++", "--", "+=", "-=", "*=", "/=", "%=", "<<=", ">>=", "?=", "->", "**", "<<", "..", "+", "-", "*",
	"/", "%", "=", "<", ">", "!", "~", "?", ":", ".", ",", ";", "(", ")", "[", "]", "{", "}", "&", "|", "^", "@",
].sort((a, b) => b.length - a.length);

const ESCAPES = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", s: " " };
const START = /[\p{L}_$]/u;
const PART = /[\p{L}\p{N}_$]/u;

export function lex(source) {
	let at = 0;
	let line = 1;
	const fail = (text, values) => {
		throw new ScriptError(text, values, line);
	};

	function string(quote, { escapes = true, holes = true }) {
		const parts = [];
		let text = "";
		const started = line;
		const slashy = quote === "/" || quote === "/$";
		while (true) {
			if (at >= source.length) {
				line = started;
				fail("A string is not closed");
			}
			if (source.startsWith(quote, at)) {
				at += quote.length;
				break;
			}
			const char = source[at];
			if (char === "\n") {
				if (quote.length === 1 && !slashy) fail("A string is not closed");
				line += 1;
			}
			if (quote === "/$" && char === "$" && (source[at + 1] === "$" || source[at + 1] === "/")) {
				text += source[at + 1];
				at += 2;
			} else if (char === "\\" && quote === "/" && source[at + 1] === "/") {
				text += "/";
				at += 2;
			} else if (char === "\\" && escapes) {
				const next = source[at + 1];
				if (next === "u") {
					text += String.fromCharCode(Number.parseInt(source.slice(at + 2, at + 6), 16));
					at += 6;
				} else {
					if (next === "\n") line += 1;
					else text += ESCAPES[next] ?? next;
					at += 2;
				}
			} else if (char === "$" && holes && source[at + 1] === "{") {
				at += 2;
				parts.push(text, tokens(true));
				text = "";
			} else if (char === "$" && holes && /[\p{L}_]/u.test(source[at + 1] ?? "")) {
				const match = /^\$([\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)*)/u.exec(source.slice(at, at + 300));
				const names = match[1].split(".");
				const inner = names.flatMap((name, index) => [
					...(index > 0 ? [{ type: "op", value: ".", line }] : []),
					{ type: "name", value: name, line },
				]);
				inner.push({ type: "end", line });
				parts.push(text, inner);
				text = "";
				at += match[0].length;
			} else {
				text += char;
				at += 1;
			}
		}
		parts.push(text);
		return parts.length === 1 ? { type: "string", value: text } : { type: "gstring", parts };
	}

	/** To the end, or to the brace that closes a string's `${`. */
	function tokens(inString = false) {
		const out = [];
		let nl = false;
		let depth = 0;
		const push = (token, from) => {
			out.push({ line: from, ...token, nl });
			nl = false;
		};
		while (at < source.length) {
			const char = source[at];
			if (char === "\n") {
				nl = true;
				line += 1;
				at += 1;
				continue;
			}
			if (/\s/.test(char) || char === "\uFEFF") {
				at += 1;
				continue;
			}
			if (char === "\\" && /^\\\r?\n/.test(source.slice(at, at + 3))) {
				at = source.indexOf("\n", at) + 1;
				line += 1;
				continue;
			}
			if (source.startsWith("//", at) || (at === 0 && source.startsWith("#!"))) {
				while (at < source.length && source[at] !== "\n") at += 1;
				continue;
			}
			if (source.startsWith("/*", at)) {
				const end = source.indexOf("*/", at + 2);
				const stop = end < 0 ? source.length : end + 2;
				for (; at < stop; at++) if (source[at] === "\n") line += 1;
				continue;
			}
			const from = line;
			if (source.startsWith("'''", at) || source.startsWith('"""', at)) {
				const quote = source.slice(at, at + 3);
				at += 3;
				push(string(quote, { holes: quote[0] === '"' }), from);
				continue;
			}
			if (char === "'" || char === '"') {
				at += 1;
				push(string(char, { holes: char === '"' }), from);
				continue;
			}
			const last = out.at(-1);
			const afterValue =
				last &&
				(["number", "string", "gstring"].includes(last.type) ||
					(last.type === "name" && !["return", "in", "case", "assert", "else", "throw"].includes(last.value)) ||
					(last.type === "op" && [")", "]", "}", "++", "--"].includes(last.value)));
			if (source.startsWith("$/", at) && !afterValue) {
				at += 2;
				push(string("/$", { escapes: false }), from);
				continue;
			}
			if (char === "/" && !afterValue) {
				at += 1;
				push(string("/", { escapes: false }), from);
				continue;
			}
			const number =
				/^(?:0[xX][\da-fA-F_]+[lLiIgG]?|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?[lLiIgGdDfF]?)/.exec(
					source.slice(at, at + 200),
				);
			if (number) {
				at += number[0].length;
				push({ type: "number", value: number[0].replaceAll("_", "") }, from);
				continue;
			}
			if (START.test(char)) {
				let end = at + 1;
				while (end < source.length && PART.test(source[end])) end += 1;
				push({ type: "name", value: source.slice(at, end) }, from);
				at = end;
				continue;
			}
			const operator = OPERATORS.find((each) => source.startsWith(each, at));
			if (!operator) fail("Unexpected “{token}”", { token: char });
			at += operator.length;
			if (operator === "{") depth += 1;
			if (operator === "}") {
				if (inString && depth === 0) {
					push({ type: "end" }, from);
					return out;
				}
				depth -= 1;
			}
			push({ type: "op", value: operator }, from);
		}
		if (inString) fail("A string is not closed");
		push({ type: "end" }, line);
		return out;
	}
	return tokens();
}

const PRIMITIVES = new Set(["int", "long", "short", "byte", "char", "double", "float", "boolean", "void"]);
const MODIFIERS = new Set(["def", "final", "var", "static", "private", "public", "protected"]);
const RESERVED = new Set([
	"if", "else", "for", "while", "do", "switch", "case", "default", "try", "catch", "finally", "throw", "return",
	"break", "continue", "assert", "new", "in", "instanceof", "as", "import", "package", "class", "interface", "enum",
	"trait", "def", "null", "true", "false",
]);
const ASSIGN = new Set(["=", "+=", "-=", "*=", "/=", "%=", "**=", "<<=", ">>=", ">>>=", "?="]);
const LEVELS = [
	["||"],
	["&&"],
	["|"],
	["^"],
	["&"],
	["=~", "==~"],
	["==", "!=", "<=>", "===", "!=="],
	["<", "<=", ">", ">=", "in", "instanceof", "as", "!in", "!instanceof"],
	["<<", ">>", ">>>", "..", "..<"],
	["+", "-"],
	["*", "/", "%"],
];
const LEADS_A_LINE = new Set(["&&", "||"]);

export function parse(source) {
	return parseTokens(lex(source), false);
}

function parseTokens(tokens, single) {
	let at = 0;
	/** Above zero inside ( ) and [ ], where a new line does not end anything. */
	let nested = single ? 1 : 0;
	const peek = (ahead = 0) => tokens[Math.min(at + ahead, tokens.length - 1)];
	const fail = (token = peek()) => {
		if (token.type === "end") throw new ScriptError("The script ends too early", {}, token.line);
		throw new ScriptError("Unexpected “{token}”", { token: token.value ?? "…" }, token.line);
	};
	const is = (value, ahead = 0) => {
		const token = peek(ahead);
		return (token.type === "op" || token.type === "name") && token.value === value;
	};
	const take = (value) => (is(value) ? tokens[at++] : null);
	const expect = (value) => take(value) ?? fail();
	const broken = (ahead = 0) => nested === 0 && peek(ahead).nl;
	const name = () => (peek().type === "name" ? tokens[at++].value : fail());
	const within = (level, read) => {
		const before = nested;
		nested = level;
		try {
			return read();
		} finally {
			nested = before;
		}
	};

	/** A type's name, or null with nothing taken. */
	function type() {
		const from = at;
		if (peek().type !== "name" || (RESERVED.has(peek().value) && !PRIMITIVES.has(peek().value))) return null;
		let full = tokens[at++].value;
		while (is(".") && peek(1).type === "name") {
			at += 1;
			full += `.${tokens[at++].value}`;
		}
		const last = full.split(".").at(-1);
		if (!PRIMITIVES.has(last) && !/^\p{Lu}/u.test(last)) {
			at = from;
			return null;
		}
		if (is("<")) {
			const start = at;
			let depth = 0;
			do {
				const token = tokens[at++];
				if (token.value === "<") depth += 1;
				else if (token.value === ">") depth -= 1;
				else if (token.type !== "name" && ![",", ".", "?", "[", "]"].includes(token.value)) {
					at = start;
					return last;
				}
			} while (depth > 0);
		}
		let array = "";
		while (is("[") && is("]", 1)) {
			at += 2;
			array += "[]";
		}
		return last + array;
	}

	function block() {
		expect("{");
		const body = within(0, () => statements("}"));
		expect("}");
		return { k: "block", body };
	}

	function statements(...ends) {
		const out = [];
		while (true) {
			while (take(";"));
			if (peek().type === "end" || ends.some((each) => is(each))) return out;
			const before = out.length > 0;
			if (before && !peek().nl && tokens[at - 1].value !== ";" && tokens[at - 1].value !== "}") fail();
			const next = statement();
			if (next) out.push(next);
		}
	}

	const bodyOf = () => (is("{") ? block() : (statement() ?? { k: "block", body: [] }));

	function parameters(end) {
		const out = [];
		within(1, () => {
			while (!is(end)) {
				while (MODIFIERS.has(peek().value)) at += 1;
				const from = at;
				let typed = type();
				if (typed !== null && peek().type !== "name" && !is("...")) {
					at = from;
					typed = null;
				}
				const rest = Boolean(take("..."));
				const param = { name: name(), type: typed, rest };
				if (take("=")) param.value = expression();
				out.push(param);
				if (!take(",")) break;
			}
		});
		expect(end);
		return out;
	}

	function closure() {
		const { line } = expect("{");
		return within(0, () => {
			const from = at;
			let params = null;
			if (take("->")) params = [];
			else if (peek().type === "name" && hasArrow()) params = parameters("->");
			else at = from;
			const body = { k: "block", body: statements("}") };
			expect("}");
			return { k: "closure", params, body, line };
		});
	}
	function hasArrow() {
		for (let i = at, depth = 0; i < tokens.length; i++) {
			const token = tokens[i];
			if (token.type === "op") {
				if (token.value === "->" && depth === 0) return true;
				if (["(", "["].includes(token.value)) depth += 1;
				else if ([")", "]"].includes(token.value)) depth -= 1;
				else if (["{", "}", ";"].includes(token.value)) return false;
			}
		}
		return false;
	}

	/** `def x = 1`, `String x`, `def (a, b) = …` or a method; null with nothing taken when it is none. */
	function declaration() {
		const from = at;
		const { line } = peek();
		let modified = false;
		while (peek().type === "name" && MODIFIERS.has(peek().value) && !is(".", 1) && !is("=", 1)) {
			at += 1;
			modified = true;
		}
		if (modified && is("(")) {
			at += 1;
			const names = parameters(")");
			expect("=");
			return { k: "declareMany", names, value: expression(), line };
		}
		const typeAt = at;
		let typed = type();
		if (typed !== null && (peek().type !== "name" || peek().nl || RESERVED.has(peek().value))) {
			at = typeAt;
			typed = null;
		}
		if ((!modified && typed === null) || peek().type !== "name" || RESERVED.has(peek().value)) {
			at = from;
			return null;
		}
		const first = name();
		if (is("(") && !peek().nl) {
			at += 1;
			const params = parameters(")");
			if (take("throws")) do type(); while (take(","));
			return { k: "method", name: first, params, body: block(), line };
		}
		const items = [];
		let next = first;
		while (true) {
			items.push({ name: next, type: typed, value: take("=") ? expression() : null });
			if (!take(",")) break;
			next = name();
		}
		return { k: "declare", items, line };
	}

	function statement() {
		const token = peek();
		const { line } = token;
		if (is("{")) return block();
		if (is("@")) {
			at += 1;
			name();
			while (take(".")) name();
			if (is("(") && !peek().nl) within(1, () => (expect("("), args(")")));
			return statement();
		}
		if (token.type === "name" && !is(".", 1)) {
			switch (token.value) {
				case "import":
				case "package":
					at += 1;
					while (peek().type !== "end" && !peek().nl && !is(";")) at += 1;
					return null;
				case "class":
				case "interface":
				case "enum":
				case "trait":
					throw new ScriptError("Kalem does not run classes defined in a script", {}, line);
				case "if": {
					at += 1;
					const test = condition();
					const then = bodyOf();
					const from = at;
					while (take(";"));
					if (take("else")) return { k: "if", test, then, other: bodyOf(), line };
					at = from;
					return { k: "if", test, then, other: null, line };
				}
				case "while":
					at += 1;
					return { k: "while", test: condition(), body: bodyOf(), line };
				case "do": {
					at += 1;
					const body = block();
					expect("while");
					return { k: "doWhile", body, test: condition(), line };
				}
				case "for":
					return loop();
				case "switch":
					return choice();
				case "try":
					return attempt();
				case "return": {
					at += 1;
					const bare = peek().nl || is(";") || is("}") || peek().type === "end";
					return { k: "return", value: bare ? null : expression(), line };
				}
				case "throw":
					at += 1;
					return { k: "throw", value: expression(), line };
				case "break":
				case "continue":
					at += 1;
					return { k: token.value, line };
				case "assert": {
					at += 1;
					const from = at;
					const test = expression();
					const text = sourceOf(from, at);
					return { k: "assert", test, text, message: take(":") || take(",") ? expression() : null, line };
				}
			}
		}
		const declared = declaration();
		if (declared) return declared;
		return { k: "expression", value: command(expression()), line };
	}

	const sourceOf = (from, to) =>
		tokens
			.slice(from, to)
			.map((each) =>
				each.type === "string" ? `'${each.value}'` : each.type === "gstring" ? '"…"' : each.value,
			)
			.join(" ")
			.replace(/ ?(\?\.|\*\.|\.) ?/g, "$1")
			.replace(/ ([([)\],])/g, "$1")
			.replace(/([([]) /g, "$1");

	function condition() {
		expect("(");
		const test = within(1, expression);
		expect(")");
		return test;
	}

	function loop() {
		const { line } = expect("for");
		expect("(");
		const head = within(1, () => {
			const from = at;
			while (MODIFIERS.has(peek().value)) at += 1;
			const typeAt = at;
			if (type() === null || peek().type !== "name" || is("in")) at = typeAt;
			if (peek().type === "name" && (is("in", 1) || is(":", 1))) {
				const variable = name();
				at += 1;
				return { variable, list: expression() };
			}
			at = from;
			const start = [];
			while (!is(";")) {
				start.push(declaration() ?? { k: "expression", value: expression() });
				if (!take(",")) break;
			}
			expect(";");
			const test = is(";") ? null : expression();
			expect(";");
			const step = [];
			while (!is(")")) {
				step.push(expression());
				if (!take(",")) break;
			}
			return { start, test, step };
		});
		expect(")");
		return { k: head.variable ? "forIn" : "for", ...head, body: bodyOf(), line };
	}

	function choice() {
		const { line } = expect("switch");
		const subject = condition();
		expect("{");
		const cases = [];
		within(0, () => {
			while (!is("}")) {
				let test = null;
				if (take("case")) test = expression();
				else expect("default");
				expect(":");
				cases.push({ test, body: { k: "block", body: statements("case", "default", "}") } });
			}
		});
		expect("}");
		return { k: "switch", subject, cases, line };
	}

	function attempt() {
		const { line } = expect("try");
		if (is("(")) throw new ScriptError("Unexpected “{token}”", { token: "(" }, line);
		const body = block();
		const catches = [];
		while (take("catch")) {
			expect("(");
			const types = [];
			let variable = null;
			within(1, () => {
				while (MODIFIERS.has(peek().value)) at += 1;
				do {
					const typed = type();
					if (typed) types.push(typed);
				} while (take("|"));
				variable = name();
			});
			expect(")");
			catches.push({ types: types.length ? types : ["Exception"], variable, body: block() });
		}
		return { k: "try", body, catches, last: take("finally") ? block() : null, line };
	}

	/** `log.info "text"`: a call with no parentheses. */
	function command(target) {
		if (target.k !== "name" && target.k !== "property") return target;
		const token = peek();
		if (token.nl || token.type === "end" || nested > 0) return target;
		const starts =
			["string", "gstring", "number"].includes(token.type) ||
			(token.type === "name" && (!RESERVED.has(token.value) || ["new", "null", "true", "false"].includes(token.value)));
		return starts ? callOf(target, args(null), token.line) : target;
	}

	const callOf = (target, list, line) =>
		target.k === "name"
			? { k: "call", name: target.name, args: list, line }
			: target.k === "property"
				? { k: "invoke", target: target.target, name: target.name, safe: target.safe, spread: target.spread, args: list, line }
				: { k: "invoke", target, name: "call", args: list, line };

	/** A call's arguments; the named ones make a map, first. */
	function args(end) {
		const out = [];
		const named = [];
		while (end === null || !is(end)) {
			if (take("*")) out.push({ k: "spread", value: expression() });
			else {
				const value = expression();
				if (take(":")) named.push({ key: keyOf(value), value: expression() });
				else out.push(value);
			}
			if (!take(",")) break;
		}
		if (end !== null) expect(end);
		return named.length > 0 ? [{ k: "map", items: named }, ...out] : out;
	}
	const keyOf = (node) => (node.k === "name" ? { k: "value", value: node.name } : node);

	function expression() {
		const left = ternary();
		const token = peek();
		if (token.type === "op" && ASSIGN.has(token.value) && !broken()) {
			if (!["name", "property", "index", "list"].includes(left.k)) fail();
			at += 1;
			return { k: "assign", op: token.value.slice(0, -1), target: left, value: expression(), line: token.line };
		}
		return left;
	}

	function ternary() {
		const test = binary(0);
		const { line } = peek();
		if (take("?:")) return { k: "elvis", test, other: ternary(), line };
		if (take("?")) {
			const then = within(1, expression);
			expect(":");
			return { k: "ternary", test, then, other: ternary(), line };
		}
		return test;
	}

	function binary(level) {
		if (level === LEVELS.length) return unary();
		let left = binary(level + 1);
		while (true) {
			const token = peek();
			let op = token.value;
			if (token.type !== "op" && token.type !== "name") return left;
			let length = 1;
			if (op === "!" && (is("in", 1) || is("instanceof", 1))) {
				op += peek(1).value;
				length = 2;
			} else if (op === ">" && is(">", 1)) {
				length = is(">", 2) ? 3 : 2;
				op = ">".repeat(length);
			}
			if (!LEVELS[level].includes(op) || (broken() && !LEADS_A_LINE.has(op))) return left;
			at += length;
			if (["as", "instanceof", "!instanceof"].includes(op))
				left = { k: op === "as" ? "cast" : "instanceof", not: op[0] === "!", value: left, type: type() ?? fail(), line: token.line };
			else left = { k: "binary", op, left, right: binary(level + 1), line: token.line };
		}
	}

	function unary() {
		const token = peek();
		if (token.type === "op") {
			if (["!", "-", "+", "~"].includes(token.value)) {
				at += 1;
				return { k: "unary", op: token.value, value: unary(), line: token.line };
			}
			if (token.value === "++" || token.value === "--") {
				at += 1;
				return { k: "step", op: token.value[0], target: unary(), before: true, line: token.line };
			}
			if (token.value === "(") {
				const from = at;
				at += 1;
				const typed = type();
				if (typed !== null && take(")")) {
					const next = peek();
					const operand =
						["number", "string", "gstring"].includes(next.type) ||
						(next.type === "name" && (!RESERVED.has(next.value) || next.value === "new")) ||
						(next.type === "op" && (next.value === "(" || next.value === "[" || (PRIMITIVES.has(typed) && next.value === "-")));
					if (operand && !broken()) return { k: "cast", value: unary(), type: typed, line: token.line };
				}
				at = from;
			}
		}
		const base = postfix(primary());
		if (is("**") && !broken()) {
			const { line } = tokens[at++];
			return { k: "binary", op: "**", left: base, right: unary(), line };
		}
		return base;
	}

	function postfix(start) {
		let node = start;
		while (true) {
			const token = peek();
			if (token.type !== "op") return node;
			const { line } = token;
			if ([".", "?.", "*.", ".&"].includes(token.value)) {
				at += 1;
				const attribute = take("@") ? "@" : "";
				const next = peek();
				let key;
				if (next.type === "name" || next.type === "string") key = { k: "value", value: attribute + tokens[at++].value };
				else if (next.type === "gstring") key = primary();
				else if (is("(")) key = primary();
				else if (take("*")) key = { k: "value", value: "*" };
				else fail();
				node =
					token.value === ".&"
						? { k: "reference", target: node, name: key, line }
						: { k: "property", target: node, name: key, safe: token.value === "?.", spread: token.value === "*.", line };
				continue;
			}
			if (broken()) return node;
			if (token.value === "(") {
				at += 1;
				const list = within(1, () => args(")"));
				node = callOf(node, list, line);
				while (is("{") && !broken()) node.args.push(closure());
				continue;
			}
			if (token.value === "[") {
				at += 1;
				const keys = within(1, () => {
					const out = args("]");
					return out;
				});
				node = { k: "index", target: node, key: keys.length === 1 ? keys[0] : { k: "list", items: keys }, line };
				continue;
			}
			if (token.value === "{" && (node.k === "name" || node.k === "property")) {
				node = callOf(node, [closure()], line);
				continue;
			}
			if (token.value === "++" || token.value === "--") {
				at += 1;
				node = { k: "step", op: token.value[0], target: node, before: false, line };
				continue;
			}
			return node;
		}
	}

	function primary() {
		const token = peek();
		const { line } = token;
		if (token.type === "string") {
			at += 1;
			return { k: "value", value: token.value };
		}
		if (token.type === "gstring") {
			at += 1;
			return {
				k: "gstring",
				parts: token.parts.map((part) => (typeof part === "string" ? part : parseTokens(part, true))),
				line,
			};
		}
		if (token.type === "number") {
			at += 1;
			return { k: "number", text: token.value };
		}
		if (token.type === "name") {
			if (token.value === "new") return creation();
			at += 1;
			if (token.value === "true" || token.value === "false") return { k: "value", value: token.value === "true" };
			if (token.value === "null") return { k: "value", value: null };
			if (RESERVED.has(token.value)) fail(token);
			return { k: "name", name: token.value, line };
		}
		if (is("(")) {
			at += 1;
			const value = within(1, expression);
			expect(")");
			return { k: "group", value };
		}
		if (is("{")) return closure();
		if (is("[")) {
			at += 1;
			return within(1, () => {
				if (is(":") && is("]", 1)) {
					at += 2;
					return { k: "map", items: [] };
				}
				const items = [];
				let map = false;
				while (!is("]")) {
					if (take("*")) {
						items.push({ k: "spread", value: expression() });
					} else {
						const value = expression();
						if (take(":")) {
							map = true;
							items.push({ key: keyOf(value), value: expression() });
						} else items.push(value);
					}
					if (!take(",")) break;
				}
				expect("]");
				return { k: map ? "map" : "list", items, line };
			});
		}
		return fail();
	}

	function creation() {
		const { line } = expect("new");
		const typed = type() ?? fail();
		if (is("[")) {
			at += 1;
			const size = within(1, expression);
			expect("]");
			return { k: "newArray", type: typed, size, line };
		}
		if (typed.endsWith("[]")) {
			expect("{");
			const items = within(1, () => args("}"));
			return { k: "list", items, line };
		}
		const list = take("(") ? within(1, () => args(")")) : [];
		if (is("{") && !broken()) throw new ScriptError("Kalem does not run classes defined in a script", {}, line);
		return { k: "new", type: typed, args: list, line };
	}

	if (single) {
		const value = expression();
		if (peek().type !== "end") fail();
		return value;
	}
	const body = statements();
	if (peek().type !== "end") fail();
	return { k: "block", body };
}

/** Every node of a tree, for what a script uses to be looked over before it runs. */
export function* nodesOf(node) {
	if (Array.isArray(node)) for (const each of node) yield* nodesOf(each);
	else if (node !== null && typeof node === "object") {
		if (node.k) yield node;
		for (const value of Object.values(node)) if (value !== null && typeof value === "object") yield* nodesOf(value);
	}
}
