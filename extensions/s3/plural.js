/** "1 files" as "1 file": the English texts are written for many, and one is told apart where the number is put in. */
const NOT_NOUNS = new Set(["is", "was", "has", "does", "this"]);
const one = (noun) => (/ies$/.test(noun) ? `${noun.slice(0, -3)}y` : /(?:ss|x|ch|sh)es$/.test(noun) ? noun.slice(0, -2) : noun.slice(0, -1));

/** `text` with the nouns after a `{key}` whose value is 1 in the singular. */
export function counted(text, values) {
	return text.replace(/\{(\w+)\} ((?:[a-z-]+ )??)([a-z]{2,}s)( are)?\b/g, (match, key, adjective, noun, are = "") =>
		String(values[key]) !== "1" || noun === "ms" || NOT_NOUNS.has(noun) ? match : `{${key}} ${adjective}${one(noun)}${are && " is"}`,
	);
}

/** `text` with `{key}` replaced by its value, one of a thing in the singular. */
export const fillCounts = (text, values) => counted(text, values).replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));
