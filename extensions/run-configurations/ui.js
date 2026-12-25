import { icon } from "./dom.js";
import { translator } from "./i18n.js";

const $ = (id) => document.getElementById(id);
const kalem = window.kalem;
const t = translator(kalem.language);

const TYPE_MARKS = {
	command: "$",
	npm: "N",
	maven: "M",
	gradle: "G",
	application: "J",
	jar: "J",
	tomcat: "T",
	compound: "⧉",
};

const view = {
	selected: $("selected"),
	mark: $("selected-mark"),
	run: $("run"),
	edit: $("edit"),
	rerun: $("rerun"),
	stop: $("stop"),
	hotswap: $("hotswap"),
	open: $("open"),
	follow: $("follow"),
	clear: $("clear"),
	message: $("message"),
	console: $("console"),
	tabs: $("tabs"),
	head: $("head"),
	output: $("output"),
	editor: $("editor"),
	add: $("add"),
	copy: $("copy"),
	copyTo: $("copy-to"),
	remove: $("remove"),
	configs: $("configs"),
	form: $("form"),
	problems: $("problems"),
	cancel: $("cancel"),
	save: $("save"),
};

let state = { folder: null, configurations: [], broken: null, selected: null, types: {}, sessions: [] };
let current = null;
const outputs = new Map();
let draft = null;
let draftIndex = 0;

const el = (tag, props = {}, children = []) => {
	const element = document.createElement(tag);
	for (const [key, value] of Object.entries(props)) {
		if (key === "class") element.className = value;
		else if (key === "text") element.textContent = value;
		else if (key.startsWith("on")) element.addEventListener(key.slice(2), value);
		else if (value !== undefined && value !== null && value !== false)
			element.setAttribute(key, value === true ? "" : value);
	}
	element.append(...children);
	return element;
};

const say = (text, error = false) => {
	view.message.textContent = text;
	view.message.classList.toggle("error", error);
};

const attempt = async (work) => {
	try {
		say("");
		return await work();
	} catch (error) {
		say(error.message, true);
		return undefined;
	}
};

// --- Output, with the colours of ANSI escapes ----------------------------------------

const ESC = String.fromCharCode(27);
const SGR_SPLIT = new RegExp(`(${ESC}\\[[0-9;]*m)`);
const SGR = new RegExp(`^${ESC}\\[([0-9;]*)m$`);
const OTHER_ESCAPES = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g");

const COLORS = ["#555", "#c33", "#2a8a2a", "#b58900", "#2f6fd0", "#a3a", "#1a9a9a", "#888"];
const BRIGHT = ["#777", "#e55", "#3c3", "#d9a400", "#59f", "#c6c", "#2bb", "#aaa"];
let style = { color: null, bold: false };

/** Programs write their logs to stderr too (Tomcat does): only errors are red there. */
function levelOf(line) {
	if (/\b(?:SEVERE|ERROR|FATAL)\b|Exception\b|^\s+at |^Caused by:|\bnpm ERR!/.test(line))
		return "stderr";
	if (/\bWARN(?:ING)?\b/.test(line)) return "warning";
	return "plain";
}

function appendText(target, stream, text) {
	const parts = text.split(SGR_SPLIT);
	for (const part of parts) {
		const sgr = SGR.exec(part);
		if (sgr !== null) {
			for (const code of (sgr[1] || "0").split(";").map(Number)) {
				if (code === 0) style = { color: null, bold: false };
				else if (code === 1) style.bold = true;
				else if (code === 22) style.bold = false;
				else if (code === 39) style.color = null;
				else if (code >= 30 && code <= 37) style.color = COLORS[code - 30];
				else if (code >= 90 && code <= 97) style.color = BRIGHT[code - 90];
			}
			continue;
		}
		const clean = part.replace(OTHER_ESCAPES, "").replace(/\r(?!\n)/g, "");
		if (clean === "") continue;
		const pieces = stream === "stderr" ? clean.split(/(?<=\n)/) : [clean];
		for (const piece of pieces) {
			const kind = stream === "stderr" ? levelOf(piece) : stream;
			const span = el("span", {
				class: [kind, style.bold ? "bold" : ""].join(" ").trim(),
				text: piece,
			});
			if (style.color !== null && kind !== "stderr") span.style.color = style.color;
			target.append(span);
			drawn += piece.length;
		}
	}
}

/** What the page keeps of a run's output: every element of a long one makes each click slower. */
const MAX_PIECES = 12_000;
const MAX_TEXT = 1_500_000;

function remember(id, chunk) {
	const chunks = outputs.get(id);
	chunks.push(chunk);
	chunks.size = (chunks.size ?? 0) + chunk.text.length;
	while (chunks.size > MAX_TEXT && chunks.length > 1) chunks.size -= chunks.shift().text.length;
}

/** How much text is on the page. */
let drawn = 0;

function trimOutput() {
	const pieces = view.output.children;
	// A tenth at a time: not with every line.
	if (pieces.length < MAX_PIECES * 1.1 && drawn < MAX_TEXT * 1.1) return;
	let extra = 0;
	while (extra < pieces.length - 1 && (pieces.length - extra > MAX_PIECES || drawn > MAX_TEXT)) drawn -= pieces[extra++].textContent.length;
	const height = view.output.scrollHeight;
	const range = document.createRange();
	range.setStart(view.output, 0);
	range.setEndBefore(pieces[extra]);
	range.deleteContents();
	view.output.prepend(el("span", { class: "system", text: `${t("The output before this is not shown any more.")}\n` }));
	if (!follow) view.output.scrollTop -= height - view.output.scrollHeight;
}

/** The projects found in the folder, each added with a click. */
function suggested() {
	const box = el("div", { class: "suggested", hidden: true });
	void kalem.call("suggestions").then((found) => {
		if (found.length === 0) return;
		box.hidden = false;
		box.replaceChildren(
			el("span", { class: "k-section-title", text: t("Found in this folder") }),
			...found.map((each) =>
				el(
					"button",
					{
						class: "k-list-item suggestion",
						type: "button",
						title: t("Add this configuration"),
						onclick: async () => {
							const next = await attempt(() => kalem.call("save", { configurations: [...state.configurations, each], selected: each.name }));
							if (next === undefined) return;
							state = next;
							renderSelect();
							showOutput();
						},
					},
					[
						el("span", { class: "type-badge", "data-type": each.type, text: TYPE_MARKS[each.type] ?? "?", "aria-hidden": "true" }),
						el("span", { class: "k-grow", text: each.name }),
						icon("plus"),
					],
				),
			),
		);
	}, () => {});
	return box;
}

