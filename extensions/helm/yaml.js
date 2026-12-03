import { el } from "./dom.js";

/** YAML with its keys, strings, numbers and comments coloured, as DOM nodes. */
export function highlightYaml(text) {
	const fragment = document.createDocumentFragment();
	const span = (kind, value) => el("span", { class: `tok-${kind}`, text: value });
	for (const line of String(text).split("\n")) {
		const match = /^(\s*(?:- )*)([^:#'"\s][^:#]*?)(:)(\s.*|$)/.exec(line);
		if (/^\s*#/.test(line)) fragment.append(span("comment", line));
		else if (match) {
			fragment.append(match[1], span("key", match[2]), span("punct", match[3]));
			const rest = match[4];
			const value = rest.trim();
			if (value === "") fragment.append(rest);
			else {
				const lead = rest.slice(0, rest.length - rest.trimStart().length);
				const kind = /^-?\d+(\.\d+)?$/.test(value) ? "number" : /^(true|false|null|~)$/.test(value) ? "literal" : /^[|>]/.test(value) ? "punct" : "string";
				fragment.append(lead, span(kind, value));
			}
		} else fragment.append(line);
		fragment.append("\n");
	}
	return fragment;
}
