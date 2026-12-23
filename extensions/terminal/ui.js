import { copyText, el, held, icon, iconButton, mount, plainErrors } from "./dom.js";
import { translator } from "./i18n.js";

const kalem = window.kalem;
plainErrors(kalem);
const t = translator(kalem.language);
const app = document.getElementById("app");
document.documentElement.lang = kalem.language;

/** id → { info, term, fit, box, line } */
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

/** Pipes, not a terminal: the line is edited here and goes to the shell on Enter. */
function lineEditor(view) {
	const history = [];
	let back = 0;
	const redraw = () => view.term.write(`\r\u001b[K${view.prompt}${view.line}`);
	return (data) => {
		for (const char of data) {
			if (char === "\r" || char === "\n") {
				view.term.write("\r\n");
				const line = view.line;
				if (line.trim() && history.at(-1) !== line) history.push(line);
				back = 0;
				view.line = "";
				view.waiting = true;
				send(view.info.id, `${line}\n`);
			} else if (char === "\u007f" || char === "\b") {
				if (view.line.length > 0) {
					view.line = view.line.slice(0, -1);
					view.term.write("\b \b");
				}
			} else if (char === "\u0003") {
				view.term.write("^C\r\n");
				view.line = "";
				redraw();
			} else if (char === "\u000c") {
				view.term.clear();
				redraw();
			} else if (char >= " " || char === "\t") {
				view.line += char;
				view.term.write(char);
			}
		}
		const arrow = data === "\u001b[A" ? 1 : data === "\u001b[B" ? -1 : 0;
		if (arrow !== 0 && history.length > 0) {
			back = Math.max(0, Math.min(history.length, back + arrow));
			view.line = back === 0 ? "" : history[history.length - back];
			redraw();
		}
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
	const view = { info, term, fit, box, line: "", prompt: "", waiting: false };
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
	const pipeInput = info.mode === "pipe" ? lineEditor(view) : null;
	term.onData((data) => (pipeInput ? pipeInput(data) : send(info.id, data)));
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
		view.waiting = false;
		return `\u001b[0m${view.prompt}`;
	});
	view.term.write(text);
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