const brokenText = () => t("{0} is not valid JSON, perhaps after a merge. Nothing is written to it until it is put right.", state.broken);

function showOutput() {
	const chunks = current === null ? [] : (outputs.get(current) ?? []);
	view.output.replaceChildren();
	drawn = 0;
	style = { color: null, bold: false };
	if (state.broken !== null && current === null) {
		view.output.append(
			el("div", { class: "k-empty" }, [
				el("strong", { text: t("The configurations cannot be read") }),
				el("p", { text: brokenText() }),
				el("button", { class: "k-button", type: "button", onclick: () => void refresh() }, [icon("refresh"), document.createTextNode(t("Read again"))]),
			]),
		);
		return;
	}
	if (current === null) {
		const none = state.configurations.length === 0;
		view.output.append(
			el("div", { class: "k-empty" }, [
				el("span", { class: "k-empty-icon" }, [icon("play")]),
				el("strong", { text: none ? t("No run configurations yet") : t("Nothing has run yet") }),
				el("p", { text: none ? t("Tomcat, Java, Maven, Gradle, npm or any command: set it up once, run it in a click.") : t("Run a configuration: its output shows here.") }),
				none && state.folder !== null
					? el("button", { class: "k-button primary", type: "button", onclick: () => void openEditor() }, [icon("plus"), document.createTextNode(t("Add a configuration"))])
					: null,
				none ? suggested() : null,
			].filter(Boolean)),
		);
		return;
	}
	for (const chunk of chunks) appendText(view.output, chunk.stream, chunk.text);
	trimOutput();
	view.output.scrollTop = view.output.scrollHeight;
}

const sessionOf = (id) => state.sessions.find((each) => each.id === id);
let follow = true;

function statusText(session) {
	if (session.status === "running") return t("Running");
	if (session.status === "stopped") return t("Stopped");
	return t("{0}, exit code {1}", t(session.status), session.code);
}

function elapsed(ms) {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds} s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
	return `${Math.floor(seconds / 3600)} h ${Math.floor(seconds / 60) % 60} min`;
}

async function choose(id) {
	current = id;
	if (id !== null && !outputs.has(id)) outputs.set(id, (await kalem.call("output", id)) ?? []);
	follow = true;
	renderTabs();
	renderSession();
	showOutput();
}

const stopSession = (id) => void attempt(() => kalem.call("stop", id));

function renderTabs() {
	view.tabs.replaceChildren(
		...state.sessions.map((session) => {
			const running = session.status === "running";
			return el(
				"div",
				{
					class: "tab",
					role: "tab",
					tabindex: "0",
					"aria-selected": String(session.id === current),
					"data-session": session.id,
					"data-child": session.parent !== null,
					title: statusText(session),
					onclick: () => void choose(session.id),
					onkeydown: (event) => {
						if (event.key === "Enter" || event.key === " ") void choose(session.id);
					},
				},
				[
					el("span", { class: "dot", "data-status": session.status }),
					el("span", { class: "tab-name", text: session.name }),
					...(session.hotSwap
						? [
								el("span", { class: "tab-hot", title: t("Hot swap"), "aria-hidden": "true" }, [
									icon("bolt"),
								]),
							]
						: []),
					running
						? el(
								"button",
								{
									type: "button",
									class: "tab-action stop",
									title: t("Stop {0}", session.name),
									"aria-label": t("Stop {0}", session.name),
									onclick: (event) => {
										event.stopPropagation();
										stopSession(session.id);
									},
								},
								[icon("stop")],
							)
						: el(
								"button",
								{
									type: "button",
									class: "tab-action close",
									title: t("Close"),
									"aria-label": t("Close {0}", session.name),
									onclick: (event) => {
										event.stopPropagation();
										void forget(session.id);
									},
								},
								[icon("close")],
							),
				],
			);
		}),
	);
}

/** The tools at the side act on the open tab, never on the configuration chosen above. */
function renderTools() {
	const session = sessionOf(current);
	const running = session?.status === "running";
	const hot = session?.hotSwap ?? null;
	view.rerun.disabled =
		session === undefined || !state.configurations.some((each) => each.name === session.name);
	view.rerun.title = session ? t("Rerun {0} (Ctrl+F5)", session.name) : t("Rerun");
	view.stop.disabled = !running;
	view.stop.title = running ? t("Stop {0} (Ctrl+F2)", session.name) : t("Stop");
	view.hotswap.hidden = hot === null;
	view.hotswap.disabled = !running || hot === null || hot.busy || !hot.available;
	view.hotswap.classList.toggle("busy", hot?.busy === true);
	view.hotswap.title = session
		? t(
				"Hot swap: compile the changes of {0} and reload them without a restart (Ctrl+F10)",
				session.name,
			)
		: t("Hot swap");
	view.open.disabled = !session?.url;
	view.open.title = session?.url ? t("Open {0}", session.url) : t("Open in the browser");
	view.clear.disabled = session === undefined;
	view.follow.setAttribute("aria-pressed", String(follow));
}

