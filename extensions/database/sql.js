/** SQL as text: a script split into statements, the one at the cursor, and whether one only reads. */

const BLOCK_START = /^\s*(?:create\s+(?:or\s+replace\s+)?(?:editionable\s+|noneditionable\s+)?(?:procedure|function|trigger|package|type\s+body)|declare|begin)\b/i;

/**
 * Statements with where they are: `[{ text, start, end }]`. `;` ends one, outside quotes and
 * comments; an Oracle block (BEGIN…, CREATE PROCEDURE…) ends at a line with only `/`, as in SQL*Plus.
 */
export function splitStatements(script) {
	const out = [];
	let start = 0;
	let at = 0;
	const length = script.length;
	const push = (end, next) => {
		const raw = script.slice(start, end);
		const lead = raw.length - raw.trimStart().length;
		const text = raw.trim();
		if (text !== "" && !/^(?:--[^\n]*\n?\s*|\/\*[\s\S]*?\*\/\s*)+$/.test(`${text}\n`))
			out.push({ text, start: start + lead, end: start + lead + text.length });
		start = next;
	};
	const inBlock = () => BLOCK_START.test(stripComments(script.slice(start, Math.min(at, start + 2000))));
	while (at < length) {
		const c = script[at];
		const next = script[at + 1];
		if (c === "-" && next === "-") {
			const end = script.indexOf("\n", at);
			at = end === -1 ? length : end;
		} else if (c === "/" && next === "*") {
			const end = script.indexOf("*/", at + 2);
			at = end === -1 ? length : end + 2;
		} else if (c === "'" || c === '"' || c === "`") {
			at++;
			while (at < length) {
				if (script[at] === c) {
					if (script[at + 1] === c) at += 2;
					else break;
				} else if (script[at] === "\\" && c !== '"') at += 2;
				else at++;
			}
			at++;
		} else if (c === "$") {
			const tag = /^\$[A-Za-z_]*\$/.exec(script.slice(at, at + 40));
			if (tag) {
				const end = script.indexOf(tag[0], at + tag[0].length);
				at = end === -1 ? length : end + tag[0].length;
			} else at++;
		} else if (c === "/" && lineIsOnly(script, at)) {
			push(at, at + 1);
			at++;
		} else if (c === ";" && !inBlock()) {
			push(at, at + 1);
			at++;
		} else at++;
	}
	push(length, length);
	return out;
}

function lineIsOnly(script, at) {
	const before = script.lastIndexOf("\n", at - 1);
	const after = script.indexOf("\n", at);
	return script.slice(before + 1, after === -1 ? script.length : after).trim() === "/";
}

export function stripComments(sql) {
	return sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, " ");
}

/** The statement the cursor is in or just after; the selection when there is one. */
export function statementAt(script, selectionStart, selectionEnd = selectionStart) {
	if (selectionEnd > selectionStart) {
		const text = script.slice(selectionStart, selectionEnd).trim();
		return text === "" ? null : { text: text.replace(/;\s*$/, ""), start: selectionStart, end: selectionEnd };
	}
	const statements = splitStatements(script);
	if (statements.length === 0) return null;
	const inside = statements.find((each) => selectionStart >= each.start && selectionStart <= each.end + 1);
	if (inside) return inside;
	const before = statements.filter((each) => each.end <= selectionStart).at(-1);
	return before ?? statements[0];
}

const READ = new Set(["select", "show", "describe", "desc", "explain", "values", "table", "pragma", "help", "list"]);
const WRITE_WORDS = /\b(?:insert|update|delete|merge|upsert|replace|create|alter|drop|truncate|grant|revoke|call|exec|execute|lock|copy|into)\b/i;

const firstWords = (sql) =>
	stripComments(sql)
		.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"/g, "''")
		.trim()
		.toLowerCase();

/** Whether a statement only reads: SELECT, WITH … SELECT, SHOW, DESCRIBE, EXPLAIN (not ANALYZE)… */
export function isReadOnly(sql) {
	const text = firstWords(sql).replace(/^\(+\s*/, "");
	const word = /^[a-z]+/.exec(text)?.[0] ?? "";
	if (word === "with") return !WRITE_WORDS.test(text);
	if (word === "explain") return !/^explain\s+(?:\([^)]*analy[sz]e|analy[sz]e)/.test(text) && isReadOnly(text.replace(/^explain\s+(?:plan\s+for\s+|\([^)]*\)\s*|verbose\s+|format\s*=?\s*\w+\s+)*/, ""));
	if (word === "select") return !/\binto\s+(?!@)[a-z_"]/.test(text.replace(/\bfrom[\s\S]*$/, "")) && !/\bfor\s+update\b/.test(text);
	return READ.has(word);
}

/** A name quoted when it needs it. */
export function quoteName(name, quote = '"') {
	if (/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) return name;
	const q = quote && quote.trim() !== "" ? quote.trim() : '"';
	return `${q}${name.replaceAll(q, q + q)}${q}`;
}

/** A value as SQL text, for INSERT statements. */
export function sqlLiteral(value) {
	if (value === null || value === undefined) return "NULL";
	if (typeof value === "number") return String(value);
	if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
	if (typeof value === "object" && "n" in value) return value.n;
	if (typeof value === "object" && "hex" in value) return `X'${value.hex}'`;
	return `'${String(value).replaceAll("'", "''")}'`;
}
