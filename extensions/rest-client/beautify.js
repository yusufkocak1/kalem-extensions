import { layoutJson } from "./layout-json.js";

/** What keeps a text from being laid out, and the line (from 1) it is at, when that is known. */
export class LayoutError extends Error {
	constructor(kind, line = 0) {
		super(`Not valid ${kind}`);
		this.kind = kind;
		this.line = line;
	}
}

const XML_TOKEN =
	/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE(?:\[[\s\S]*?\]|[^[>])*>|<\/?([^\s<>/!?"'=]+)(?:"[^"]*"|'[^']*'|[^"'<>])*>/gi;

/**
 * XML laid out anew. Only the space between elements is touched: values, CDATA, comments and entities
 * stay as they are written, and an element that mixes text with others is left whole.
 */
export function layoutXml(text, indent = "  ") {
	const source = text.trim();
	const lead = text.length - text.trimStart().length;
	const fail = (at) => {
		throw new LayoutError("XML", text.slice(0, lead + at).split("\n").length);
	};
	const root = { children: [] };
	const open = [root];
	let last = 0;
	const words = (end) => {
		const value = source.slice(last, end);
		if (value === "") return;
		const stray = value.indexOf("<");
		if (stray >= 0) fail(last + stray);
		if (value.trim() !== "") {
			if (open.length === 1) fail(last);
			open.at(-1).mixed = true;
		} else open.at(-1).space ||= !value.includes("\n");
	};
	for (const match of source.matchAll(XML_TOKEN)) {
		const [token, name] = match;
		words(match.index);
		last = match.index + token.length;
		const parent = open.at(-1);
		if (name === undefined) {
			if (/^<!\[/.test(token)) {
				if (parent === root) fail(match.index);
				parent.mixed = true;
			} else parent.children.push({ line: token });
		} else if (token.startsWith("</")) {
			if (parent.name !== name) fail(match.index);
			open.pop();
			parent.close = token;
			parent.end = last;
		} else {
			const tag = token.replace(/("[^"]*"|'[^']*')|\s+/g, (_, quoted) => quoted ?? " ").replace(/ (\/?>)$/, "$1");
			const element = { name, tag, start: match.index, children: [], mixed: /\sxml:space\s*=\s*["']preserve/.test(token) };
			parent.children.push(token.endsWith("/>") ? { line: tag } : element);
			if (!token.endsWith("/>")) open.push(element);
		}
	}
	words(source.length);
	if (open.length > 1) fail(open.at(-1).start);
	if (!root.children.some((child) => child.name !== undefined || /^<[^!?]/.test(child.line))) fail(0);
	const lines = [];
	const write = (node, depth) => {
		const pad = indent.repeat(depth);
		if (node.line !== undefined) lines.push(pad + node.line);
		else if (node.mixed || (node.children.length === 0 && node.space)) lines.push(pad + source.slice(node.start, node.end));
		else if (node.children.length === 0) lines.push(pad + node.tag + node.close);
		else {
			lines.push(pad + node.tag);
			for (const child of node.children) write(child, depth + 1);
			lines.push(pad + node.close);
		}
	};
	for (const child of root.children) write(child, 0);
	return lines.join("\n");
}

const JSON_PART = /"[^"\\]*(?:\\.[^"\\]*)*"|\{\{[^{}\n]*\}\}|\$\{[^}\n]*\}/g;

/** JSON whose `{{name}}` and `${name}` may stand for a value outside quotes. */
function layoutTemplate(text) {
	const kept = [];
	const plain = text.replace(JSON_PART, (part) => (part.startsWith('"') ? part : `"kalem:kept:${kept.push(part) - 1}"`));
	try {
		return layoutJson(plain).replace(/"kalem:kept:(\d+)"/g, (_, at) => kept[Number(at)]);
	} catch (error) {
		throw new LayoutError("JSON", Number(/\bline (\d+)/.exec(error.message)?.[1] ?? 0));
	}
}

/** A body laid out for reading. `kind` is "json" or "xml", else its first character tells. Throws a LayoutError. */
export function beautify(text, kind = "", indent = "  ") {
	if (text.trim() === "") return text;
	if (kind === "json") return layoutTemplate(text);
	if (kind === "xml") return layoutXml(text, indent);
	if (/^\s*</.test(text)) return layoutXml(text, indent);
	if (/^\s*[[{]/.test(text)) return layoutTemplate(text);
	throw new LayoutError("JSON or XML");
}

export const layoutProblem = (error, t) =>
	error.line > 0
		? t("This is not valid {kind}: look at line {line}.").replace("{kind}", error.kind).replace("{line}", error.line)
		: t("This is not valid {kind}.").replace("{kind}", t(error.kind));

const replaced = new WeakMap();

function write(input, text) {
	input.value = text;
	input.dispatchEvent(new Event("input", { bubbles: true }));
	input.setSelectionRange(0, 0);
	input.scrollTop = 0;
	input.scrollLeft = 0;
}

/**
 * Puts `text` in a text box; undo and redo there go between it and the text before. The browser's own
 * undo needs insertText, which takes seconds from a few thousand lines on.
 */
export function replaceText(input, text) {
	if (input.value === text) return;
	if (!replaced.has(input))
		input.addEventListener("keydown", (event) => {
			if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
			const key = event.key.toLowerCase();
			const { before, after } = replaced.get(input);
			const undo = key === "z" && !event.shiftKey;
			const redo = (key === "z" && event.shiftKey) || key === "y";
			if (!(undo && input.value === after) && !(redo && input.value === before)) return;
			event.preventDefault();
			write(input, undo ? before : after);
		});
	replaced.set(input, { before: input.value, after: text });
	input.focus();
	write(input, text);
}