function renderHead() {
	const session = sessionOf(current);
	view.head.hidden = session === undefined;
	if (session === undefined) {
		view.head.replaceChildren();
		return;
	}
	const hot = session.hotSwap;
	view.head.replaceChildren(
		el("span", {
			class: "type-badge",
			"data-type": session.type,
			text: TYPE_MARKS[session.type] ?? "?",
			"aria-hidden": "true",
		}),
		el("strong", { class: "head-name", text: session.name }),
		el("span", { class: "head-status", "data-status": session.status, text: statusText(session) }),
		el("span", { class: "head-time", "data-started": session.startedAt }),
		...(session.url
			? [
					el("button", {
						type: "button",
						class: "head-link",
						text: session.url,
						onclick: () => void kalem.call("open", session.url),
					}),
				]
			: []),
		el("span", { class: "spacer" }),
		...(hot
			? [
					el(
						"span",
						{
							class: "hot-chip",
							"data-mode": hot.mode,
							"data-busy": hot.busy,
							title:
								hot.mode === "full"
									? t(
											"JetBrains Runtime: changed, new and renamed methods and fields are reloaded.",
										)
									: t(
											"This JVM reloads method bodies only. Choose JetBrains Runtime as the JRE for every change.",
										),
						},
						[
							icon("bolt"),
							el("span", {
								text: [
									hot.busy
										? t("Reloading…")
										: hot.mode === "full"
											? t("Hot swap: every change")
											: t("Hot swap: method bodies"),
									hot.auto ? t("on save") : "",
								]
									.filter(Boolean)
									.join(" · "),
							}),
						],
					),
					...(hot.last
						? [
								el("span", {
									class: `hot-last${hot.last.ok ? "" : " bad"}`,
									text: `${hot.last.text} ${new Date(hot.last.at).toLocaleTimeString()}`,
								}),
							]
						: []),
				]
			: []),
	);
	tick();
}

function tick() {
	if (document.hidden) return;
	const time = view.head.querySelector(".head-time");
	const session = sessionOf(current);
	if (time === null || session === undefined) return;
	time.textContent = session.status === "running" ? elapsed(Date.now() - session.startedAt) : "";
}
setInterval(tick, 1000);

function renderSession() {
	renderTools();
	renderHead();
}

async function forget(id) {
	await kalem.call("forget", id);
	state.sessions = state.sessions.filter((each) => each.id !== id);
	outputs.delete(id);
	if (current === id) current = state.sessions.at(-1)?.id ?? null;
	if (current !== null && !outputs.has(current))
		outputs.set(current, (await kalem.call("output", current)) ?? []);
	renderTabs();
	renderSession();
	showOutput();
}

function renderButtons() {
	const name = view.selected.value;
	const busy = state.sessions.some((each) => each.name === name && each.status === "running");
	view.run.disabled = name === "";
	view.run.replaceChildren(
		icon(busy ? "refresh" : "play"),
		document.createTextNode(busy ? t("Rerun") : t("Run")),
	);
	view.run.title =
		name === "" ? "" : `${busy ? t("Rerun {0}", name) : t("Run {0}", name)} (Shift+F10)`;
	const config = state.configurations.find((each) => each.name === name);
	view.mark.hidden = config === undefined;
	view.mark.dataset.type = config?.type ?? "";
	view.mark.textContent = TYPE_MARKS[config?.type] ?? "";
	view.edit.disabled = state.folder === null || state.broken !== null;
	renderTools();
}

function renderSelect() {
	view.selected.replaceChildren(
		...state.configurations.map((config) =>
			el("option", {
				value: config.name,
				text: `${config.name} — ${t(state.types[config.type]?.title ?? config.type)}`,
			}),
		),
	);
	if (state.selected !== null) view.selected.value = state.selected;
	view.selected.disabled = state.configurations.length === 0;
	if (state.folder === null)
		say(
			t(
				"Open a folder (File › Open Folder): its run configurations are kept in it, in .kalem/run.json.",
			),
		);
	else if (state.broken !== null) say(brokenText(), true);
	renderButtons();
}

let sessionChanges = 0;
const changedAt = new Map();

async function refresh() {
	const asked = sessionChanges;
	const next = await attempt(() => kalem.call("state"));
	if (next === undefined) return;
	// A snapshot asked for before a run's messages came must not undo them.
	const newer = new Map(
		state.sessions.filter((each) => (changedAt.get(each.id) ?? 0) > asked).map((each) => [each.id, each]),
	);
	const listed = new Set(next.sessions.map((each) => each.id));
	state = {
		...next,
		sessions: [
			...next.sessions.map((each) => newer.get(each.id) ?? each),
			...[...newer.values()].filter((each) => !listed.has(each.id)),
		],
	};
	renderSelect();
	renderTabs();
	if (current === null && state.sessions.length > 0) await choose(state.sessions.at(-1).id);
	else {
		renderSession();
		showOutput();
	}
}

const atEnd = () =>
	view.output.scrollHeight - view.output.scrollTop - view.output.clientHeight < 40;

kalem.onMessage((message) => {
	if (message.type === "session") {
		const at = state.sessions.findIndex((each) => each.id === message.session.id);
		changedAt.set(message.session.id, ++sessionChanges);
		if (at !== -1) state.sessions[at] = message.session;
		else state.sessions.push(message.session);
		if (!outputs.has(message.session.id)) {
			outputs.set(message.session.id, []);
			if (message.session.parent === null || current === null) {
				current = message.session.id;
				follow = true;
				showOutput();
			}
		}
		renderTabs();
		renderButtons();
		renderHead();
	} else if (message.type === "output") {
		const chunks = outputs.get(message.session);
		if (chunks === undefined) return;
		remember(message.session, { stream: message.stream, text: message.text });
		if (message.session === current) {
			if (view.output.querySelector(".k-empty")) view.output.replaceChildren();
			appendText(view.output, message.stream, message.text);
			trimOutput();
			if (follow) view.output.scrollTop = view.output.scrollHeight;
		}
	} else if (message.type === "edit") {
		void openEditor();
	} else if (message.type === "workspace") {
		if (draft !== null) closeEditor();
		artifactCache = null;
		void refresh().then(() =>
			say(state.folder === null ? "" : t("The configurations of {0}.", state.folder)),
		);
	}
});

view.output.addEventListener("scroll", () => {
	if (follow === atEnd()) return;
	follow = atEnd();
	renderTools();
});

view.selected.addEventListener("change", () => {
	state.selected = view.selected.value;
	void kalem.call("select", view.selected.value);
	renderButtons();
});

const runSelected = () => {
	if (view.selected.value !== "") void attempt(() => kalem.call("run", view.selected.value));
};
const rerunCurrent = () => {
	const session = sessionOf(current);
	if (session !== undefined && !view.rerun.disabled)
		void attempt(() => kalem.call("run", session.name));
};
const stopCurrent = () => {
	const session = sessionOf(current);
	if (session?.status === "running") stopSession(session.id);
};
const hotSwapCurrent = () => {
	const session = sessionOf(current);
	if (session?.hotSwap && !view.hotswap.disabled)
		void attempt(() => kalem.call("hotswap", session.id));
};

