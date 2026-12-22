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
const WRITE_WORDS = /\b(?:(?:insert|replace|truncate)\b(?!\s*\()|(?:update|delete|merge|upsert|create|alter|drop|grant|revoke|call|exec|execute|lock|copy|into)\b)/;
/** A second statement in the same text: SQL Server needs no `;` between them. */
const FOLLOWED_BY_WRITE = /\b(?:delete\s+(?:from|top)|update\s+[^\s,;()]+\s+set|(?:drop|alter|create|truncate)\s+(?:table|view|index|schema|database|user|role|sequence|procedure|function|trigger)|exec(?:ute)?\s+[a-z_[])/;
const WRITE_FUNCTIONS = /\b(?:setval|nextval|pg_(?:terminate|cancel)_backend|pg_reload_conf|pg_switch_wal|pg_write_\w+|lo_(?:create|import|export|unlink|put|from_bytea)|dblink_exec)\s*\(/;
const PRAGMA = /^pragma\s+(?:\w+\.)?(?:(?:table_info|table_xinfo|table_list|index_list|index_info|index_xinfo|foreign_key_list|foreign_key_check|integrity_check|quick_check)\s*(?:\([^)]*\))?|(?!optimize|incremental_vacuum|wal_checkpoint|shrink_memory)\w+)$/;

/** How databases read quotes and comments; what is text in one can be a statement in another. */
const DIALECTS = [{}, { dollar: true }, { dollar: true, backslash: true }, { backslash: true, mysql: true }];

/** The statements in a text, lower case, with comments left out and quoted parts emptied. */
function bareStatements(sql, { dollar = false, backslash = false, mysql = false }) {
	let out = "";
	let at = 0;
	const skipTo = (mark, from) => {
		const end = sql.indexOf(mark, from);
		return end === -1 ? sql.length : end + mark.length;
	};
	while (at < sql.length) {
		const rest = sql.slice(at, at + 64);
		const tag = dollar ? /^\$(?:[A-Za-z_]\w*)?\$/.exec(rest)?.[0] : undefined;
		if (mysql ? /^(?:--(?:\s|$)|#)/.test(rest) : rest.startsWith("--")) {
			at = skipTo("\n", at);
			out += " ";
		} else if (rest.startsWith("/*") && !/^\/\*M?!/.test(rest)) {
			at = skipTo("*/", at + 2);
			out += " ";
		} else if (tag) {
			at = skipTo(tag, at + tag.length);
			out += "''";
		} else if (/^['"`]/.test(rest)) {
			const quote = sql[at++];
			while (at < sql.length && (sql[at] !== quote || sql[at + 1] === quote)) at += sql[at] === quote || (backslash && sql[at] === "\\") ? 2 : 1;
			at++;
			out += "''";
		} else out += sql[at++];
	}
	return out
		.toLowerCase()
		.split(";")
		.map((each) => each.trim())
		.filter((each) => each !== "");
}

function onlyReads(statement) {
	const text = statement.replace(/^[(\s]+/, "");
	const word = /^[a-z]+/.exec(text)?.[0] ?? "";
	if (!READ.has(word) && word !== "with") return false;
	if (word === "explain") return !/^explain\s+(?:\([^)]*analy[sz]e|analy[sz]e)/.test(text) && onlyReads(text.replace(/^explain\s+(?:plan\s+for\s+|\([^)]*\)\s*|verbose\s+|format\s*=?\s*\w+\s+)*/, ""));
	if (FOLLOWED_BY_WRITE.test(text) || WRITE_FUNCTIONS.test(text)) return false;
	if (word === "with") return !WRITE_WORDS.test(text);
	if (word === "select") return !/\binto\s+(?!@)/.test(text) && !/\bfor\s+(?:no\s+key\s+)?update\b/.test(text);
	if (word === "pragma") return PRAGMA.test(text);
	return true;
}

/** Whether every statement in a text only reads: SELECT, WITH … SELECT, SHOW, DESCRIBE, EXPLAIN (not ANALYZE)… */
export function isReadOnly(sql) {
	return DIALECTS.every((dialect) => {
		const statements = bareStatements(sql, dialect);
		return statements.length > 0 && statements.every(onlyReads);
	});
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
