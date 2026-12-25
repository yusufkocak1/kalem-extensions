/** DOM helpers for the panes: elements, small line icons, sizes, copying. */
import { layoutJson } from "./layout-json.js";

const PATHS = {
	plus: "M12 5v14M5 12h14",
	trash: "M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3",
	copy: "M8 8h11v12H8zM5 16V4h11",
	save: "M5 3h11l3 3v15H5zM8 3v5h7V3M8 21v-7h8v7",
	search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4",
	folder: "M3 6h6l2 2h10v11H3z",
	folderOpen: "M3 6h6l2 2h8v3M3 6v13h15l3-8H7l-4 8",
	file: "M6 3h8l4 4v14H6zM14 3v4h4",
	link: "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1",
	close: "M6 6l12 12M18 6L6 18",
	check: "M5 12l5 5 9-10",
	play: "M7 4v16l13-8z",
	stop: "M6 6h12v12H6z",
	pause: "M8 5v14M16 5v14",
	refresh: "M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5",
	alert: "M12 3l10 18H2zM12 10v5M12 18h.01",
	upload: "M12 16V4M6 10l6-6 6 6M4 20h16",
	download: "M12 4v12M6 10l6 6 6-6M4 20h16",
	chevron: "M9 6l6 6-6 6",
	down: "M6 9l6 6 6-6",
	up: "M12 19V5M6 11l6-6 6 6",
	back: "M15 6l-6 6 6 6",
	home: "M4 11l8-7 8 7v9h-5v-6H9v6H4z",
	terminal: "M4 6l5 5-5 5M11 17h9",
	server: "M4 4h16v6H4zM4 14h16v6H4zM8 7h.01M8 17h.01",
	edit: "M4 20h4L19 9l-4-4L4 16zM14 6l4 4",
	lock: "M6 11h12v10H6zM8 11V7a4 4 0 0 1 8 0v4",
	key: "M8 14a4 4 0 1 1 0-8 4 4 0 0 1 0 8zM11 10h10M18 10v4M15 10v3",
	plug: "M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0zM12 18v4",
	unplug: "M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0zM12 18v4M3 3l18 18",
	external: "M14 4h6v6M20 4l-9 9M18 14v6H4V6h6",
	send: "M4 12l16-8-6 16-2.5-6.5L4 12z",
	list: "M8 6h13M8 12h13M8 18h13M3 6h1M3 12h1M3 18h1",
	clock: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2",
	chart: "M4 20V4M4 20h16M8 16l4-5 3 3 5-7",
	bell: "M6 16V11a6 6 0 0 1 12 0v5l2 2H4zM10 20a2 2 0 0 0 4 0",
	target: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z",
	grid: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
	inbox: "M4 13l3-8h10l3 8v6H4zM4 13h5l1 2h4l1-2h5",
	layers: "M12 3l9 5-9 5-9-5zM3 13l9 5 9-5",
	exchange: "M4 8h13l-3-3M20 16H7l3 3",
	move: "M5 12h14M15 8l4 4-4 4M9 4v16",
	eraser: "M8 20h12M5 15l9-9 5 5-9 9H8z",
	more: "M6 12h.01M12 12h.01M18 12h.01",
	eye: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
	database:
		"M12 3c4.4 0 8 1.3 8 3s-3.6 3-8 3-8-1.3-8-3 3.6-3 8-3zM4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3",
	bucket: "M4 7h16l-2 13H6zM4 7c0-2 3.6-3 8-3s8 1 8 3",
	filter: "M4 5h16l-6 8v6l-4-2v-4z",
	stack: "M4 6h16M4 12h16M4 18h16",
	newFolder: "M3 6h6l2 2h10v11H3zM12 11v5M9.5 13.5h5",
	newFile: "M6 3h8l4 4v14H6zM14 3v4h4M12 11v6M9 14h6",
	rename: "M4 20h4L19 9l-4-4L4 16zM14 6l4 4M13 20h7",
	anchor: "M12 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM12 7v14M5 12H3a9 9 0 0 0 18 0h-2M8 11h8",
	history: "M4 12a8 8 0 1 0 2.3-5.7M4 4v4h4M12 8v4l3 2",
	undo: "M9 14L4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3",
	diff: "M6 3v12M3 6h6M15 18h6M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9v3a3 3 0 0 1-3 3H9",
	package: "M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9M8 5.3l8 4.5",
	check2: "M5 12l5 5 9-10",
	scale: "M4 9V4h5M20 15v5h-5M4 4l6 6M20 20l-6-6M15 4h5v5M9 20H4v-5",
	wrap: "M4 6h16M4 12h13a3 3 0 0 1 0 6h-4l2-2m-2 2 2 2M4 18h5",
	box: "M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9",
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
		else if (key === "checked") element.checked = Boolean(value);
		else if (key.startsWith("on")) element.addEventListener(key.slice(2), value);
		else element.setAttribute(key, value === true ? "" : value);
	}
	element.append(...[children].flat(2).filter((child) => child !== null && child !== undefined && child !== false));
	return element;
}

export const button = (text, onclick, kind = "", iconName = null, extra = {}) =>
	el("button", { class: `k-button ${kind}`.trim(), type: "button", onclick, ...extra }, [
		iconName ? icon(iconName) : null,
		text ? el("span", { text }) : null,
	]);

export const iconButton = (iconName, title, onclick, extra = {}) =>
	el("button", { class: "k-button small ghost icon", type: "button", title, "aria-label": title, onclick, ...extra }, [icon(iconName)]);