view.run.addEventListener("click", runSelected);
view.rerun.addEventListener("click", rerunCurrent);
view.stop.addEventListener("click", stopCurrent);
view.hotswap.addEventListener("click", hotSwapCurrent);
view.open.addEventListener("click", () => {
	const url = sessionOf(current)?.url;
	if (url) void attempt(() => kalem.call("open", url));
});
view.follow.addEventListener("click", () => {
	follow = true;
	view.output.scrollTop = view.output.scrollHeight;
	renderTools();
});
view.clear.addEventListener("click", () => {
	if (current !== null) outputs.set(current, []);
	showOutput();
});
view.edit.addEventListener("click", () => void openEditor());

document.addEventListener("keydown", (event) => {
	if (draft !== null) return;
	const ctrl = event.ctrlKey || event.metaKey;
	const action =
		event.key === "F10" && event.shiftKey
			? runSelected
			: event.key === "F10" && ctrl
				? hotSwapCurrent
				: event.key === "F2" && ctrl
					? stopCurrent
					: event.key === "F5" && ctrl
						? rerunCurrent
						: null;
	if (action === null) return;
	event.preventDefault();
	action();
});

// --- The configurations' editor --------------------------------------------------------

const clone = (value) => JSON.parse(JSON.stringify(value));

function uniqueName(base) {
	const names = new Set(draft.map((each) => each.name));
	if (!names.has(base)) return base;
	for (let i = 2; ; i++) if (!names.has(`${base} (${i})`)) return `${base} (${i})`;
}

function newConfig(type) {
	const config = { name: uniqueName(t(state.types[type].title)), type };
	for (const field of state.types[type].fields)
		if (field.default !== undefined) config[field.key] = field.default;
	return config;
}

async function openEditor() {
	await refresh();
	artifactCache = null;
	if (state.folder === null || state.broken !== null) return;
	draft = clone(state.configurations);
	draftIndex = Math.max(
		0,
		draft.findIndex((each) => each.name === view.selected.value),
	);
	view.add.replaceChildren(
		el("option", { value: "", text: t("+ Add…") }),
		...Object.entries(state.types).map(([id, type]) =>
			el("option", { value: id, text: t(type.title) }),
		),
	);
	view.problems.textContent = "";
	void fillCopyTargets();
	view.console.hidden = true;
	view.editor.hidden = false;
	renderList();
	renderForm();
}

function closeEditor() {
	draft = null;
	view.editor.hidden = true;
	view.console.hidden = false;
}

function renderList() {
	view.configs.replaceChildren(
		...draft.map((config, index) =>
			el(
				"li",
				{
					"data-selected": index === draftIndex,
					onclick: () => {
						draftIndex = index;
						renderList();
						renderForm();
					},
				},
				[
					el("span", {
						class: "type-badge",
						"data-type": config.type,
						text: TYPE_MARKS[config.type] ?? "?",
					}),
					el("span", { class: "config-text" }, [
						el("span", { class: "config-name", text: config.name || t("(no name)") }),
						el("small", { text: t(state.types[config.type]?.title ?? config.type) }),
					]),
				],
			),
		),
	);
	view.copy.disabled = view.remove.disabled = view.copyTo.disabled = draft.length === 0;
}

function field(label, control, id) {
	return [el("label", { class: "title", for: id, text: label }), control];
}

let fieldCount = 0;

function renderForm() {
	view.form.replaceChildren();
	const config = draft[draftIndex];
	if (config === undefined) {
		view.form.append(el("p", { class: "empty", text: t("Add a configuration with + Add…") }));
		return;
	}
	const type = state.types[config.type];
	const set = (key, value) => {
		config[key] = value;
		if (key === "name") renderList();
	};

	const input = (key, attrs = {}) => {
		const id = `f${++fieldCount}`;
		const control = el("input", { id, name: key, type: "text", spellcheck: "false", ...attrs });
		control.value = config[key] ?? "";
		control.addEventListener("input", () =>
			set(key, attrs.type === "number" ? Number(control.value) : control.value),
		);
		return [id, control];
	};

	const [nameId, name] = input("name");
	view.form.append(...field(t("Name"), el("div", { class: "field" }, [name]), nameId));

	if (config.type === "tomcat") renderTomcat(config, set, input);
	else
		for (const spec of type.fields) {
			let id;
			let control;
			if (spec.kind === "checkbox") {
				[id, control] = input(spec.key, { type: "checkbox" });
				control.checked = config[spec.key] ?? spec.default ?? false;
				control.addEventListener("change", () => set(spec.key, control.checked));
				view.form.append(
					el("span"),
					el("label", { class: "field" }, [control, el("span", { text: t(spec.label) })]),
				);
				if (spec.hint)
					view.form.append(el("span"), el("small", { class: "hint", text: t(spec.hint) }));
				continue;
			}
			if (spec.kind === "textarea" || spec.kind === "env") {
				id = `f${++fieldCount}`;
				control = el("textarea", {
					id,
					name: spec.key,
					spellcheck: "false",
					placeholder: t(spec.placeholder ?? ""),
				});
				control.value = config[spec.key] ?? "";
				control.addEventListener("input", () => set(spec.key, control.value));
			} else if (spec.kind === "select") {
				id = `f${++fieldCount}`;
				control = el(
					"select",
					{ id, name: spec.key },
					spec.options.map((option) => el("option", { value: option, text: option })),
				);
				control.value = config[spec.key] ?? spec.default ?? spec.options[0];
				control.addEventListener("change", () => set(spec.key, control.value));
			} else if (spec.kind === "configurations") {
				id = `f${++fieldCount}`;
				control = checklist(config, spec.key, id);
			} else {
				[id, control] = input(spec.key, {
					type: spec.kind === "number" ? "number" : "text",
					placeholder: t(spec.placeholder ?? ""),
					...(spec.kind === "script" ? { list: `scripts-${fieldCount + 1}` } : {}),
				});
			}
			const children = [control];
			if (spec.kind === "folder" || spec.kind === "file") {
				children.push(
					el("button", {
						type: "button",
						text: "…",
						title: t("Browse"),
						onclick: async () => {
							const path = await attempt(() =>
								kalem.call("pick", { folder: spec.kind === "folder", title: t(spec.label) }),
							);
							if (path) {
								control.value = path;
								set(spec.key, path);
							}
						},
					}),
				);
			}
			if (spec.kind === "script") {
				const list = el("datalist", { id: control.getAttribute("list") });
				children.push(list);
				void kalem.call("scripts", { workingDir: config.workingDir }).then((scripts) => {
					list.replaceChildren(...scripts.map((script) => el("option", { value: script })));
				});
			}
			view.form.append(
				...field(
					t(spec.label) + (spec.required ? " *" : ""),
					el("div", { class: "field" }, children),
					id,
				),
			);
		}

	if (config.type !== "compound") {
		view.form.append(el("h3", { text: t("Before launch") }));
		const id = `f${++fieldCount}`;
		view.form.append(...field(t("Run first"), checklist(config, "beforeLaunch", id), id));
	}
}

