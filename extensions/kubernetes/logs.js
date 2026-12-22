import { button, copyText, el, held, icon, iconButton, mount } from "./dom.js";

const MAX_LINES = 20_000;
const LEVEL = /\b(FATAL|ERROR|ERR|SEVERE|PANIC|WARN(?:ING)?|INFO|DEBUG|TRACE)\b/i;
const levelOf = (line) => {
	const found = LEVEL.exec(line)?.[1]?.toUpperCase();
	if (!found) return /\bException\b|^\s+at |Traceback/.test(line) ? "error" : "";
	if (/FATAL|ERR|SEVERE|PANIC/.test(found)) return "error";
	if (found.startsWith("WARN")) return "warn";
	return found.toLowerCase();
};

/** A logs tab: the lines of a pod (or of every pod of a workload), followed as they come. */
export function startLogs(kalem, t, app) {
	let data = null;
	let containers = [];
	let lines = [];
	let partial = "";
	let following = false;
	let ended = "";
	let error = "";
	let command = "";
	const options = { container: "", previous: false, timestamps: false, tail: "500", filter: "", only: true, wrap: false, stick: true };
	const list = el("div", { class: "kb-log", role: "log" });
	let pendingDraw = 0;

	async function start() {
		lines = [];
		partial = "";
		ended = "";
		error = "";
		following = true;
		render();
		try {
			const started = await kalem.call("logsStart", {
				key: data.key,
				context: data.context,
				namespace: data.namespace,
				kind: data.kind,
				name: data.name,
				container: options.container,
				previous: options.previous,
				timestamps: options.timestamps,
				tail: options.tail === "all" ? 100_000 : Number(options.tail),
			});
			command = started.args;
		} catch (failure) {
			following = false;
			error = failure.message;
		}
		render();
	}

	async function stop() {
		await kalem.call("logsStop", { key: data.key });
		following = false;
		ended = t("Stopped.");
		render();
	}

	function add(text) {
		const parts = (partial + text).split("\n");
		partial = parts.pop() ?? "";
		lines.push(...parts.map((line) => line.replace(/\r$/, "")));
		if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
		if (!pendingDraw) pendingDraw = requestAnimationFrame(() => ((pendingDraw = 0), draw()));
	}

	function matcher() {
		const needle = options.filter.trim();
		if (needle === "") return null;
		try {
			return new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
		} catch {
			return null;
		}
	}

	function lineNode(line, pattern) {
		const level = levelOf(line);
		const node = el("div", { class: "kb-line", "data-level": level });
		const prefix = /^\[(pod\/[^\]]+)\]\s?/.exec(line);
		let rest = line;
		if (prefix) {
			node.append(el("span", { class: "kb-prefix", text: prefix[1].replace(/^pod\//, "") }));
			rest = line.slice(prefix[0].length);
		}
		if (!pattern) node.append(rest);
		else {
			let at = 0;
			for (const match of rest.matchAll(pattern)) {
				node.append(rest.slice(at, match.index), el("mark", { text: match[0] }));
				at = match.index + match[0].length;
			}
			node.append(rest.slice(at));
		}
		return node;
	}

	function draw() {
		const pattern = matcher();
		const shown = pattern && options.only ? lines.filter((line) => (pattern.lastIndex = 0, pattern.test(line))) : lines;
		const visible = shown.slice(-5000);
		list.replaceChildren(...visible.map((line) => lineNode(line, pattern && (pattern.lastIndex = 0, pattern))));
		list.classList.toggle("wrap", options.wrap);
		const count = app.querySelector(".kb-log-count");
		if (count) count.textContent = pattern ? t("{0} of {1} lines", shown.length, lines.length) : t("{0} lines", lines.length);
		if (options.stick) list.scrollTop = list.scrollHeight;
	}

	function render() {
		if (held(render)) return;
		if (!data) return;
		const scroll = list.scrollTop;
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar kb-log-bar" }, [
				following ? button(t("Stop"), () => void stop(), "small stop", "stop") : button(t("Follow"), () => void start(), "small go", "play"),
				containers.length > 1
					? el("select", {
							class: "k-select kb-small-select",
							"aria-label": t("Container"),
							onchange: (event) => {
								options.container = event.target.value;
								void start();
							},
						}, [el("option", { value: "", text: t("All containers"), selected: options.container === "" }), ...containers.map((name) => el("option", { value: name, text: name, selected: name === options.container }))])
					: null,
				el("select", {
					class: "k-select kb-small-select",
					"aria-label": t("Lines"),
					title: t("How many of the last lines to start with"),
					onchange: (event) => {
						options.tail = event.target.value;
						void start();
					},
				}, ["100", "500", "2000", "10000", "all"].map((value) => el("option", { value, text: value === "all" ? t("All lines") : t("Last {0}", value), selected: value === options.tail }))),
				el("label", { class: "k-check k-small" }, [el("input", { type: "checkbox", checked: options.previous, onchange: (event) => ((options.previous = event.target.checked), void start()) }), el("span", { text: t("Previous container"), title: t("The logs of the container before its last restart") })]),
				el("label", { class: "k-check k-small" }, [el("input", { type: "checkbox", checked: options.timestamps, onchange: (event) => ((options.timestamps = event.target.checked), void start()) }), el("span", { text: t("Timestamps") })]),
				el("input", {
					class: "k-input kb-log-filter",
					type: "search",
					placeholder: t("Search"),
					"aria-label": t("Search the logs"),
					value: options.filter,
					oninput: (event) => {
						options.filter = event.target.value;
						draw();
					},
				}),
				el("label", { class: "k-check k-small" }, [el("input", { type: "checkbox", checked: options.only, onchange: (event) => ((options.only = event.target.checked), draw()) }), el("span", { text: t("Only matching") })]),
				el("span", { class: "k-spacer" }),
				el("span", { class: "k-muted k-small kb-log-count" }),
				iconButton("wrap", t("Wrap lines"), () => ((options.wrap = !options.wrap), draw()), { "aria-pressed": String(options.wrap) }),
				iconButton("down", t("Jump to the end"), () => ((options.stick = true), draw())),
				iconButton("copy", t("Copy the lines shown"), () => copyText([...list.children].map((node) => node.textContent).join("\n"))),
				iconButton("eraser", t("Clear"), () => ((lines = []), draw())),
			]),
			error ? el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("span", { text: error })]) : null,
			list,
			el("div", { class: "kb-log-status k-small k-muted", title: command }, [following ? el("span", { class: "kb-live", text: t("Following {0} in {1}", data.name, data.namespace) }) : el("span", { text: ended || t("Not following.") })]),
		);
		list.scrollTop = scroll;
		draw();
	}

	list.addEventListener("scroll", () => {
		options.stick = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
	});

	kalem.onMessage((message) => {
		if (!data || message.key !== data.key) return;
		if (message.type === "logs") add(message.text);
		else if (message.type === "logsEnd") {
			if (partial) add("\n");
			following = false;
			if (message.error) error = message.error;
			ended = message.code === 0 ? t("The log ended (the container stopped, or nothing more is written).") : t("Stopped.");
			render();
		}
	});

	kalem.onEditorData(async (next) => {
		const changed = !data || data.key !== next.key;
		data = next;
		options.container = next.container ?? "";
		if (next.kind === "pods") {
			try {
				const pod = await kalem.call("get", { context: next.context, namespace: next.namespace, kind: "pods", name: next.name });
				containers = (pod.spec?.containers ?? []).map((each) => each.name);
				if (!options.container && containers.length === 1) options.container = containers[0];
			} catch {
				containers = [];
			}
		}
		if (changed || !following) await start();
	});
}
