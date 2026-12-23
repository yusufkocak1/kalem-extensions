/**
 * Lists used from the keyboard: Tab comes to a list once, the arrows, Home and End move in it,
 * Enter does what a click does, and Right and Left open and close a branch. The panes draw their
 * lists anew, so the row in focus is found again after each drawing.
 */
const CONTAINER = '[role="tree"], tbody, ul, .k-list';

/** `rows` is a selector. A row that also matches `follow` is chosen as the arrows reach it, and Enter is left to the page. */
export function keyboardRows(rows, { follow = null } = {}) {
	let last = null;
	const listOf = (row) => row.parentElement?.closest(CONTAINER) ?? row.parentElement;
	const visible = (row) => row.offsetParent !== null;
	const inList = (list) => [...list.querySelectorAll(rows)].filter((row) => listOf(row) === list && visible(row));
	const nameOf = (row) => {
		const { row: _, ...data } = row.dataset;
		return JSON.stringify(data) + (row.title || row.querySelector(".k-name, .x-name")?.textContent || row.textContent.slice(0, 80));
	};

	function arrange() {
		if (last !== null && !last.row.isConnected && document.activeElement === document.body && document.hasFocus()) {
			const all = [...document.querySelectorAll(rows)].filter(visible);
			const found = all.find((row) => nameOf(row) === last.name) ?? all[Math.min(last.index, all.length - 1)];
			found?.setAttribute("tabindex", "0");
			found?.focus({ preventScroll: true });
		}
		const entries = new Map();
		for (const row of document.querySelectorAll(rows)) {
			const list = listOf(row);
			const entry = entries.get(list);
			const rank = row === document.activeElement ? 3 : row.getAttribute("aria-selected") === "true" ? 2 : 1;
			if (entry === undefined || rank > entry.rank) entries.set(list, { row, rank });
			if (row.getAttribute("tabindex") !== "-1") row.setAttribute("tabindex", "-1");
		}
		for (const { row } of entries.values()) row.setAttribute("tabindex", "0");
	}

	function go(row) {
		row.focus();
		row.scrollIntoView({ block: "nearest" });
		if (follow !== null && row.matches(follow)) row.click();
	}

	document.addEventListener("focusin", (event) => {
		const row = event.target;
		if (!row.matches(rows)) return;
		last = { row, name: nameOf(row), index: [...document.querySelectorAll(rows)].filter(visible).indexOf(row) };
		for (const other of inList(listOf(row))) other.setAttribute("tabindex", other === row ? "0" : "-1");
	});
	document.addEventListener("focusout", (event) => {
		const row = event.target;
		// A row taken away by a drawing is looked for again; one that is still there was left.
		queueMicrotask(() => {
			if (last?.row === row && row.isConnected) last = null;
		});
	});
	document.addEventListener(
		"keydown",
		(event) => {
			const row = event.target;
			if (!row.matches?.(rows) || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
			const list = inList(listOf(row));
			const at = list.indexOf(row);
			const expanded = row.getAttribute("aria-expanded");
			const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: list.length - 1 }[event.key];
			if (to !== undefined) {
				if (list[to] !== undefined && to !== at) go(list[to]);
			} else if (event.key === "Enter" && !(follow !== null && row.matches(follow))) row.click();
			else if ((event.key === "ArrowRight" && expanded === "false") || (event.key === "ArrowLeft" && expanded === "true")) row.click();
			else return;
			event.preventDefault();
			event.stopPropagation();
		},
		true,
	);
	const style = document.createElement("style");
	style.textContent = `:is(${rows}):focus-visible { outline: 2px solid var(--k-accent); outline-offset: -2px; }`;
	document.head.append(style);
	new MutationObserver(arrange).observe(document.body, { childList: true, subtree: true });
	arrange();
}