// --- Tomcat, laid out as IntelliJ IDEA's Run/Debug Configurations dialog --------------

let tomcatTab = "server";
let deploySelected = 0;
let artifactCache = null;
const versions = new Map();

let lastScan = { artifacts: [], poms: [], roots: [] };

/** The web artifacts of the configuration's working directory and the open folders. */
async function artifacts(config, force = false) {
	if (artifactCache === null || force) {
		lastScan = (await attempt(() =>
			kalem.call("artifacts", { workingDir: config?.workingDir ?? "" }),
		)) ?? { artifacts: [], poms: [], roots: [] };
		artifactCache = lastScan.artifacts;
	}
	return artifactCache;
}

const contextOf = (artifact) =>
	`/${artifact.path
		.split("/")
		.pop()
		.replace(/\.war$/i, "")}`;

const deploymentOf = (artifact) => ({
	artifact: artifact.path,
	id: artifact.id,
	kind: artifact.kind,
	module: artifact.module,
	...(artifact.project ? { project: artifact.project } : {}),
	build: artifact.build,
	context: contextOf(artifact),
});

/** The artifact IntelliJ would fix "No artifacts marked for deployment" with: an exploded WAR first. */
const bestArtifact = (list) => list.find((each) => each.kind === "exploded") ?? list[0] ?? null;

function tomcatDeployments(config) {
	if (!Array.isArray(config.deployments)) {
		config.deployments =
			String(config.artifact ?? "").trim() === ""
				? []
				: [{ artifact: config.artifact, context: config.contextPath ?? "/" }];
		delete config.artifact;
		delete config.contextPath;
	}
	return config.deployments;
}

const deployIcon = (deployment) =>
	el("span", { class: `ij-artifact-icon ${deployment.kind ?? "external"}` }, [
		icon(deployment.kind === "exploded" ? "folder" : deployment.kind === "war" ? "globe" : "file"),
	]);

function ijRow(label, control, id) {
	return el("div", { class: "ij-row" }, [
		el("label", { class: "ij-label", for: id, text: label }),
		control,
	]);
}

function ijGroup(title, children) {
	return el("div", { class: "ij-group" }, [
		el("div", { class: "ij-group-title" }, [el("span", { text: title })]),
		el("div", { class: "ij-group-body" }, children),
	]);
}

