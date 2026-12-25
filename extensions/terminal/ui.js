import { copyText, el, held, icon, iconButton, mount, plainErrors } from "./dom.js";
import { translator } from "./i18n.js";

const kalem = window.kalem;
plainErrors(kalem);
const t = translator(kalem.language);
const app = document.getElementById("app");
document.documentElement.lang = kalem.language;

/** id → { info, term, fit, box, prompt, editor } */
const views = new Map();
let active = null;
let fontSize = 13;
let choosing = false;
let notice = "";
const stage = el("div", { class: "tm-stage" });
const chrome = el("div", { class: "tm-chrome" });
app.append(chrome, stage);

const css = (name, fallback) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
const dark = () => document.documentElement.dataset.theme === "dark";

/** The terminal's colours from Kalem's own, with an ANSI palette that reads on either background. */
function theme() {
	const isDark = dark();
	return {
		background: css("--k-bg", isDark ? "#1b1b1b" : "#ffffff"),
		foreground: css("--k-text", isDark ? "#e6e6e6" : "#1f1f1f"),
		cursor: css("--k-accent", "#0f766e"),
		cursorAccent: css("--k-bg", "#ffffff"),
		selectionBackground: isDark ? "#3b5a7a" : "#b5d4f5",
		...(isDark
			? { black: "#3a3a3a", red: "#f0736e", green: "#7cc77a", yellow: "#e5c06a", blue: "#6fa8f0", magenta: "#d28ad8", cyan: "#5ec4c4", white: "#d6d6d6", brightBlack: "#7a7a7a", brightRed: "#ff8f8a", brightGreen: "#97dd94", brightYellow: "#f3d488", brightBlue: "#8dbcf7", brightMagenta: "#e3a3e8", brightCyan: "#7fd8d8", brightWhite: "#ffffff" }
			: { black: "#1f1f1f", red: "#c4302b", green: "#2f7d32", yellow: "#946300", blue: "#1f5fbf", magenta: "#9a3fa3", cyan: "#0f7a7a", white: "#d0d0d0", brightBlack: "#6b6b6b", brightRed: "#d9443f", brightGreen: "#3c9440", brightYellow: "#a87300", brightBlue: "#2f74d8", brightMagenta: "#b052b8", brightCyan: "#168f8f", brightWhite: "#ffffff" }),
	};
}

new MutationObserver(() => {
	for (const view of views.values()) view.term.options.theme = theme();
}).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "style"] });

/** Keystrokes go to the shell one batch at a time, in order: what is typed meanwhile waits and goes together. */
const queues = new Map();
function send(id, data) {
	const queue = queues.get(id) ?? { text: "", busy: false };
	queues.set(id, queue);
	queue.text += data;
	if (queue.busy) return;
	queue.busy = true;
	(async () => {
		while (queue.text !== "") {
			const text = queue.text;
			queue.text = "";
			await kalem.call("input", { id, data: text }).catch((error) => views.get(id)?.term.write(`\r\n\u001b[31m${error.message}\u001b[0m\r\n`));
		}
		queue.busy = false;
	})();
}

