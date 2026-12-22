import { button, copyText, el, held, icon, mount } from "./dom.js";

const css = (name, fallback) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;

function theme() {
	const dark = document.documentElement.dataset.theme === "dark";
	return {
		background: css("--k-bg", dark ? "#1b1b1b" : "#ffffff"),
		foreground: css("--k-text", dark ? "#e6e6e6" : "#1f1f1f"),
		cursor: css("--k-accent", "#0f766e"),
		selectionBackground: dark ? "#3b5a7a" : "#b5d4f5",
		...(dark
			? { black: "#3a3a3a", red: "#f0736e", green: "#7cc77a", yellow: "#e5c06a", blue: "#6fa8f0", magenta: "#d28ad8", cyan: "#5ec4c4", white: "#d6d6d6", brightBlack: "#7a7a7a" }
			: { black: "#1f1f1f", red: "#c4302b", green: "#2f7d32", yellow: "#946300", blue: "#1f5fbf", magenta: "#9a3fa3", cyan: "#0f7a7a", white: "#d0d0d0", brightBlack: "#6b6b6b" }),
	};
}

/** A shell in a pod's container (kubectl exec), in a real terminal when python3 is there. */
export function startShell(kalem, t, app) {
	let data = null;
	let containers = [];
	let mode = "pty";
	let alive = false;
	let status = "";
	let line = "";
	const box = el("div", { class: "kb-term" });
	const bar = el("div", { class: "k-toolbar x-toolbar kb-shell-bar" });
	app.append(bar, box);
	const term = new window.Terminal({ fontFamily: css("--k-mono", "ui-monospace, Menlo, Consolas, monospace"), fontSize: 13, lineHeight: 1.15, cursorBlink: true, scrollback: 5000, theme: theme() });
	const fit = new window.FitAddon.FitAddon();
	term.loadAddon(fit);
	term.open(box);
	new MutationObserver(() => (term.options.theme = theme())).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "style"] });

	let queue = "";
	let busy = false;
	async function send(text) {
		queue += text;
		if (busy) return;
		busy = true;
		while (queue !== "") {
			const chunk = queue;
			queue = "";
			await kalem.call("shellInput", { key: data.key, data: chunk }).catch(() => {});
		}
		busy = false;
	}

	term.onData((input) => {
		if (!alive) return;
		if (mode === "pty") return void send(input);
		for (const char of input) {
			if (char === "\r") {
				term.write("\r\n");
				void send(`${line}\n`);
				line = "";
			} else if (char === "\u007f") {
				if (line) {
					line = line.slice(0, -1);
					term.write("\b \b");
				}
			} else if (char >= " ") {
				line += char;
				term.write(char);
			}
		}
	});
	term.attachCustomKeyEventHandler((event) => {
		if (event.type !== "keydown") return true;
		const mod = event.ctrlKey || event.metaKey;
		if (mod && event.key.toLowerCase() === "c" && (event.shiftKey || term.hasSelection())) {
			if (term.hasSelection()) copyText(term.getSelection());
			term.clearSelection();
			return false;
		}
		return !(mod && event.key.toLowerCase() === "v");
	});

	let size = "";
	new ResizeObserver(() => {
		try {
			fit.fit();
		} catch {
			return;
		}
		const next = `${term.cols}x${term.rows}`;
		if (next !== size && alive && data) {
			size = next;
			void kalem.call("shellResize", { key: data.key, cols: term.cols, rows: term.rows }).catch(() => {});
		}
	}).observe(box);

	async function connect() {
		term.reset();
		status = "";
		try {
			fit.fit();
		} catch {}
		try {
			const started = await kalem.call("shellStart", { key: data.key, context: data.context, namespace: data.namespace, pod: data.name, container: data.container, cols: term.cols, rows: term.rows });
			mode = started.mode;
			alive = true;
			size = `${term.cols}x${term.rows}`;
			if (mode === "pipe") term.write(`\u001b[2m${t("No real terminal here (python3 was not found): each line runs when you press Enter.")}\u001b[0m\r\n`);
		} catch (failure) {
			alive = false;
			status = failure.message;
		}
		render();
		term.focus();
	}

	function render() {
		if (held(render)) return;
		mount(
			bar,
			el("span", { class: "kb-dot", "data-health": alive ? "ok" : "error" }),
			el("strong", { class: "x-title", text: data.name }),
			containers.length > 1
				? el("select", {
						class: "k-select kb-small-select",
						"aria-label": t("Container"),
						onchange: (event) => {
							data = { ...data, container: event.target.value };
							void connect();
						},
					}, containers.map((name) => el("option", { value: name, text: name, selected: name === data.container })))
				: data.container
					? el("span", { class: "k-muted k-small", text: data.container })
					: null,
			el("span", { class: "k-muted k-small", text: `${data.namespace} · ${data.context}` }),
			el("span", { class: "k-spacer" }),
			status ? el("span", { class: "kb-shell-status", role: "status" }, [icon("alert"), el("span", { text: status })]) : null,
			alive ? null : button(t("Connect again"), () => void connect(), "small primary", "refresh"),
		);
	}

	kalem.onMessage((message) => {
		if (!data || message.key !== data.key) return;
		if (message.type === "shell") term.write(mode === "pipe" ? message.data.replace(/\r?\n/g, "\r\n") : message.data);
		else if (message.type === "shellEnd") {
			alive = false;
			status = message.error || t("The shell ended (exit {0}).", message.code ?? "?");
			term.write(`\r\n\u001b[2m${status}\u001b[0m\r\n`);
			render();
		}
	});

	kalem.onEditorData(async (next) => {
		data = next;
		try {
			const pod = await kalem.call("get", { context: next.context, namespace: next.namespace, kind: "pods", name: next.name });
			containers = (pod.spec?.containers ?? []).map((each) => each.name);
			if (!data.container && containers.length > 0) data = { ...data, container: containers[0] };
		} catch {
			containers = [];
		}
		render();
		await connect();
	});
}