function renderTomcat(config, set, input) {
	const deployments = tomcatDeployments(config);
	const urlPlaceholder = () => {
		const path = String(deployments[0]?.context ?? "/").replace(/^\/+|\/+$/g, "");
		return `http://localhost:${Number(config.httpPort) || 8080}/${path === "" ? "" : `${path}/`}`;
	};
	const tabs = el(
		"div",
		{ class: "ij-tabs", role: "tablist" },
		[
			["server", t("Server")],
			["deployment", t("Deployment")],
			["startup", t("Startup/Connection")],
		].map(([id, label]) =>
			el("button", {
				type: "button",
				role: "tab",
				class: "ij-tab",
				"data-tab": id,
				"aria-selected": String(tomcatTab === id),
				text: label,
				onclick: () => {
					tomcatTab = id;
					renderForm();
				},
			}),
		),
	);
	const panel = el("div", { class: "ij-panel", role: "tabpanel" });
	view.form.append(el("div", { class: "ij-wrap" }, [tabs, panel]));

	const browse = (control, key, folder, title) =>
		el(
			"button",
			{
				type: "button",
				class: "ij-browse",
				title: t("Browse"),
				"aria-label": `${t("Browse")}: ${title}`,
				onclick: async () => {
					const path = await attempt(() => kalem.call("pick", { folder, title }));
					if (path) {
						control.value = path;
						set(key, path);
						control.dispatchEvent(new Event("change"));
					}
				},
			},
			[icon("folder")],
		);

	if (tomcatTab === "server") {
		const [homeId, home] = input("tomcatHome", { placeholder: "C:/tools/apache-tomcat-11.0" });
		const version = el("span", { class: "ij-version" });
		const showVersion = async () => {
			const path = home.value.trim();
			if (path === "") {
				version.textContent = "";
				return;
			}
			if (!versions.has(path))
				versions.set(path, await kalem.call("tomcatVersion", { home: path }).catch(() => null));
			const found = versions.get(path);
			version.textContent = found ? `Tomcat ${found}` : t("Not a Tomcat folder");
			version.classList.toggle("bad", !found);
			const defaultName = t(state.types.tomcat.title);
			if (
				found &&
				(config.name === defaultName || /^Tomcat [\d.]+(-M\d+)?( \(\d+\))?$/.test(config.name))
			) {
				const before = config.name;
				config.name = "";
				config.name = uniqueName(`Tomcat ${found}`);
				if (config.name !== before && draft?.[draftIndex] === config) {
					const current = view.form.querySelector('input[name="name"]');
					if (current) current.value = config.name;
					renderList();
				}
			}
		};
		home.addEventListener("change", () => void showVersion());
		home.addEventListener("blur", () => void showVersion());
		void showVersion();
		const configure = el("button", {
			type: "button",
			class: "ij-button",
			text: t("Configure…"),
			onclick: () => browse(home, "tomcatHome", true, t("Tomcat folder")).click(),
		});
		const [openId, open] = input("openBrowser", { type: "checkbox" });
		open.checked = config.openBrowser ?? true;
		const [urlId, url] = input("url", { placeholder: urlPlaceholder(), class: "ij-mono" });
		url.disabled = !open.checked;
		open.addEventListener("change", () => {
			set("openBrowser", open.checked);
			url.disabled = !open.checked;
		});
		const [vmId, vm] = input("vmOptions", {
			placeholder: "-Xmx1g -Dspring.profiles.active=dev",
			class: "ij-mono",
		});
		const [jreId, jre] = input("javaHome", {
			placeholder: t("Default (JAVA_HOME, or java on the PATH)"),
		});
		const port = (key, placeholder = "") => {
			const [id, control] = input(key, { type: "number", min: "0", max: "65535", placeholder });
			if (config[key] === undefined || config[key] === 0) control.value = "";
			control.addEventListener("input", () => {
				if (control.value === "") delete config[key];
				url.placeholder = urlPlaceholder();
			});
			return [id, control];
		};
		const [httpId, http] = port("httpPort", "8080");
		const [ajpId, ajp] = port("ajpPort");
		const [jmxId, jmx] = port("jmxPort");
		panel.append(
			ijRow(
				t("Application server:"),
				el("div", { class: "ij-line" }, [
					el("div", { class: "ij-combo" }, [
						home,
						version,
						browse(home, "tomcatHome", true, t("Tomcat folder")),
					]),
					configure,
				]),
				homeId,
			),
			ijGroup(t("Open browser"), [
				el("div", { class: "ij-line" }, [
					el("label", { class: "ij-check", for: openId }, [
						open,
						el("span", { text: t("After launch") }),
					]),
				]),
				ijRow(t("URL:"), url, urlId),
			]),
			ijRow(t("VM options:"), vm, vmId),
			ijRow(
				t("JRE:"),
				el("div", { class: "ij-combo" }, [jre, browse(jre, "javaHome", true, t("JRE"))]),
				jreId,
			),
			hotSwapGroup(config, set, input),
			ijGroup(t("Tomcat Server Settings"), [
				el("div", { class: "ij-ports" }, [
					ijRow(t("HTTP port:"), http, httpId),
					ijRow(t("AJP port:"), ajp, ajpId),
					ijRow(t("JMX port:"), jmx, jmxId),
				]),
			]),
		);
		if (deployments.length === 0) {
			panel.append(
				el("div", { class: "ij-warning" }, [
					icon("alert"),
					el("span", { text: t("Warning: No artifacts marked for deployment") }),
					el("button", {
						type: "button",
						class: "ij-button ij-fix",
						text: t("Fix"),
						onclick: async () => {
							const best = bestArtifact(await artifacts(config, true));
							if (best !== null) deployments.push(deploymentOf(best));
							tomcatTab = "deployment";
							deploySelected = 0;
							renderForm();
							if (best === null)
								say(
									t("No WAR artifact was found in the folder: add one as an external source."),
									true,
								);
						},
					}),
				]),
			);
		}
	} else if (tomcatTab === "deployment") {
		deploySelected = Math.max(0, Math.min(deploySelected, deployments.length - 1));
		const move = (by) => {
			const to = deploySelected + by;
			if (to < 0 || to >= deployments.length) return;
			[deployments[deploySelected], deployments[to]] = [
				deployments[to],
				deployments[deploySelected],
			];
			deploySelected = to;
			renderForm();
		};
		const menu = el("div", { class: "ij-menu", hidden: true }, [
			el("button", {
				type: "button",
				text: t("Artifact…"),
				onclick: () => {
					menu.hidden = true;
					void pickArtifacts(config);
				},
			}),
			el("button", {
				type: "button",
				text: t("External Source…"),
				onclick: async () => {
					menu.hidden = true;
					const path = await attempt(() =>
						kalem.call("pick", { folder: false, title: t("A WAR file") }),
					);
					if (!path) return;
					deployments.push({
						artifact: path,
						context: `/${path
							.split(/[\\/]/)
							.pop()
							.replace(/\.war$/i, "")}`,
					});
					deploySelected = deployments.length - 1;
					renderForm();
				},
			}),
			el("button", {
				type: "button",
				text: t("External Folder (exploded)…"),
				onclick: async () => {
					menu.hidden = true;
					const path = await attempt(() =>
						kalem.call("pick", { folder: true, title: t("An exploded web application") }),
					);
					if (!path) return;
					deployments.push({
						artifact: path,
						kind: "exploded",
						context: `/${path.split(/[\\/]/).pop()}`,
					});
					deploySelected = deployments.length - 1;
					renderForm();
				},
			}),
		]);
		const tool = (mark, label, onclick, disabled = false) =>
			el(
				"button",
				{
					type: "button",
					class: `ij-tool ${mark}`,
					title: label,
					"aria-label": label,
					disabled,
					onclick,
				},
				[icon(mark)],
			);
		const toolbar = el("div", { class: "ij-toolbar" }, [
			tool("plus", t("Add"), (event) => {
				event.stopPropagation();
				menu.hidden = !menu.hidden;
				if (!menu.hidden)
					setTimeout(() =>
						document.addEventListener("click", () => (menu.hidden = true), { once: true }),
					);
			}),
			tool(
				"minus",
				t("Remove"),
				() => {
					deployments.splice(deploySelected, 1);
					renderForm();
				},
				deployments.length === 0,
			),
			tool("up", t("Move up"), () => move(-1), deploySelected === 0),
			tool("down", t("Move down"), () => move(1), deploySelected >= deployments.length - 1),
			menu,
		]);
		const list = el(
			"ul",
			{ class: "ij-list", role: "listbox", "aria-label": t("Deploy at the server startup") },
			deployments.length === 0
				? [el("li", { class: "ij-empty", text: t("Nothing to deploy") })]
				: deployments.map((deployment, index) =>
						el(
							"li",
							{
								role: "option",
								"aria-selected": String(index === deploySelected),
								title: deployment.artifact,
								onclick: () => {
									deploySelected = index;
									renderForm();
								},
							},
							[deployIcon(deployment), el("span", { text: deployment.id ?? deployment.artifact })],
						),
					),
		);
		const chosen = deployments[deploySelected];
		const contextId = `f${++fieldCount}`;
		const context = el("input", {
			id: contextId,
			type: "text",
			spellcheck: "false",
			placeholder: "/",
			disabled: chosen === undefined,
		});
		context.value = chosen?.context ?? "";
		context.addEventListener("input", () => {
			if (chosen) chosen.context = context.value;
		});
		const [buildId, build] = input("buildArtifacts", { type: "checkbox" });
		build.checked = config.buildArtifacts ?? true;
		build.addEventListener("change", () => set("buildArtifacts", build.checked));
		panel.append(
			ijGroup(t("Deploy at the server startup"), [toolbar, list]),
			ijRow(t("Application context:"), context, contextId),
			el("label", { class: "ij-check", for: buildId }, [
				build,
				el("span", { text: t("Build the artifacts before launch (Maven package / Gradle war)") }),
			]),
		);
	} else {
		const [dirId, dir] = input("workingDir", { placeholder: t("The open folder") });
		dir.addEventListener("change", async () => {
			artifactCache = null;
			if (deployments.length > 0) return;
			const best = bestArtifact(await artifacts(config, true));
			if (best === null || deployments.length > 0) return;
			deployments.push(deploymentOf(best));
			if (draft?.[draftIndex] === config && tomcatTab !== "startup") renderForm();
		});
		const envId = `f${++fieldCount}`;
		const env = el("textarea", {
			id: envId,
			spellcheck: "false",
			placeholder: t("NAME=value, one per line"),
		});
		env.value = config.env ?? "";
		env.addEventListener("input", () => set("env", env.value));
		panel.append(
			ijRow(
				t("Working directory:"),
				el("div", { class: "ij-combo" }, [
					dir,
					browse(dir, "workingDir", true, t("Working directory")),
				]),
				dirId,
			),
			ijRow(t("Environment variables:"), env, envId),
		);
	}
}