/** Characters that take two cells. */
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Emoji_Presentation}/u;
const KEYS = /\u001b(?:\[[0-9;]*[A-Za-z~]|O[A-Za-z]|[^[O\u001b])|[\s\S]/gu;

/** Pipes, not a terminal: the line is edited here and goes to the shell on Enter. */
function lineEditor(view) {
	const { term } = view;
	const history = [];
	/** How far back in the history the line shown is; what was typed waits in `typed`. */
	let back = 0;
	let typed = [];
	let line = [];
	let caret = 0;
	/** Where the line starts: its column, and how many rows above the caret. */
	let column = 0;
	let rows = 0;
	let placed = false;
	let work = Promise.resolve();

	const up = (count) => (count > 0 ? `\u001b[${count}A` : "");
	const right = (count) => (count > 0 ? `\u001b[${count}C` : "");

	/** The line starts where the output before it, once drawn, has left the cursor. */
	async function place() {
		if (placed) return;
		await new Promise((resolve) => term.write("", resolve));
		column = term.buffer.active.cursorX;
		rows = 0;
		placed = true;
	}

	function draw() {
		const cells = (chars) => column + chars.reduce((sum, char) => sum + (WIDE.test(char) ? 2 : 1), 0);
		const end = cells(line);
		const at = cells(line.slice(0, caret));
		// A full row is left only when the next character is written.
		const wrap = end > 0 && end % term.cols === 0 ? " \r\u001b[K" : "";
		const start = `${up(rows)}\r${right(column)}\u001b[J`;
		rows = Math.floor(at / term.cols);
		term.write(`${start}${line.join("").replaceAll("\t", " ")}${wrap}${up(Math.floor(end / term.cols) - rows)}\r${right(at % term.cols)}`);
	}

	const recall = (step) => {
		if (history.length === 0) return;
		if (back === 0) typed = line;
		back = Math.max(0, Math.min(history.length, back + step));
		line = back === 0 ? typed : [...history[history.length - back]];
		caret = line.length;
	};
	const remove = (from, to) => {
		line.splice(from, to - from);
		caret = from;
	};
	const wordStart = () => {
		let at = caret;
		while (at > 0 && line[at - 1] === " ") at--;
		while (at > 0 && line[at - 1] !== " ") at--;
		return at;
	};
	const wordEnd = () => {
		let at = caret;
		while (at < line.length && line[at] === " ") at++;
		while (at < line.length && line[at] !== " ") at++;
		return at;
	};
	const left = () => (caret = Math.max(0, caret - 1));
	const forward = () => (caret = Math.min(line.length, caret + 1));
	const home = () => (caret = 0);
	const last = () => (caret = line.length);
	const keys = {
		"\u001b[D": left, "\u001bOD": left, "\u001b[C": forward, "\u001bOC": forward,
		"\u001b[H": home, "\u001bOH": home, "\u0001": home, "\u001b[F": last, "\u001bOF": last, "\u0005": last,
		"\u001b[1;5D": () => (caret = wordStart()), "\u001b[1;5C": () => (caret = wordEnd()),
		"\u001b[A": () => recall(1), "\u001bOA": () => recall(1), "\u001b[B": () => recall(-1), "\u001bOB": () => recall(-1),
		"\u007f": () => caret > 0 && remove(caret - 1, caret), "\b": () => caret > 0 && remove(caret - 1, caret),
		"\u001b[3~": () => line.splice(caret, 1),
		"\u0015": () => remove(0, caret), "\u000b": () => line.splice(caret), "\u0017": () => remove(wordStart(), caret),
		"\u001b": () => remove(0, line.length),
		"\u000c": () => term.clear(),
	};

	async function type(data) {
		for (const [key] of data.matchAll(KEYS)) {
			await place();
			if (key === "\r" || key === "\n") {
				last();
				draw();
				term.write("\r\n");
				placed = false;
				const text = line.join("");
				if (text.trim() && history.at(-1) !== text) history.push(text);
				back = 0;
				line = [];
				caret = 0;
				send(view.info.id, `${text}\n`);
			} else if (key === "\u0003") {
				last();
				draw();
				term.write("^C\r\n");
				placed = false;
				back = 0;
				line = [];
				caret = 0;
				if (!(await kalem.call("interrupt", { id: view.info.id }).catch(() => false))) term.write(view.prompt);
			} else if (Object.hasOwn(keys, key)) keys[key]();
			else if (key >= " " ? key.length < 3 : key === "\t") line.splice(caret++, 0, key);
		}
		if (placed) draw();
	}

	const next = (task) => (work = work.then(task).catch((error) => term.write(`\r\n${error.message}\r\n`)));
	return {
		type: (data) => next(() => type(data)),
		/** Something else was written: what is being typed goes after it. */
		moved: () =>
			next(async () => {
				placed = false;
				if (line.length === 0) return;
				await place();
				draw();
			}),
	};
}

function attach(info, buffer = "") {
	const term = new window.Terminal({
		fontFamily: css("--k-mono", "ui-monospace, Menlo, Consolas, monospace"),
		fontSize,
		lineHeight: 1.15,
		cursorBlink: true,
		scrollback: 5000,
		allowProposedApi: false,
		theme: theme(),
		convertEol: info.mode === "pipe",
	});
	const fit = new window.FitAddon.FitAddon();
	term.loadAddon(fit);
	const box = el("div", { class: "tm-term", "data-terminal": info.id, hidden: true });
	stage.append(box);
	const view = { info, term, fit, box, prompt: "", editor: null };
	views.set(info.id, view);
	term.open(box);
	term.attachCustomKeyEventHandler((event) => {
		if (event.type !== "keydown") return true;
		const mod = event.ctrlKey || event.metaKey;
		if (mod && event.key.toLowerCase() === "c" && (event.shiftKey || term.hasSelection())) {
			if (term.hasSelection()) copyText(term.getSelection());
			term.clearSelection();
			return false;
		}
		if (mod && event.key.toLowerCase() === "v") return false;
		return true;
	});
	if (info.mode === "pipe") view.editor = lineEditor(view);
	term.onData((data) => (view.editor ? view.editor.type(data) : send(info.id, data)));
	term.onTitleChange((title) => kalem.call("title", { id: info.id, title }));
	if (buffer) write(view, buffer);
	return view;
}

function write(view, data) {
	if (view.info.mode !== "pipe") {
		view.term.write(data);
		return;
	}
	const text = data.replace(/\u001b\]7777;prompt;([^\u0007]*)\u0007/g, (_, cwd) => {
		view.prompt = `\u001b[1;32m${cwd}\u001b[0m $ `;
		return `\u001b[0m${view.prompt}`;
	});
	view.term.write(text);
	view.editor.moved();
}

function fitActive() {
	const view = views.get(active);
	if (!view || view.box.hidden) return;
	try {
		view.fit.fit();
	} catch {
		return;
	}
	const { cols, rows } = view.term;
	if (view.size !== `${cols}x${rows}`) {
		view.size = `${cols}x${rows}`;
		kalem.call("resize", { id: active, cols, rows }).catch(() => {});
	}
}
new ResizeObserver(() => fitActive()).observe(stage);

function select(id) {
	active = id;
	for (const [key, view] of views) view.box.hidden = key !== id;
	render();
	requestAnimationFrame(() => {
		fitActive();
		views.get(id)?.term.focus();
	});
}

function size() {
	const probe = views.get(active) ?? null;
	const width = stage.clientWidth || 800;
	const height = stage.clientHeight || 300;
	const cell = probe ? probe.term._core?._renderService?.dimensions?.css?.cell : null;
	return { cols: Math.max(20, Math.floor(width / (cell?.width || fontSize * 0.6))), rows: Math.max(5, Math.floor(height / (cell?.height || fontSize * 1.2))) };
}

async function open(cwd) {
	choosing = false;
	notice = "";
	try {
		const info = await kalem.call("create", { cwd, ...size() });
		if (!views.has(info.id)) attach(info, info.buffer);
		select(info.id);
	} catch (error) {
		notice = error.message;
		render();
	}
}

async function close(id) {
	const view = views.get(id);
	view?.term.dispose();
	view?.box.remove();
	views.delete(id);
	await kalem.call("close", { id });
	if (active === id) active = [...views.keys()].at(-1) ?? null;
	if (active) select(active);
	else render();
}

async function restart(id) {
	const old = views.get(id);
	const info = await kalem.call("restart", { id, ...size() });
	old?.term.dispose();
	old?.box.remove();
	views.delete(id);
	attach(info, info.buffer);
	select(info.id);
}

async function chooser() {
	const folders = await kalem.call("folders");
	return el("div", { class: "tm-chooser", role: "menu" }, [
		el("div", { class: "k-small k-muted", text: t("Open a terminal in") }),
		...folders.map((folder) => el("button", { class: "tm-choice", type: "button", role: "menuitem", onclick: () => open(folder), title: folder }, [icon("folder"), el("span", { text: folder })])),
	]);
}

async function render() {
	if (held(render)) return;
	const tabs = [...views.values()].map((view) =>
		el("div", { class: "tm-tab", role: "tab", "aria-selected": String(view.info.id === active), "data-ended": String(!view.info.alive), title: `${view.info.cwd} · ${view.info.mode}` }, [
			el("button", { class: "tm-tab-name", type: "button", onclick: () => select(view.info.id) }, [icon("terminal"), el("span", { text: view.info.title })]),
			el("button", { class: "tm-tab-close", type: "button", "aria-label": t("Close {0}", view.info.title), title: t("Close"), onclick: () => close(view.info.id) }, [icon("close")]),
		]),
	);
	const current = views.get(active);
	mount(
		chrome,
		el("div", { class: "tm-bar" }, [
			el("div", { class: "tm-tabs", role: "tablist", "aria-label": t("Terminals") }, tabs),
			iconButton("plus", t("New terminal"), () => open()),
			iconButton("down", t("New terminal in…"), async () => {
				choosing = !choosing;
				await render();
			}),
			el("span", { class: "k-spacer" }),
			current && !current.info.alive ? iconButton("refresh", t("Start again"), () => restart(current.info.id)) : null,
			current ? iconButton("eraser", t("Clear"), () => (current.term.clear(), current.term.focus())) : null,
		]),
		choosing ? await chooser() : null,
		notice ? el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("span", { text: notice })]) : null,
		views.size === 0
			? el("div", { class: "k-empty" }, [
					el("div", { class: "k-empty-icon" }, [icon("terminal")]),
					el("strong", { text: t("No terminal is open") }),
					el("button", { class: "k-button primary", type: "button", onclick: () => open() }, [icon("plus"), el("span", { text: t("New terminal") })]),
				])
			: null,
	);
	stage.hidden = views.size === 0;
}

