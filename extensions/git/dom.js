/** DOM helpers for the pane: elements and small line icons. */

/** Small line icons, drawn in the text's colour. */
const PATHS = {
	send: "M4 12l16-8-6 16-2.5-6.5L4 12z",
	plus: "M12 5v14M5 12h14",
	trash: "M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3",
	copy: "M8 8h11v12H8zM5 16V4h11",
	save: "M5 3h11l3 3v15H5zM8 3v5h7V3M8 21v-7h8v7",
	search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4",
	history: "M4 12a8 8 0 1 0 2.3-5.7M4 4v4h4M12 8v4l3 2",
	folder: "M3 6h6l2 2h10v11H3z",
	globe:
		"M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c2.5 2.5 3.5 5.5 3.5 9s-1 6.5-3.5 9c-2.5-2.5-3.5-5.5-3.5-9s1-6.5 3.5-9z",
	settings:
		"M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM19 12l2-1-2-4-2 .5-1.5-1L15 4h-6l-.5 2.5-1.5 1L5 7 3 11l2 1v0l-2 1 2 4 2-.5 1.5 1L9 20h6l.5-2.5 1.5-1 2 .5 2-4z",
	code: "M8 7l-5 5 5 5M16 7l5 5-5 5",
	close: "M6 6l12 12M18 6L6 18",
	check: "M5 12l5 5 9-10",
	play: "M7 4v16l13-8z",
	stop: "M6 6h12v12H6z",
	refresh: "M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5",
	list: "M8 6h13M8 12h13M8 18h13M3 6h1M3 12h1M3 18h1",
	alert: "M12 3l10 18H2zM12 10v5M12 18h.01",
	upload: "M12 16V4M6 10l6-6 6 6M4 20h16",
	file: "M6 3h8l4 4v14H6zM14 3v4h4",
	chevron: "M9 6l6 6-6 6",
	down: "M6 9l6 6 6-6",
	terminal: "M4 6l5 5-5 5M11 17h9",
	server: "M4 4h16v6H4zM4 14h16v6H4zM8 7h.01M8 17h.01",
	target: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z",
	more: "M6 12h.01M12 12h.01M18 12h.01",
	pipeline: "M5 6h4v4H5zM15 14h4v4h-4zM9 8h3a2 2 0 0 1 2 2v4a2 2 0 0 0 2 2",
	exchange: "M4 8h13l-3-3M20 16H7l3 3",
	pause: "M8 5v14M16 5v14",
	wrap: "M4 6h16M4 12h13a3 3 0 0 1 0 6h-4l2-2m-2 2 2 2M4 18h5",
	regex: "M17 3v8M13.5 5l7 4M20.5 5l-7 4M5 18h4v3H5z",
	case: "M3 18l4-12 4 12M4.5 14h5M15 11a3 3 0 1 1 0 6 3 3 0 0 1 0-6zM18 10v8",
	filter: "M4 5h16l-6 8v6l-4-2v-4z",
	bottom: "M12 4v14M6 12l6 6 6-6M5 21h14",
	eraser: "M8 20h12M5 15l9-9 5 5-9 9H8z",
	branch: "M6 3v12M6 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9c0 6-12 3-12 6",
	pull: "M12 4v11M7 10l5 5 5-5M5 20h14",
	push: "M12 16V5M7 10l5-5 5 5M5 20h14",
	arrowUp: "M12 19V5M6 11l6-6 6 6",
	arrowDown: "M12 5v14M6 13l6 6 6-6",
	arrowLeft: "M19 12H5M11 6l-6 6 6 6",
	arrowRight: "M5 12h14M13 6l6 6-6 6",
	undo: "M9 14L4 9l5-5M4 9h11a5 5 0 0 1 0 10h-3",
	diff: "M7 4v10M2 9h10M14 17h8M17 4v16",
	shelf: "M3 7h18M3 17h18M5 7v10M19 7v10M8 11h8",
	stash: "M4 7l8-4 8 4-8 4zM4 12l8 4 8-4M4 17l8 4 8-4",
	commit: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM2 12h6M16 12h6",
	tag: "M3 12V4h8l10 10-8 8zM7.5 8h.01",
	merge: "M6 3v18M6 9c0 5 12 4 12 9M18 18a2 2 0 1 0 0 4 2 2 0 0 0 0-4",
	user: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21c1-4 4-6 8-6s7 2 8 6",
	sparkle: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z",
	split: "M3 4h18v16H3zM12 4v16",
	lines: "M4 6h16M4 12h16M4 18h16",
	collapse: "M7 9l5-5 5 5M7 15l5 5 5-5",
	space: "M4 15v3h16v-3",
	expand: "M7 4l5 5 5-5M7 20l5-5 5 5",
};

export function icon(name) {
	const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("width", "16");
	svg.setAttribute("height", "16");
	svg.setAttribute("fill", "none");
	svg.setAttribute("stroke", "currentColor");
	svg.setAttribute("stroke-width", "1.8");
	svg.setAttribute("stroke-linecap", "round");
	svg.setAttribute("stroke-linejoin", "round");
	svg.setAttribute("aria-hidden", "true");
	const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
	path.setAttribute("d", PATHS[name] ?? "");
	svg.append(path);
	return svg;
}

/** `el("div", { class: "a", onclick }, [children])` */
export function el(tag, props = {}, children = []) {
	const element = document.createElement(tag);
	for (const [key, value] of Object.entries(props)) {
		if (value === undefined || value === null || value === false) continue;
		if (key === "class") element.className = value;
		else if (key === "text") element.textContent = value;
		else if (key === "value") element.value = value;
		else if (key.startsWith("on")) element.addEventListener(key.slice(2), value);
		else element.setAttribute(key, value === true ? "" : value);
	}
	element.append(
		...children.filter((child) => child !== null && child !== undefined && child !== false),
	);
	return element;
}

export function duration(ms) {
	if (!Number.isFinite(ms) || ms < 0) return "";
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function ago(timestamp, language) {
	const seconds = Math.round((Date.now() - new Date(timestamp).getTime()) / 1000);
	const format = new Intl.RelativeTimeFormat(language, { numeric: "auto" });
	if (seconds < 60) return format.format(-seconds, "second");
	if (seconds < 3600) return format.format(-Math.round(seconds / 60), "minute");
	if (seconds < 86400) return format.format(-Math.round(seconds / 3600), "hour");
	return format.format(-Math.round(seconds / 86400), "day");
}

/** Replaces an element's children, leaving out the empty ones (`null`, `false`). */
export function fill(element, ...children) {
	element.replaceChildren(
		...children.filter((child) => child !== null && child !== undefined && child !== false),
	);
}