export function bytes(value) {
	const n = Number(value);
	if (!Number.isFinite(n) || n < 0) return "";
	if (n < 1024) return `${n} B`;
	const units = ["KB", "MB", "GB", "TB"];
	let size = n / 1024;
	let unit = 0;
	while (size >= 1024 && unit < units.length - 1) {
		size /= 1024;
		unit++;
	}
	return `${size < 10 ? size.toFixed(1) : Math.round(size)} ${units[unit]}`;
}

export function when(value, language) {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return "";
	return date.toLocaleString(language, { dateStyle: "short", timeStyle: "medium" });
}

/** Copies text: the Clipboard API is not allowed in an extension's frame, a selection copy is. */
export function copyText(text) {
	const area = document.createElement("textarea");
	area.value = text;
	area.setAttribute("readonly", "");
	area.style.cssText = "position:fixed;top:-1000px;left:-1000px;opacity:0";
	const focused = document.activeElement;
	document.body.append(area);
	area.select();
	const copied = document.execCommand("copy");
	area.remove();
	focused?.focus?.();
	return copied;
}

/** JSON text, indented, when the text is JSON; otherwise null. */
export function prettyJson(text) {
	const trimmed = String(text ?? "").trim();
	if (!/^[[{]/.test(trimmed)) return null;
	try {
		return layoutJson(trimmed);
	} catch {
		return null;
	}
}

/** A button that asks once more in place before it runs (a pane's frame cannot show dialogs). */
export function confirmButton(iconName, title, question, run, { small = true } = {}) {
	let armed = null;
	const element = el("button", {
		class: `k-button ${small ? "small " : ""}ghost icon x-confirm`,
		type: "button",
		title,
		"aria-label": title,
		onclick: (event) => {
			event.stopPropagation();
			if (armed !== null) {
				clearTimeout(armed);
				armed = null;
				element.classList.remove("armed");
				element.replaceChildren(icon(iconName));
				run();
				return;
			}
			element.classList.add("armed");
			element.replaceChildren(el("span", { text: question }));
			element.setAttribute("aria-label", question);
			armed = setTimeout(() => {
				armed = null;
				element.classList.remove("armed");
				element.replaceChildren(icon(iconName));
				element.setAttribute("aria-label", title);
			}, 4000);
		},
	}, [icon(iconName)]);
	return element;
}

/** Errors from the host code come as "Error: …"; the panes show only what went wrong. */
export function plainErrors(kalem) {
	const call = kalem.call.bind(kalem);
	kalem.call = (name, input) =>
		call(name, input).catch((error) => {
			throw new Error(String(error?.message ?? error).replace(/^(?:Error: )+/, ""));
		});
}

/** Drawings that wait while the mouse is pressed. */
let pressed = false;
const waiting = new Set();

function release() {
	pressed = false;
	// After the click that is about to come.
	setTimeout(() => {
		if (pressed) return;
		const late = [...waiting];
		waiting.clear();
		for (const draw of late) draw();
	});
}

addEventListener("pointerdown", () => (pressed = true), true);
// A native list or dialog can take the release for itself: what comes after it tells.
for (const type of ["pointerup", "pointercancel", "keydown"]) addEventListener(type, release, true);
// Not a field's own blur or change: the press itself brings those, before its click.
addEventListener("blur", release);
addEventListener("change", (event) => event.target.matches("select") && release(), true);
addEventListener("pointermove", (event) => pressed && event.buttons === 0 && release(), true);

/** The field being typed in, and its caret. */
let typing = null;

function noteTyping() {
	const field = document.activeElement;
	typing = field?.matches("input, textarea, select") ? { field, start: field.selectionStart, end: field.selectionEnd } : null;
}

/**
 * A drawing begins with it. True under a pressed mouse, where a click would be lost with the button
 * it began on: `draw` then runs after it.
 */
export function held(draw) {
	if (pressed) waiting.add(draw);
	else noteTyping();
	return pressed;
}

const nameOf = (field) => `${field.tagName} ${field.id} ${field.getAttribute("aria-label")} ${field.getAttribute("placeholder")}`;

/** Draws a container anew; the field being typed in keeps the focus and its caret. */
export function mount(container, ...children) {
	if (container.contains(document.activeElement)) noteTyping();
	const before = typing;
	typing = null;
	container.replaceChildren(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
	if (!before || document.activeElement !== document.body) return;
	const same = [...container.querySelectorAll(before.field.tagName)].filter((field) => nameOf(field) === nameOf(before.field));
	if (same.length !== 1) return;
	same[0].focus({ preventScroll: true });
	// Only text fields have a caret.
	if (typeof before.start === "number" && same[0].selectionStart !== null) same[0].setSelectionRange(before.start, before.end);
}

/** A button with words that asks once more in place before it runs. */
export function confirmTextButton(text, question, run, { kind = "small primary", iconName = null, disabled = false } = {}) {
	let armed = null;
	const label = el("span", { text });
	const element = el("button", {
		class: `k-button ${kind} x-confirm`,
		type: "button",
		disabled,
		onclick: (event) => {
			event.stopPropagation();
			if (armed !== null) {
				clearTimeout(armed);
				armed = null;
				element.classList.remove("armed");
				label.textContent = text;
				run();
				return;
			}
			element.classList.add("armed");
			label.textContent = question;
			armed = setTimeout(() => {
				armed = null;
				element.classList.remove("armed");
				label.textContent = text;
			}, 4000);
		},
	}, [iconName ? icon(iconName) : null, label]);
	return element;
}
