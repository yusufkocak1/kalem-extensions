import { childPath, isJsonContainer, jsonDocument, jsonText } from "./json-path.js";
import { el, icon } from "./highlight.js";
import { xpathOf } from "./xpath.js";
import { fillCounts } from "./plural.js";
import { xmlValues } from "./transfer-cards.js";

const OPEN_DEPTH = 6;
const MAX_ROWS = 200;

const ofJson = (value, name, path) => ({
	name,
	path,
	attrs: [],
	kids: isJsonContainer(value)
		? Object.keys(value).map((key) => {
				const at = Array.isArray(value) ? Number(key) : key;
				return () => ofJson(value[key], Array.isArray(value) ? `[${key}]` : key, childPath(path, at));
			})
		: null,
	value: isJsonContainer(value) ? "" : jsonText(value),
});

const ofXml = (element) => ({
	name: element.localName,
	path: xpathOf(element),
	attrs: [...element.attributes].filter((attr) => !attr.name.startsWith("xmlns")).map((attr) => `${attr.localName}=${attr.value}`),
	kids: element.children.length === 0 ? null : [...element.children].map((each) => () => ofXml(each)),
	value: element.children.length === 0 ? element.textContent.trim() : "",
});

function rootOf(text) {
	const json = jsonDocument(text);
	if (json !== null) return ofJson(json.value, "$", "$");
	const doc = new DOMParser().parseFromString(String(text ?? "").trim(), "application/xml");
	return doc.querySelector("parsererror") ? null : ofXml(doc.documentElement);
}

/**
 * A JSON or XML body as a tree. Each value has actions on hover: `actions(info)` gives
 * `[{ label, icon, run }]` for `{ path, value, name, leaf }`.
 */
export function valueTree(text, { t, actions }) {
	const root = rootOf(text);
	if (root === null) return el("div", { class: "k-notice warn rt-pad" }, [icon("alert"), el("span", { text: t("The body is not JSON or XML") })]);

	const node = (item, depth) => {
		const leaf = item.kids === null;
		const info = { path: item.path, value: item.value, name: item.name.replace(/^\[(\d+)\]$/, "item$1"), leaf };
		const row = el("div", { class: "rt-tree-row", "data-name": item.name, title: item.path }, [
			leaf
				? el("span", { class: "rt-tree-caret" })
				: el("button", { type: "button", class: "rt-tree-caret", "aria-label": t("Fold"), "aria-expanded": String(depth < OPEN_DEPTH) }, [icon("chevron")]),
			el("span", { class: "rt-tree-name", text: item.name }),
			...item.attrs.map((attr) => el("span", { class: "rt-tree-attr", text: attr })),
			leaf ? el("span", { class: "rt-tree-value", text: item.value || "∅" }) : el("span", { class: "k-muted k-small", text: String(item.kids.length) }),
			el(
				"span",
				{ class: "rt-tree-actions" },
				actions(info).map((action) =>
					el(
						"button",
						{
							type: "button",
							class: "k-button ghost small",
							title: action.label,
							onclick: (event) => {
								event.stopPropagation();
								action.run(info, event.currentTarget);
							},
						},
						[action.icon ? icon(action.icon) : null, document.createTextNode(action.short ?? action.label)],
					),
				),
			),
		]);
		if (leaf) return el("div", { class: "rt-tree-node" }, [row]);
		const children = el("div", { class: "rt-tree-children" });
		let drawn = 0;
		const more = () => {
			children.querySelector(":scope > .rt-tree-more")?.remove();
			children.append(...item.kids.slice(drawn, drawn + MAX_ROWS).map((each) => node(each(), depth + 1)));
			drawn += MAX_ROWS;
			if (drawn < item.kids.length)
				children.append(
					el("button", { type: "button", class: "k-button ghost small rt-tree-more", onclick: more }, [
						document.createTextNode(fillCounts(t("{n} more"), { n: String(item.kids.length - drawn) })),
					]),
				);
		};
		const show = (open) => {
			if (open && drawn === 0) more();
			children.hidden = !open;
			row.firstChild.setAttribute("aria-expanded", String(open));
		};
		show(depth < OPEN_DEPTH);
		row.firstChild.addEventListener("click", () => show(children.hidden));
		return el("div", { class: "rt-tree-node" }, [row, children]);
	};
	return el("div", { class: "rt-tree-view k-mono" }, [node(root, 0)]);
}

/** Every value of a JSON or XML body, each with the path that finds it. */
export function bodyValues(text) {
	const json = jsonDocument(text);
	if (json === null) return xmlValues(text);
	const found = [];
	const walk = (value, name, path, where) => {
		if (!isJsonContainer(value)) {
			found.push({ name, value: jsonText(value), where, path: () => path });
			return;
		}
		for (const key of Object.keys(value)) {
			const list = Array.isArray(value);
			walk(value[key], list ? `${name}[${key}]` : key, childPath(path, list ? Number(key) : key), path);
		}
	};
	walk(json.value, "$", "$", "");
	return found;
}

export const headerValues = (headers) =>
	Object.entries(headers ?? {}).map(([name, value]) => ({ name, value: String(value), where: "header", path: () => `header:${name}` }));
