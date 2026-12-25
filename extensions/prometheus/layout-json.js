const TOKEN = /[[\]{}:,"]|[^\s[\]{}:,"]+/g;

/** Where the string that opens at `start` ends, past its closing quote. */
function stringEnd(text, start) {
	for (let at = text.indexOf('"', start + 1); ; at = text.indexOf('"', at + 1)) {
		let slashes = 0;
		while (text[at - 1 - slashes] === "\\") slashes++;
		if (slashes % 2 === 0) return at + 1;
	}
}

/**
 * JSON text laid out anew, its numbers as they were written: a number past 2^53, or 1.10, would come
 * back changed from JSON.parse. Throws when the text is not JSON; an empty indent gives one line.
 */
export function layoutJson(text, indent = "  ") {
	JSON.parse(text);
	const out = [];
	let depth = 0;
	let last = "";
	const line = () => {
		if (indent !== "") out.push("\n", indent.repeat(depth));
	};
	TOKEN.lastIndex = 0;
	for (let match = TOKEN.exec(text); match !== null; match = TOKEN.exec(text)) {
		let token = match[0];
		if (token === '"') {
			TOKEN.lastIndex = stringEnd(text, match.index);
			token = text.slice(match.index, TOKEN.lastIndex);
			if (token.includes("\\")) token = JSON.stringify(JSON.parse(token));
		}
		const opened = last === "{" || last === "[";
		if (token === "}" || token === "]") {
			depth--;
			if (!opened) line();
		} else if (opened || last === ",") line();
		out.push(token === ":" && indent !== "" ? ": " : token);
		if (token === "{" || token === "[") depth++;
		last = token;
	}
	return out.join("");
}

/** JSON.parse that keeps a number a double cannot hold as written (JSON.rawJSON), to be written back unchanged. */
export const exactJson = (text) =>
	JSON.parse(text, (_key, value, context) =>
		typeof value === "number" && context?.source !== undefined && String(value) !== context.source ? JSON.rawJSON(context.source) : value,
	);
