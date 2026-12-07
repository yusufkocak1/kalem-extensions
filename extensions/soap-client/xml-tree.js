import { el, icon } from "./highlight.js";
import { xpathOf } from "./testing.js";

const OPEN_DEPTH = 6;

/**
 * The response as a tree of elements. Each has actions on hover: `actions(info)` gives
 * `[{ label, icon, run }]` for `{ xpath, value, name, leaf }`.
 */
export function xmlTree(xml, { t, actions }) {
	const doc = new DOMParser().parseFromString(String(xml ?? "").trim(), "application/xml");
	if (doc.querySelector("parsererror"))
		return el("div", { class: "k-notice warn soap-pad" }, [icon("alert"), el("span", { text: t("The response is not XML") })]);

	const node = (element, depth) => {
		const kids = [...element.children];
		const leaf = kids.length === 0;
		const value = leaf ? element.textContent.trim() : "";
		const info = () => ({ xpath: xpathOf(element), value, name: element.localName, leaf });
		const attrs = [...element.attributes].filter((attr) => !attr.name.startsWith("xmlns"));
		const row = el("div", { class: "soap-tree-row", "data-name": element.localName }, [
			leaf
				? el("span", { class: "soap-tree-caret" })
				: el("button", { type: "button", class: "soap-tree-caret", "aria-label": t("Fold"), "aria-expanded": String(depth < OPEN_DEPTH) }, [icon("chevron")]),
			el("span", { class: "soap-tree-name", text: element.localName }),
			...attrs.map((attr) => el("span", { class: "soap-tree-attr", text: `${attr.localName}=${attr.value}` })),
			leaf ? el("span", { class: "soap-tree-value", text: value || "∅" }) : el("span", { class: "k-muted k-small", text: `${kids.length}` }),
			el(
				"span",
				{ class: "soap-tree-actions" },
				actions({ leaf, name: element.localName }).map((action) =>
					el(
						"button",
						{
							type: "button",
							class: "k-button ghost small",
							title: action.label,
							onclick: (event) => {
								event.stopPropagation();
								action.run(info(), event.currentTarget);
							},
						},
						[action.icon ? icon(action.icon) : null, document.createTextNode(action.short ?? action.label)],
					),
				),
			),
		]);
		row.title = xpathOf(element);
		if (leaf) return el("div", { class: "soap-tree-node" }, [row]);
		const children = el("div", { class: "soap-tree-children", hidden: depth >= OPEN_DEPTH }, kids.map((each) => node(each, depth + 1)));
		const caret = row.firstChild;
		caret.addEventListener("click", () => {
			children.hidden = !children.hidden;
			caret.setAttribute("aria-expanded", String(!children.hidden));
		});
		return el("div", { class: "soap-tree-node" }, [row, children]);
	};
	return el("div", { class: "soap-tree-view k-mono" }, [node(doc.documentElement, 0)]);
}