/** Hot swap, as IntelliJ IDEA's "On 'Update' action" with JRebel's reach. */
function hotSwapGroup(config, set, input) {
	const [onId, on] = input("hotSwap", { type: "checkbox" });
	on.checked = config.hotSwap === true;
	const [autoId, auto] = input("hotSwapAuto", { type: "checkbox" });
	auto.checked = config.hotSwapAuto !== false;
	auto.disabled = !on.checked;
	on.addEventListener("change", () => {
		set("hotSwap", on.checked);
		auto.disabled = !on.checked;
	});
	auto.addEventListener("change", () => set("hotSwapAuto", auto.checked));
	return ijGroup(t("Hot swap"), [
		el("label", { class: "ij-check", for: onId }, [
			on,
			el("span", { text: t("Hot swap: reload code changes without a restart") }),
		]),
		el("label", { class: "ij-check ij-indent", for: autoId }, [
			auto,
			el("span", { text: t("Reload as soon as a source file is saved") }),
		]),
		el("small", {
			class: "hint ij-indent",
			text: t(
				"Methods and fields can be added or renamed when the JRE is JetBrains Runtime (IntelliJ IDEA's own); any other JVM reloads method bodies only.",
			),
		}),
	]);
}

const artifactDialog = el("dialog", { class: "ij-dialog" });
document.body.append(artifactDialog);

async function pickArtifacts(config) {
	const deployments = tomcatDeployments(config);
	const picked = new Set();
	const draw = (list) => {
		const free = list.filter(
			(each) => !deployments.some((deployment) => deployment.artifact === each.path),
		);
		const items = el(
			"ul",
			{ class: "ij-list ij-pick", role: "listbox", "aria-multiselectable": "true" },
			free.length === 0
				? [
						list.length === 0
							? el("li", { class: "ij-empty ij-scan" }, [
									el("strong", {
										text: t(
											"No WAR artifact was found (a Maven module with <packaging>war</packaging>, a Gradle build with the war plugin, an IntelliJ artifact in .idea/artifacts, or a built .war or exploded folder).",
										),
									}),
									el("span", {
										text: `${t("Looked in:")} ${lastScan.roots.join(", ") || t("no open folder")}`,
									}),
									el("span", {
										text:
											lastScan.poms.length === 0
												? t(
														"No pom.xml was found there. Set the project folder as the Working directory (Startup/Connection).",
													)
												: `${t("Maven projects seen:")} ${lastScan.poms
														.slice(0, 12)
														.map((pom) => `${pom.artifactId || pom.path} (${pom.packaging})`)
														.join(", ")}${lastScan.poms.length > 12 ? "…" : ""}`,
									}),
								])
							: el("li", { class: "ij-empty", text: t("All of them are deployed already.") }),
					]
				: free.map((artifact) =>
						el(
							"li",
							{
								role: "option",
								"data-artifact": artifact.id,
								"aria-selected": String(picked.has(artifact)),
								title: artifact.path,
								onclick: (event) => {
									if (!(event.ctrlKey || event.metaKey || event.shiftKey)) picked.clear();
									if (picked.has(artifact)) picked.delete(artifact);
									else picked.add(artifact);
									draw(list);
								},
								ondblclick: () => {
									picked.clear();
									picked.add(artifact);
									ok();
								},
							},
							[
								deployIcon(artifact),
								el("span", { text: artifact.id }),
								...(artifact.built
									? []
									: [el("small", { class: "ij-unbuilt", text: t("not built yet") })]),
							],
						),
					),
		);
		const ok = () => {
			for (const artifact of free.filter((each) => picked.has(each)))
				deployments.push(deploymentOf(artifact));
			deploySelected = deployments.length - 1;
			artifactDialog.close();
			renderForm();
		};
		artifactDialog.replaceChildren(
			el("header", { class: "ij-dialog-head" }, [
				el("strong", { text: t("Select Artifacts to Deploy") }),
				el(
					"button",
					{
						type: "button",
						class: "ij-close",
						"aria-label": t("Close"),
						onclick: () => artifactDialog.close(),
					},
					[icon("close")],
				),
			]),
			el("p", {
				class: "ij-dialog-hint",
				text: t("Selected artifacts will be deployed at server startup"),
			}),
			items,
			el("footer", { class: "ij-dialog-foot" }, [
				el(
					"button",
					{
						type: "button",
						class: "ij-button ij-refresh",
						onclick: async () => draw(await artifacts(config, true)),
					},
					[icon("refresh"), document.createTextNode(t("Refresh"))],
				),
				el("span", { class: "spacer" }),
				el("button", {
					type: "button",
					class: "k-button primary",
					text: t("OK"),
					disabled: picked.size === 0,
					onclick: ok,
				}),
				el("button", {
					type: "button",
					class: "k-button ghost",
					text: t("Cancel"),
					onclick: () => artifactDialog.close(),
				}),
			]),
		);
	};
	draw(artifactCache ?? []);
	if (!artifactDialog.open) artifactDialog.showModal();
	draw(await artifacts(config, true));
}