/** The terminals opened by the command, which come before the pane opens one of its own. */
let asked = 0;
let openedItself = Number.NEGATIVE_INFINITY;

kalem.onMessage((message) => {
	if (message.type === "output") {
		const view = views.get(message.id);
		if (view) write(view, message.data);
	} else if (message.type === "exit" || message.type === "list") {
		for (const info of message.terminals ?? []) {
			const view = views.get(info.id);
			if (view) view.info = { ...view.info, ...info };
		}
		if (message.type === "exit" && views.has(message.id)) views.get(message.id).info.alive = false;
		render();
	} else if (message.type === "new") {
		asked++;
		// The command that shows the pane asks for a terminal too: the one just opened is it.
		if (message.cwd || performance.now() - openedItself > 3000) open(message.cwd ?? undefined);
		openedItself = Number.NEGATIVE_INFINITY;
	}
});

kalem.onSettingsChanged(async () => {
	const next = (await kalem.call("fontSize")).fontSize;
	if (next === fontSize) return;
	fontSize = next;
	for (const view of views.values()) view.term.options.fontSize = fontSize;
	fitActive();
});

const first = await kalem.call("list");
fontSize = first.fontSize;
for (const info of first.terminals) attach(info, info.buffer);
if (first.terminals.length > 0) select(first.terminals.at(-1).id);
else if (asked === 0) {
	openedItself = performance.now();
	await open();
}
