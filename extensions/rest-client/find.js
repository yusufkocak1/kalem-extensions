import { el, icon } from "./highlight.js";

const LIMIT = 5000;
const bars = new Set();
let lastPane = null;

const paint = (name) => {
	if (!CSS.highlights.has(name)) CSS.highlights.set(name, new Highlight());
	return CSS.highlights.get(name);
};

/** Upper and lower case are the same, and so are I, İ, ı and i; the length does not change. */
const fold = (text) => text.replace(/[Iİı]/g, "i").toLowerCase();

document.addEventListener("pointerdown", (event) => (lastPane = event.target), true);
document.addEventListener("focusin", (event) => (lastPane = event.target), true);
document.addEventListener("keydown", (event) => {
	if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.code !== "KeyF") return;
	if (document.querySelector("dialog[open]")) return;
	const ready = [...bars].filter((bar) => bar.available());
	const bar = ready.find((each) => each.holds(lastPane)) ?? ready[0];
	if (bar === undefined) return;
	event.preventDefault();
	bar.open();
});

/**
 * Search in the text a pane shows. `code` is the selector of that text in the pane: a `pre`, or a box
 * with a `pre` that colours the `textarea` over it. `watch` is told of each new pane, one that does not
 * hold the bar. `reveal` is `{ ready(), show() }`, for a pane that can turn to its text to be searched.
 */
export function createFind({ t, code, reveal = null }) {
	let pane = null;
	let active = false;
	let ranges = [];
	let starts = [];
	let total = 0;
	let index = -1;
	let from = 0;

	const input = el("input", { class: "k-input", type: "search", spellcheck: "false", placeholder: t("Search in the text"), "aria-label": t("Search in the text") });
	const count = el("span", { class: "k-muted k-small find-count", role: "status" });
	const tool = (name, label, onclick) =>
		el("button", { type: "button", class: "k-button ghost icon small", title: label, "aria-label": label, onclick }, [icon(name)]);
	const previous = tool("up", `${t("Previous match")} (Shift+Enter)`, () => step(-1));
	const next = tool("down", `${t("Next match")} (Enter)`, () => step(1));
	const bar = el("div", { class: "find-bar", role: "search", hidden: true }, [
		el("div", { class: "k-search" }, [icon("search"), input]),
		count,
		previous,
		next,
		tool("close", `${t("Close")} (Esc)`, () => close()),
	]);
	const button = tool("search", `${t("Search in the text")} (${/Mac/.test(navigator.platform) ? "⌘F" : "Ctrl+F"})`, () => (active ? close() : open()));

	function shown() {
		const found = pane?.querySelector(code);
		if (!found) return null;
		const area = found.querySelector("textarea");
		return area === null ? { text: found, scroller: found.closest(".k-scroll"), area } : { text: found.querySelector("pre"), scroller: area, area };
	}

	function clear() {
		for (const range of ranges) paint("find-match").delete(range);
		if (ranges[index]) paint("find-current").delete(ranges[index]);
		ranges = [];
		starts = [];
		total = 0;
		index = -1;
	}

	function search() {
		clear();
		const target = shown();
		bar.hidden = !active || target === null;
		const query = fold(input.value);
		if (bar.hidden || query === "") return say();
		const nodes = [];
		let whole = "";
		const walker = document.createTreeWalker(target.text, NodeFilter.SHOW_TEXT);
		while (walker.nextNode()) {
			nodes.push({ node: walker.currentNode, start: whole.length });
			whole += walker.currentNode.data;
		}
		const text = fold(whole);
		let at = 0;
		const place = (offset, end) => {
			while (at + 1 < nodes.length && nodes[at + 1].start < offset + (end ? 0 : 1)) at++;
			return [nodes[at].node, offset - nodes[at].start];
		};
		for (let start = text.indexOf(query); start >= 0; start = text.indexOf(query, start + query.length)) {
			total++;
			if (total > LIMIT) continue;
			const range = new Range();
			range.setStart(...place(start, false));
			range.setEnd(...place(start + query.length, true));
			starts.push(start);
			ranges.push(range);
			paint("find-match").add(range);
		}
		if (ranges.length > 0) {
			const near = starts.findIndex((start) => start >= from);
			choose(near < 0 ? 0 : near);
		}
		say();
	}

	function choose(to) {
		if (ranges[index]) paint("find-current").delete(ranges[index]);
		index = to;
		paint("find-current").priority = 1;
		paint("find-current").add(ranges[index]);
		from = starts[index];
	}

	function say() {
		const query = input.value !== "";
		count.textContent = !query ? "" : total === 0 ? t("No results") : `${index + 1}/${total}`;
		bar.toggleAttribute("data-none", query && total === 0);
		previous.disabled = next.disabled = total === 0;
	}

	function scroll() {
		const target = shown();
		if (!ranges[index] || !target?.scroller) return;
		const { scroller, text, area } = target;
		const box = scroller.getBoundingClientRect();
		const at = ranges[index].getBoundingClientRect();
		if (at.top < box.top + 4 || at.bottom > box.bottom - 18) scroller.scrollTop += at.top - box.top - box.height / 3;
		if (at.left < box.left + 4 || at.right > box.right - 18) scroller.scrollLeft += at.left - box.left - box.width / 3;
		if (area === null) return;
		text.scrollTop = scroller.scrollTop;
		text.scrollLeft = scroller.scrollLeft;
	}

	function step(by) {
		if (ranges.length === 0) return;
		choose((index + by + ranges.length) % ranges.length);
		say();
		scroll();
	}

	function open() {
		if (shown() === null) reveal?.show();
		const target = shown();
		if (target === null) return;
		const { area } = target;
		const picked = area !== null && area.selectionStart !== area.selectionEnd ? area.value.slice(area.selectionStart, area.selectionEnd) : pane.contains(getSelection().anchorNode) ? String(getSelection()) : "";
		if (picked !== "" && !picked.includes("\n")) input.value = picked;
		from = area?.selectionStart ?? 0;
		active = true;
		button.setAttribute("aria-pressed", "true");
		search();
		scroll();
		input.focus();
		input.select();
	}

	/** Closes the bar; the match it was at is left selected in the text box. */
	function close() {
		const area = shown()?.area;
		if (area && index >= 0 && bar.contains(document.activeElement)) {
			const { scrollTop, scrollLeft } = area;
			area.focus({ preventScroll: true });
			area.setSelectionRange(starts[index], starts[index] + input.value.length);
			area.scrollTop = scrollTop;
			area.scrollLeft = scrollLeft;
		}
		active = false;
		button.setAttribute("aria-pressed", "false");
		search();
	}

	input.addEventListener("input", () => {
		search();
		scroll();
	});
	bar.addEventListener("keydown", (event) => {
		if (event.key === "Escape") close();
		else if (event.key === "Enter" && event.target === input) step(event.shiftKey ? -1 : 1);
		else return;
		event.preventDefault();
		event.stopPropagation();
	});

	const changes = new MutationObserver(() => active && search());
	bars.add({ open, available: () => pane !== null && pane.checkVisibility() && (shown() !== null || reveal?.ready() === true), holds: (node) => bar.parentElement?.contains(node) === true });

	return {
		bar,
		button,
		watch(shownIn) {
			pane = shownIn;
			changes.disconnect();
			changes.observe(pane, { childList: true, subtree: true, characterData: true });
			if (active) search();
		},
	};
}
