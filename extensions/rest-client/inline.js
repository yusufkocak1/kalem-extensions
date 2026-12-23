/** `{{…}}` and `${…}` in a request: properties, steps' values, and `${=…}`, a Groovy expression as in SoapUI. */

const PROPERTY = /^\$\{(?:#(TestCase|TestSuite|Project|Env)#|([^}#$=]+)#)?([^}]+)\}$/;
const VARIABLE = /^\{\{\s*([\w.-]+)\s*\}\}$/;
const ANY = /\$\{[^}]+\}|\{\{\s*[\w.-]+\s*\}\}/g;
const MAX_DEPTH = 5;
/** Between `$` and `{` of a text a service gave, so that it is not run as a script. */
const GUARD = "\uE000";

export const guard = (text) => text.replaceAll("${=", `$${GUARD}{=`);
const unguard = (text) => text.replaceAll(`$${GUARD}{=`, "${=");

/** A property's value as it is written, and whether it may have `${…}` of its own; null when unknown. */
function lookUp(token, scope) {
	const variable = VARIABLE.exec(token);
	const [, level, step, name] = variable ? [null, undefined, undefined, variable[1]] : (PROPERTY.exec(token) ?? []);
	if (name === undefined || name.startsWith("=")) return null;
	if (step !== undefined) {
		const value = scope.step?.(step.trim(), name.trim());
		return value === undefined ? null : { value, own: false };
	}
	const from = {
		TestSuite: [scope.suite],
		Project: [scope.suite],
		TestCase: [scope.testCase],
		Env: [scope.env],
	}[level] ?? [scope.context, scope.testCase, scope.suite, scope.env];
	const key = name.trim();
	const values = from.find((each) => each && Object.hasOwn(each, key));
	return values ? { value: values[key], own: true } : null;
}

/** The properties filled, an unknown one left as written; `${=…}` is left too. */
export function expand(text, scope, depth = 0) {
	return String(text ?? "").replace(ANY, (token) => {
		const found = lookUp(token, scope);
		if (found === null) return token;
		return found.own && depth < MAX_DEPTH ? expand(found.value, scope, depth + 1) : found.value;
	});
}

/** Where the `}` of a `${=` is, past the strings and braces of its script; -1 when it has none. */
function endOf(text, from) {
	let depth = 0;
	let quote = null;
	for (let at = from; at < text.length; at++) {
		const char = text[at];
		if (quote !== null) {
			if (char === "\\") at += 1;
			else if (char === quote) quote = null;
		} else if (char === "'" || char === '"') quote = char;
		else if (char === "{") depth += 1;
		else if (char === "}") {
			if (depth === 0) return at;
			depth -= 1;
		}
	}
	return -1;
}

/** Properties inside a script are filled first, as SoapUI does; a value cannot end the string it is in. */
function scriptOf(source, scope) {
	let out = "";
	let quote = null;
	for (let at = 0; at < source.length; at++) {
		const char = source[at];
		if (char === "$" && source[at + 1] === "{") {
			const end = source.indexOf("}", at);
			const token = source.slice(at, end + 1);
			const value = end < 0 ? token : expand(token, scope);
			if (value !== token) {
				const escaped = value.replace(/[\\'"$]/g, "\\$&").replaceAll("\n", "\\n").replaceAll("\r", "\\r");
				out += quote !== null ? escaped : /^-?[\w.]+$/.test(value) ? value : `'${escaped}'`;
				at = end;
				continue;
			}
		}
		out += char;
		if (quote !== null) {
			if (char === "\\") out += source[++at] ?? "";
			else if (char === quote) quote = null;
		} else if (char === "'" || char === '"') quote = char;
	}
	return out;
}

/** The scripts of a text's `${=…}`. */
export function inlineScripts(text) {
	const source = String(text ?? "");
	const out = [];
	for (let at = source.indexOf("${="); at >= 0; at = source.indexOf("${=", at + 3)) {
		const end = endOf(source, at + 3);
		if (end >= 0) out.push(source.slice(at + 3, end));
	}
	return out;
}

/** The values that hold `${=…}` as they were defined: only these run when a property is filled. */
export const scriptedValues = (...all) =>
	new Set(all.flatMap((values) => Object.values(values ?? {})).filter((value) => value.includes("${=")));

/** `expand`, with each `${=…}` run by `scope.run(script)`. */
export async function fillIn(text, scope, depth = 0) {
	const source = String(text ?? "");
	let out = "";
	let last = 0;
	const next = (from) => {
		const found = [source.indexOf("${", from), source.indexOf("{{", from)].filter((each) => each >= 0);
		return found.length === 0 ? -1 : Math.min(...found);
	};
	for (let at = next(0); at >= 0; at = next(last)) {
		out += source.slice(last, at);
		if (source[at] === "{") {
			const [token] = /^\{\{\s*[\w.-]+\s*\}\}/.exec(source.slice(at, at + 200)) ?? [];
			last = at + (token?.length ?? 1);
			const found = token ? lookUp(token, scope) : null;
			if (found === null) out += token ?? "{";
			else if (depth < MAX_DEPTH && scope.scripted?.has(found.value)) out += await fillIn(found.value, scope, depth + 1);
			else out += expand(token, scope);
			continue;
		}
		const script = source[at + 2] === "=";
		const end = script ? endOf(source, at + 3) : source.indexOf("}", at);
		if (end < 0) {
			out += "${";
			last = at + 2;
			continue;
		}
		last = end + 1;
		const token = source.slice(at, last);
		if (script) {
			out += scope.run ? await scope.run(scriptOf(source.slice(at + 3, end), scope)) : token;
			continue;
		}
		const found = lookUp(token, scope);
		if (found?.own && depth < MAX_DEPTH && scope.scripted?.has(found.value)) out += await fillIn(found.value, scope, depth + 1);
		else out += expand(token, scope);
	}
	return unguard(out + source.slice(last));
}