function checklist(config, key, id) {
	const others = draft.filter((each) => each !== config);
	if (others.length === 0)
		return el("span", { id, class: "empty", text: t("No other configurations.") });
	const chosen = new Set(config[key] ?? []);
	return el(
		"div",
		{ id, class: "checks" },
		others.map((other) => {
			const box = el("input", { type: "checkbox", value: other.name });
			box.checked = chosen.has(other.name);
			box.addEventListener("change", () => {
				const names = new Set(config[key] ?? []);
				if (box.checked) names.add(other.name);
				else names.delete(other.name);
				config[key] = others.map((each) => each.name).filter((name) => names.has(name));
			});
			return el("label", {}, [box, el("span", { text: ` ${other.name}` })]);
		}),
	);
}

view.add.addEventListener("change", () => {
	if (view.add.value === "") return;
	const added = newConfig(view.add.value);
	if (added.type === "tomcat") {
		added.deployments = [];
		tomcatTab = "server";
		void artifacts(added, true).then((list) => {
			const best = bestArtifact(list);
			if (best === null || added.deployments.length > 0) return;
			added.deployments.push(deploymentOf(best));
			if (draft?.[draftIndex] === added) renderForm();
		});
	}
	draft.push(added);
	draftIndex = draft.length - 1;
	view.add.value = "";
	renderList();
	renderForm();
	view.form.querySelector("input")?.select();
});
view.copy.addEventListener("click", () => {
	const source = draft[draftIndex];
	if (source === undefined) return;
	draft.push({ ...clone(source), name: uniqueName(source.name) });
	draftIndex = draft.length - 1;
	renderList();
	renderForm();
});
/** The configuration with those it runs before it or as a part of it. */
function withNeeded(config) {
	const found = [];
	const visit = (each) => {
		if (each === undefined || found.includes(each)) return;
		found.push(each);
		for (const name of [...(each.beforeLaunch ?? []), ...(each.configurations ?? [])])
			visit(draft.find((other) => other.name === name));
	};
	visit(config);
	return found;
}

async function fillCopyTargets() {
	const targets = (await kalem.call("targets").catch(() => [])) ?? [];
	view.copyTo.replaceChildren(
		el("option", { value: "", text: t("Copy to…") }),
		...targets.map((each) =>
			el("option", { value: each.folder, title: each.folder, text: `${each.profile} — ${each.folder.split(/[\\/]/).filter(Boolean).pop() ?? each.folder}` }),
		),
		el("option", { value: "*", text: t("Another folder…") }),
	);
}

view.copyTo.addEventListener("change", async () => {
	const target = view.copyTo.value;
	view.copyTo.value = "";
	const source = draft?.[draftIndex];
	if (target === "" || source === undefined) return;
	view.problems.textContent = "";
	try {
		const done = await kalem.call("copyTo", {
			folder: target === "*" ? "" : target,
			configurations: clone(withNeeded(source)),
		});
		if (done !== null) view.problems.textContent = t("Copied {0} to {1}.", done.names.join(", "), done.folder);
	} catch (error) {
		view.problems.textContent = error.message.replace(/^Error: /, "");
	}
});

view.remove.addEventListener("click", () => {
	const removed = draft.splice(draftIndex, 1)[0];
	if (removed !== undefined) {
		for (const config of draft) {
			for (const key of ["beforeLaunch", "configurations"]) {
				if (Array.isArray(config[key]))
					config[key] = config[key].filter((name) => name !== removed.name);
			}
		}
	}
	draftIndex = Math.max(0, Math.min(draftIndex, draft.length - 1));
	renderList();
	renderForm();
});
view.cancel.addEventListener("click", closeEditor);
view.save.addEventListener("click", async () => {
	view.problems.textContent = "";
	try {
		state = await kalem.call("save", {
			configurations: draft,
			selected: draft[draftIndex]?.name ?? null,
		});
		closeEditor();
		renderSelect();
		showOutput();
	} catch (error) {
		view.problems.textContent = error.message;
	}
});

kalem.onSettingsChanged(() => void refresh());
void refresh();
window.addEventListener("focus", () => {
	if (draft === null) void refresh();
});

for (const [id, text, mark] of [
	["run", "Run", "play"],
	["edit", "Edit Configurations…", "settings"],
	["copy", "Copy", "copy"],
	["remove", "Remove", "trash"],
	["cancel", "Cancel", null],
	["save", "Save", "check"],
]) {
	$(id).replaceChildren(
		...(mark === null ? [] : [icon(mark)]),
		el("span", { class: "label", text: t(text) }),
	);
}
$("edit").setAttribute("aria-label", t("Edit Configurations…"));
$("edit").title = t("Edit Configurations…");
for (const [id, text, mark] of [
	["rerun", "Rerun", "refresh"],
	["stop", "Stop", "stop"],
	["hotswap", "Hot swap", "bolt"],
	["open", "Open in the browser", "external"],
	["follow", "Scroll to the end", "follow"],
	["clear", "Clear", "trash"],
]) {
	$(id).replaceChildren(icon(mark));
	$(id).setAttribute("aria-label", t(text));
	$(id).title = t(text);
}
$("clear").title = t("Clear the output");
$("selected").setAttribute("aria-label", t("Configuration"));
$("copy-to").setAttribute("aria-label", t("Copy to another workspace"));
$("tools").setAttribute("aria-label", t("The open tab"));
renderSession();
