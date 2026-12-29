import { el, highlightJson, highlightXml } from "./highlight.js";

export const isTextBody = (body) => ["json", "xml", "text"].includes(body.mode);
export const bodyColours = (mode) => ({ json: highlightJson, xml: highlightXml })[mode] ?? ((text) => document.createTextNode(text));

/** A text area over its own colours. */
export function codeEditor(value, onInput, label, highlight = highlightXml) {
	const input = el("textarea", {
		class: "rt-editor-input",
		spellcheck: "false",
		"aria-label": label,
	});
	const shade = el("pre", { class: "k-code rt-editor-shade", "aria-hidden": "true" });
	input.value = value ?? "";
	const paint = () => {
		shade.replaceChildren(highlight(`${input.value}\n`));
		shade.scrollTop = input.scrollTop;
		shade.scrollLeft = input.scrollLeft;
	};
	input.addEventListener("input", () => {
		paint();
		onInput(input.value);
	});
	input.addEventListener("scroll", () => {
		shade.scrollTop = input.scrollTop;
		shade.scrollLeft = input.scrollLeft;
	});
	input.addEventListener("keydown", (event) => {
		if (event.key !== "Tab") return;
		event.preventDefault();
		input.setRangeText("   ", input.selectionStart, input.selectionEnd, "end");
		paint();
		onInput(input.value);
	});
	paint();
	return el("div", { class: "rt-editor" }, [shade, input]);
}
