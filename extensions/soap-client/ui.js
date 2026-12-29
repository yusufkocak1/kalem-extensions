import { normalizeAuth } from "./auth.js";
import { createCredentials } from "./credentials-ui.js";
import { askFirst } from "./confirm.js";
import { codeFor, TARGETS } from "./codegen.js";
import { createLoadTest } from "./loadtest-ui.js";
import { createCompare } from "./compare-ui.js";
import { createEnvironments } from "./env-ui.js";
import { createHistory } from "./history-ui.js";
import { xmlTree } from "./xml-tree.js";
import { formView } from "./form-view.js";
import { bodyOf, parseXml, validateEnvelope } from "./schema.js";
import { ENVELOPE_INDENT, el, formatSize, highlightXml, icon, keepScroll, prettyEnvelope, prettyXml, renderBody } from "./highlight.js";
import { beautify, layoutProblem, replaceText } from "./beautify.js";
import { createFind } from "./find.js";
import { translator } from "./i18n.js";
import { createImport } from "./import-ui.js";
import { resizer } from "./resize.js";
import { defaultAssertion } from "./testing.js";
import { createTests } from "./tests-ui.js";
import { keyboardRows } from "./keys.js";
import { fillCounts } from "./plural.js";

keyboardRows("li.k-list-item:has(> .k-name), .soap-step-row");

const kalem = window.kalem;
const t = translator(kalem.language);
const app = document.getElementById("app");

let wsdl = null;
let recent = [];
let envelopes = {};
let targets = {};
let adding = false;
let loading = false;
let session = {};
let restored = false;
let chosen = null;
let requestTab = "envelope";
let responseTab = "body";
let responseMode = "pretty";
let response = null;
let sending = false;
let extraHeaders = [];
let auth = normalizeAuth(null);
let settings = {};
let filter = "";
let view = "services";

const IMPORTED = "kalem:imported";
const keyOf = (selection) =>
	`${wsdl?.url}#${selection.port.name}#${selection.operation.id ?? selection.operation.name}`;
const isImported = (url) => url === IMPORTED || String(url).startsWith(`${IMPORTED}/`);
const isAddress = (url) => /^https?:/i.test(url ?? "");
const nameOf = (item) => (item.url === IMPORTED ? t("Imported requests") : item.name);
const suiteBase = () => (wsdl.url === IMPORTED ? t("Imported") : wsdl.name);

/** Keeps something in the host; what cannot be kept is said, not lost in silence. */
async function persist(name, input) {
	try {
		return await kalem.call(name, input);
	} catch (error) {
		toast(t(error.message), "error");
		return null;
	}
}

let sessionTimer = 0;
/** Where the pane is, to open there the next time. */
function keepSession(changes = {}) {
	if (!restored) return;
	Object.assign(session, changes);
	clearTimeout(sessionTimer);
	sessionTimer = setTimeout(flushSession, 300);
}
function flushSession() {
	clearTimeout(sessionTimer);
	sessionTimer = 0;
	void kalem.call("keepSession", session).catch(() => {});
}
const serviceName = (service) => (wsdl?.url === IMPORTED ? t("Imported") : service.name);

/** Where auth and headers are kept: the WSDL, or the imported request itself. */
const scopeOf = (selection) =>
	selection.operation.id === undefined ? wsdl?.url : `${IMPORTED}#${selection.operation.id}`;

/** Picks an operation, with the auth and headers kept for it (an imported one brings its own). */
function select(selection) {
	chosen = selection;
	response = lastResponses.get(keyOf(selection)) ?? null;
	const { operation } = selection;
	const kept = settings[scopeOf(selection)];
	if (kept !== undefined) {
		auth = normalizeAuth(kept.auth);
		extraHeaders = (kept.headers ?? []).map((row) => ({ ...row }));
	} else if (operation.id !== undefined) {
		extraHeaders = Object.entries(operation.headers ?? {}).map(([key, value]) => ({
			key,
			value,
			on: true,
		}));
		auth = normalizeAuth(operation.auth, operation);
	} else {
		auth = normalizeAuth(null);
		extraHeaders = [];
	}
}

const lastResponses = new Map();
const settingsTimers = new Map();
/** Keeps the request's auth and headers, so they are there on the next call and the next start. */
function keepSettings(delay = 300) {
	if (chosen === null) return Promise.resolve();
	const scope = scopeOf(chosen);
	const kept = { auth: { ...auth }, headers: extraHeaders.map((row) => ({ ...row })) };
	settings[scope] = kept;
	drawRequestCounts();
	clearTimeout(settingsTimers.get(scope)?.timer);
	settingsTimers.delete(scope);
	const write = () => {
		settingsTimers.delete(scope);
		return persist("keepSettings", { scope, ...kept });
	};
	if (delay === 0) return write();
	settingsTimers.set(scope, { timer: setTimeout(write, delay), write });
	return Promise.resolve();
}
const statusKind = (status) =>
	status < 300 ? "ok" : status < 400 ? "info" : status < 500 ? "warn" : "error";

// --- Sidebar ---------------------------------------------------------------------------

const wsdlInput = el("input", {
	class: "k-input k-mono",
	placeholder: "https://…/Service?wsdl",
	spellcheck: "false",
	"aria-label": t("WSDL address"),
});
wsdlInput.addEventListener("keydown", (event) => {
	if (event.key === "Enter") void load(wsdlInput.value.trim(), true);
});
const loadButton = el(
	"button",
	{ class: "k-button primary", onclick: () => void load(wsdlInput.value.trim(), true) },
	[document.createTextNode(t("Load"))],
);
const sourceSelect = el("select", {
	class: "k-select soap-source",
	"aria-label": t("Saved services"),
});
sourceSelect.addEventListener("change", () => {
	if (sourceSelect.value !== "") void load(sourceSelect.value);
});
const smallButton = (name, label, onclick) =>
	el("button", { class: "k-button ghost icon small", title: label, "aria-label": label, onclick }, [
		icon(name),
	]);
const reloadButton = smallButton("refresh", t("Reload"), () => void load(wsdl.url, true));
const addButton = smallButton("plus", t("Add a service"), () => {
	adding = !adding;
	if (adding) wsdlInput.value = "";
	drawSource();
	if (adding) wsdlInput.focus();
});
const moreButton = smallButton("more", t("More"), () => {
	const { url } = wsdl;
	compare.menu(moreButton, [
		{ label: t("Remove from the list"), icon: "trash", run: () => void forget(url) },
	]);
});

/** The saved services, one shown at a time; the address fields only while one is added. */
function drawSource() {
	const open = wsdl !== null;
	const items =
		open && !recent.some((each) => each.url === wsdl.url) ? [wsdl, ...recent] : recent;
	sourceSelect.replaceChildren(
		...(open
			? []
			: [
					el("option", {
						value: "",
						text: recent.length === 0 ? t("No saved services") : t("Choose a saved service…"),
					}),
				]),
		...items.map((each) => el("option", { value: each.url, text: nameOf(each), title: each.url })),
	);
	sourceSelect.value = wsdl?.url ?? "";
	sourceSelect.title = wsdl?.url ?? "";
	sourceSelect.disabled = loading || items.length === 0;
	reloadButton.disabled = loading || !open || isImported(wsdl.url);
	reloadButton.title =
		open && wsdl.loadedAt
			? t("Reload (read on {date})").replace(
					"{date}",
					new Date(wsdl.loadedAt).toLocaleString(kalem.language),
				)
			: t("Reload");
	moreButton.disabled = loading || !open;
	addButton.hidden = !open;
	addButton.setAttribute("aria-expanded", String(adding));
	loadForm.hidden = open && !adding;
}

async function forget(url) {
	recent = await kalem.call("forget", url);
	if (session.url === url) session.url = "";
	if (wsdl?.url === url) {
		wsdl = null;
		chosen = null;
		response = null;
		adding = false;
	}
	draw();
}

const tree = el("div", { class: "soap-tree" });
const sideNotice = el("div", { class: "soap-side-notice", hidden: true });
const opFilter = el("input", {
	class: "k-input",
	type: "search",
	placeholder: t("Filter"),
	"aria-label": t("Filter"),
});
opFilter.addEventListener("input", () => {
	filter = opFilter.value.trim().toLocaleLowerCase(kalem.language);
	drawTree();
});

const filterBox = el("div", { class: "k-search soap-filter" }, [icon("search"), opFilter]);

async function load(url, force = false, pick = null) {
	sideNotice.hidden = true;
	loading = true;
	loadButton.disabled = true;
	loadButton.replaceChildren(el("span", { class: "k-spinner" }));
	if (wsdl === null) drawTree();
	else drawSource();
	try {
		const before = wsdl?.url === url ? chosen : null;
		const next = await kalem.call("load", { url, force });
		[recent, settings] = await Promise.all([kalem.call("recent"), kalem.call("settings")]);
		adding = false;
		show(
			next,
			pick ??
				(before === null
					? null
					: (operation, port) =>
							port.name === before.port.name && operation.name === before.operation.name),
		);
		return true;
	} catch (error) {
		const locked = / answered 40[13]\b/.test(error.message);
		if (locked && restored) openWsdlCredentials(url);
		sideNotice.replaceChildren(
			el("div", { class: "k-notice error" }, [
				icon("alert"),
				el("div", {}, [
					el("span", { text: t(error.message) }),
					...(locked
						? [
								el("div", { class: "soap-notice-action" }, [
									el(
										"button",
										{ class: "k-button small", onclick: () => openWsdlCredentials(url) },
										[icon("key"), document.createTextNode(t("Set credentials…"))],
									),
								]),
							]
						: []),
				]),
			]),
		);
		sideNotice.hidden = false;
		return false;
	} finally {
		loading = false;
		loadButton.disabled = false;
		loadButton.replaceChildren(document.createTextNode(t("Load")));
		draw();
	}
}

/** Shows a loaded service at the operation `pick` finds, else its first. */
function show(next, pick = null) {
	if (wsdl?.url !== next.url) {
		filter = "";
		opFilter.value = "";
	}
	wsdl = next;
	wsdlInput.value = isAddress(wsdl.url) ? wsdl.url : "";
	const all = wsdl.services.flatMap((service) =>
		service.ports.flatMap((port) =>
			port.operations.map((operation) => ({ service, port, operation })),
		),
	);
	chosen = null;
	response = null;
	const first = (pick && all.find((each) => pick(each.operation, each.port))) ?? all[0];
	if (first) select(first);
}

function drawTree() {
	drawSource();
	filterBox.hidden = wsdl === null;
	if (loading && wsdl === null) {
		tree.replaceChildren(
			el("div", { class: "k-empty soap-side-empty" }, [
				el("span", { class: "k-spinner" }),
				el("p", { text: t("Loading") }),
			]),
		);
		return;
	}
	keepScroll(servicesSide, ".soap-side-scroll", fillTree);
}

function fillTree() {
	if (wsdl === null) {
		tree.replaceChildren(
			...(recent.length === 0
				? []
				: [
						el("p", { class: "k-section-title soap-recent-title", text: t("Saved services") }),
						el(
							"ul",
							{ class: "k-list" },
							recent.map((item) =>
								el(
									"li",
									{ class: "k-list-item", title: item.url, onclick: () => void load(item.url) },
									[
										icon(
											isImported(item.url)
												? "download"
												: item.url.startsWith("text:")
													? "file"
													: "history",
										),
										el("span", { class: "k-name", text: nameOf(item) }),
										el("span", { class: "k-actions" }, [
											el(
												"button",
												{
													class: "k-button ghost icon small",
													title: t("Forget"),
													"aria-label": t("Forget"),
													onclick: async (event) => {
														event.stopPropagation();
														await forget(item.url);
													},
												},
												[icon("close")],
											),
										]),
									],
								),
							),
						),
					]),
		);
		return;
	}
	const groups = [];
	for (const service of wsdl.services) {
		for (const port of service.ports) {
			const operations = port.operations.filter(
				(operation) =>
					filter === "" || operation.name.toLocaleLowerCase(kalem.language).includes(filter),
			);
			if (operations.length === 0 && filter !== "") continue;
			groups.push(
				el("section", { class: "soap-port" }, [
					el("header", { class: "soap-port-head", title: `${serviceName(service)} › ${port.name}\n${port.endpoint}` }, [
						el("span", { class: "soap-port-name", text: port.name }),
						el("span", {
							class: `k-badge ${port.version === "1.2" ? "info" : ""}`,
							text: `SOAP ${port.version}`,
						}),
					]),
					el(
						"ul",
						{ class: "k-list soap-ops" },
						operations.map((operation) =>
							el(
								"li",
								{
									class: "k-list-item",
									"aria-selected": String(chosen?.operation === operation),
									"data-operation": operation.name,
									title: operation.documentation || operation.action,
									onclick: () => {
										select({ service, port, operation });
										draw();
									},
								},
								[
									el("span", { class: "soap-op-icon", text: "ƒ" }),
									el("span", { class: "k-name", text: operation.name }),
									...changeBadge(operation.name),
									...(operation.id === undefined
										? []
										: [
												el("span", { class: "k-actions" }, [
													askFirst(smallButton("trash", t("Delete")), t("Delete?"), async () => {
														const keptId = chosen?.operation.id;
														show(
															await kalem.call("forgetImported", operation.id),
															(each) => each.id === keptId,
														);
														if (wsdl.services.length === 0) wsdl = null;
														recent = await kalem.call("recent");
														draw();
													}),
												]),
											]),
								],
							),
						),
					),
				]),
			);
		}
	}
	tree.replaceChildren(
		el("div", { class: "soap-wsdl-head" }, [
			el("strong", { text: nameOf(wsdl) }),
			el("span", {
				class: "k-muted k-small",
				text: `${fillCounts(`{n} ${t("operations")}`, { n: wsdl.services.reduce((n, service) => n + service.ports.reduce((m, port) => m + port.operations.length, 0), 0) })}`,
			}),
		]),
		...(wsdl.changes ? [changesBanner(wsdl.changes)] : []),
		...groups,
	);
}

// --- WSDL changes ----------------------------------------------------------------------

function changeBadge(name) {
	const changes = wsdl?.changes;
	if (!changes) return [];
	if (changes.added.includes(name)) return [el("span", { class: "k-badge ok soap-change-badge", text: t("new") })];
	if (changes.changed.some((each) => each.name === name))
		return [el("span", { class: "k-badge warn soap-change-badge", text: t("changed") })];
	return [];
}

const changesDialog = el("dialog", { class: "soap-dialog soap-changes-dialog" });

function changesSummary(changes) {
	return [
		[changes.added.length, "{n} added"],
		[changes.removed.length, "{n} removed"],
		[changes.changed.length, "{n} changed"],
	]
		.filter(([n]) => n > 0)
		.map(([n, text]) => fillCounts(t(text), { n }))
		.join(" · ");
}

function changesBanner(changes) {
	return el("div", { class: "k-notice warn soap-changes" }, [
		icon("alert"),
		el("div", {}, [
			el("strong", { text: t("The WSDL changed") }),
			el("span", {
				class: "k-small",
				text: `${t("Operations")}: ${changesSummary(changes)}`,
			}),
			el("div", { class: "soap-notice-action" }, [
				el("button", { class: "k-button small", onclick: () => openChanges() }, [document.createTextNode(t("See the changes"))]),
				el("button", { class: "k-button ghost small", onclick: () => void acceptChanges() }, [document.createTextNode(t("Got it"))]),
			]),
		]),
	]);
}

async function acceptChanges() {
	changesDialog.close();
	await persist("acceptChanges", wsdl.url);
	wsdl.changes = null;
	drawTree();
}

function openChanges() {
	const changes = wsdl?.changes;
	if (!changes) return;
	const line = (kind, text, detail = "") =>
		el("li", { class: `soap-change ${kind}` }, [
			el("span", { class: "soap-change-sign", text: { added: "+", removed: "−", changed: "~" }[kind] }),
			el("span", { class: "k-mono", text }),
			...(detail ? [el("span", { class: "k-muted k-small", text: detail })] : []),
		]);
	const section = (heading, items) =>
		items.length === 0
			? []
			: [el("p", { class: "k-section-title", text: heading }), el("ul", { class: "soap-change-list" }, items)];
	const fieldLine = (field) =>
		line(
			field.kind,
			field.path,
			field.kind === "changed" ? `${field.from} → ${field.to}` : field.kind === "added" ? field.to : field.from,
		);
	changesDialog.replaceChildren(
		el("header", { class: "soap-dialog-head" }, [
			el("strong", { text: t("The WSDL changed") }),
			el("span", {
				class: "k-muted k-small",
				text: t("Compared with the WSDL as it was on {date}.").replace(
					"{date}",
					new Date(changes.since).toLocaleString(kalem.language),
				),
			}),
		]),
		el("div", { class: "soap-pad soap-changes-body k-scroll" }, [
			...section(t("New operations"), changes.added.map((name) => line("added", name))),
			...section(t("Removed operations"), changes.removed.map((name) => line("removed", name))),
			...changes.changed.flatMap((each) => [
				el("p", { class: "k-section-title", text: each.name }),
				el("ul", { class: "soap-change-list" }, [
					...(each.action ? [line("changed", "SOAPAction", `${each.action.from} → ${each.action.to}`)] : []),
					...(each.endpoint ? [line("changed", t("Endpoint"), `${each.endpoint.from} → ${each.endpoint.to}`)] : []),
					...each.fields.map(fieldLine),
					...(each.fieldsChanged ? [line("changed", t("Request fields changed"))] : []),
				]),
			]),
			el("p", {
				class: "k-muted k-small",
				text: t("Saved requests and test steps are not changed: check them against the new fields."),
			}),
		]),
		el("footer", { class: "soap-dialog-foot" }, [
			el("button", { class: "k-button ghost", onclick: () => changesDialog.close() }, [document.createTextNode(t("Close"))]),
			el("button", { class: "k-button primary", onclick: () => void acceptChanges() }, [document.createTextNode(t("Got it"))]),
		]),
	);
	changesDialog.showModal();
}

// --- Request ---------------------------------------------------------------------------

const title = el("div", { class: "soap-title" });
const versionSelect = el("select", { class: "k-select soap-version", "aria-label": "SOAP" }, [
	el("option", { value: "1.1", text: "SOAP 1.1" }),
	el("option", { value: "1.2", text: "SOAP 1.2" }),
]);
const endpointInput = el("input", {
	class: "k-input k-mono",
	spellcheck: "false",
	placeholder: "https://…/Service",
	"aria-label": t("Endpoint"),
});
const sendButton = el(
	"button",
	{ class: "k-button primary soap-send", onclick: () => void send() },
	[icon("send"), document.createTextNode(t("Send"))],
);
const actionLine = el("div", { class: "soap-action k-mono" });
const resetButton = el(
	"button",
	{
		class: "k-button ghost small",
		onclick: () => {
			if (chosen === null) return;
			editor.value = chosen.operation.sample;
			clearTimeout(keepTimers.get(keyOf(chosen))?.timer);
			keepTimers.delete(keyOf(chosen));
			void persist("keepEnvelope", { key: keyOf(chosen), value: "" });
			delete envelopes[keyOf(chosen)];
			drawRequest();
		},
	},
	[icon("refresh"), document.createTextNode(t("Reset to sample"))],
);
/** An envelope written on one line is laid out; one laid out by hand is left as it is. */
const unfolded = (text) => (text.trim().includes("\n") ? text : (prettyEnvelope(text) ?? text));
const beautifyButton = smallButton("format", t("Beautify"), () => {
	try {
		replaceText(editor, beautify(editor.value, "xml", ENVELOPE_INDENT));
	} catch (error) {
		toast(layoutProblem(error, t), "error");
		if (error.line > 0) goToLine(error.line - 1);
	}
});

const requestTabs = el("div", { class: "k-tabs", role: "tablist" });
const headerCount = el("span", { class: "k-tab-count", hidden: true });
for (const [id, label, count] of [
	["envelope", t("Envelope"), null],
	["form", t("Form"), null],
	["headers", t("Headers"), headerCount],
]) {
	requestTabs.append(
		el(
			"button",
			{
				class: "k-tab",
				role: "tab",
				"data-tab": id,
				onclick: () => {
					requestTab = id;
					drawRequest();
				},
			},
			[document.createTextNode(label), count],
		),
	);
}
function drawRequestCounts() {
	const headers = extraHeaders.filter((row) => row.on && row.key !== "").length;
	headerCount.textContent = String(headers);
	headerCount.hidden = headers === 0;
}
const requestBody = el("div", { class: "soap-pane-body" });
const requestFind = createFind({ t, code: ".soap-editor" });
requestFind.watch(requestBody);

/** The envelope, editable, with its colours drawn underneath. */
const editor = el("textarea", {
	class: "soap-editor-input",
	spellcheck: "false",
	"aria-label": t("Envelope"),
});
const shade = el("pre", { class: "k-code soap-editor-shade", "aria-hidden": "true" });
const marksInner = el("div", { class: "soap-editor-marks-inner" });
const marks = el("div", { class: "soap-editor-marks", "aria-hidden": "true" }, [marksInner]);
editor.addEventListener("paste", () =>
	setTimeout(() => {
		const laidOut = unfolded(editor.value);
		if (laidOut === editor.value) return;
		editor.value = laidOut;
		keep();
		drawRequest();
	}),
);
const editorBox = el("div", { class: "soap-editor" }, [marks, shade, editor]);
const syncScroll = () => {
	shade.scrollTop = editor.scrollTop;
	shade.scrollLeft = editor.scrollLeft;
	marksInner.style.transform = `translateY(${-editor.scrollTop}px)`;
};
const paint = () => {
	shade.replaceChildren(highlightXml(`${editor.value}\n`));
	syncScroll();
	scheduleValidate();
};

// --- Checking the envelope against the schema -------------------------------------------

let issues = [];
let issuesOpen = false;
let validateTimer = 0;
const issuesBar = el("div", { class: "soap-issues", hidden: true });
function validate() {
	const shape = chosen?.operation.shape;
	issues = shape ? validateEnvelope(editor.value, shape, t).issues : [];
	drawIssues();
}
function scheduleValidate() {
	clearTimeout(validateTimer);
	validateTimer = setTimeout(validate, 250);
}
function goToLine(line) {
	requestTab = "envelope";
	drawRequest();
	const lines = editor.value.split("\n");
	const start = lines.slice(0, line).reduce((n, each) => n + each.length + 1, 0);
	editor.focus();
	editor.setSelectionRange(start, start + (lines[line]?.length ?? 0));
	const lineHeight = Number.parseFloat(getComputedStyle(editor).lineHeight) || 19;
	editor.scrollTop = Math.max(0, line * lineHeight - editor.clientHeight / 3);
	syncScroll();
}
function drawIssues() {
	const lineHeight = Number.parseFloat(getComputedStyle(editor).lineHeight) || 19.2;
	const top = Number.parseFloat(getComputedStyle(editor).paddingTop) || 12;
	const worst = new Map();
	for (const issue of issues)
		if (worst.get(issue.line) !== "error") worst.set(issue.line, issue.severity);
	marksInner.replaceChildren(
		...[...worst].map(([line, severity]) =>
			el("div", {
				class: `soap-mark ${severity}`,
				style: `top:${top + line * lineHeight}px;height:${lineHeight}px`,
				title: issues
					.filter((issue) => issue.line === line)
					.map((issue) => issue.message)
					.join("\n"),
			}),
		),
	);
	const shape = chosen?.operation.shape;
	issuesBar.hidden = !shape || (requestTab !== "envelope" && requestTab !== "form");
	if (issuesBar.hidden) return;
	const errors = issues.filter((issue) => issue.severity === "error").length;
	const warnings = issues.length - errors;
	const summary = el(
		"button",
		{
			type: "button",
			class: "soap-issues-head",
			"aria-expanded": String(issuesOpen && issues.length > 0),
			onclick: () => {
				issuesOpen = !issuesOpen;
				drawIssues();
			},
		},
		issues.length === 0
			? [icon("check"), el("span", { text: t("Matches the schema") })]
			: [
					icon("alert"),
					errors > 0
						? el("span", { class: "soap-issues-errors", text: (errors === 1 ? t("1 error") : fillCounts(t("{n} errors"), { n: String(errors) })) })
						: null,
					warnings > 0
						? el("span", { class: "soap-issues-warnings", text: (warnings === 1 ? t("1 warning") : fillCounts(t("{n} warnings"), { n: String(warnings) })) })
						: null,
					el("span", { class: "k-spacer" }),
					icon(issuesOpen ? "down" : "up"),
				],
	);
	issuesBar.dataset.state = errors > 0 ? "error" : warnings > 0 ? "warn" : "ok";
	issuesBar.replaceChildren(
		summary,
		...(issuesOpen && issues.length > 0
			? [
					el(
						"ul",
						{ class: "soap-issues-list k-scroll" },
						issues.map((issue) =>
							el("li", { class: issue.severity, onclick: () => goToLine(issue.line) }, [
								el("span", { class: "soap-issues-line k-mono", text: String(issue.line + 1) }),
								el("span", { text: issue.message }),
							]),
						),
					),
				]
			: []),
	);
}
const keepTimers = new Map();
const keep = () => {
	if (chosen === null) return;
	const key = keyOf(chosen);
	const value = editor.value;
	envelopes[key] = value;
	clearTimeout(keepTimers.get(key)?.timer);
	const write = () => {
		keepTimers.delete(key);
		void persist("keepEnvelope", { key, value });
	};
	keepTimers.set(key, { timer: setTimeout(write, 400), write });
};
/** Kept at once on leaving the editor: Kalem may be closed right after. */
editor.addEventListener("blur", () => {
	for (const { timer, write } of [...keepTimers.values()]) {
		clearTimeout(timer);
		write();
	}
});
editor.addEventListener("input", () => {
	paint();
	keep();
});
editor.addEventListener("scroll", syncScroll);
editor.addEventListener("keydown", (event) => {
	if (event.key === "Tab") {
		event.preventDefault();
		const { selectionStart: start, selectionEnd: end } = editor;
		editor.setRangeText("   ", start, end, "end");
		paint();
		keep();
	}
	if ((event.ctrlKey || event.metaKey) && event.key === "Enter") void send();
});

function kvEditor() {
	const grid = el("div", { class: "k-kv" }, [
		el("span"),
		el("span", { class: "k-kv-head", text: t("Key") }),
		el("span", { class: "k-kv-head", text: t("Value") }),
		el("span"),
	]);
	const rows = [...extraHeaders, { key: "", value: "", on: true, blank: true }];
	rows.forEach((row, index) => {
		const commit = () => {
			extraHeaders = rows
				.filter((each) => !each.blank || each.key !== "")
				.map(({ blank, ...rest }) => rest);
			keepSettings();
		};
		const check = el("input", { type: "checkbox" });
		check.checked = row.on;
		check.disabled = row.blank === true;
		check.addEventListener("change", () => {
			row.on = check.checked;
			commit();
		});
		const key = el("input", {
			class: "k-input",
			value: row.key,
			placeholder: "X-Correlation-Id",
			spellcheck: "false",
		});
		const value = el("input", {
			class: "k-input",
			value: row.value,
			placeholder: t("Value"),
			spellcheck: "false",
		});
		key.addEventListener("input", () => {
			const grew = row.blank && row.key === "";
			row.key = key.value;
			commit();
			if (grew) {
				drawRequest();
				requestBody.querySelectorAll(".k-kv .k-input")[index * 2]?.focus();
			}
		});
		value.addEventListener("input", () => {
			row.value = value.value;
			commit();
		});
		const remove = el(
			"button",
			{
				class: "k-button ghost icon small",
				"aria-label": t("Remove"),
				onclick: () => {
					rows.splice(index, 1);
					commit();
					drawRequest();
				},
			},
			[icon("close")],
		);
		remove.hidden = row.blank === true;
		grid.append(check, key, value, remove);
	});
	return grid;
}

function drawRequest() {
	for (const tab of requestTabs.children)
		tab.setAttribute("aria-selected", String(tab.dataset.tab === requestTab));
	requestFind.button.hidden = beautifyButton.hidden = requestTab !== "envelope";
	if (requestTab === "envelope") {
		requestBody.replaceChildren(editorBox);
		paint();
	} else if (requestTab === "form") {
		requestBody.replaceChildren(
			el("div", { class: "k-scroll soap-fill" }, [
				formView({
					xml: editor.value,
					shape: chosen?.operation.shape ?? null,
					onChange: (xml) => {
						editor.value = xml;
						keep();
						scheduleValidate();
					},
					t,
				}),
			]),
		);
	} else if (requestTab === "headers") {
		requestBody.replaceChildren(
			el("div", { class: "soap-pad" }, [
				el("p", { class: "k-section-title", text: t("Extra headers") }),
				kvEditor(),
			]),
		);
	}
	drawRequestCounts();
	drawIssues();
}

// --- Response --------------------------------------------------------------------------

const responseHead = el("div", { class: "soap-response-head" });
const responseTabs = el("div", { class: "k-tabs", role: "tablist" });
const responseBody = el("div", { class: "soap-pane-body k-scroll" });
const responseFind = createFind({
	t,
	code: ".soap-response",
	reveal: {
		ready: () => !responseTabs.hidden,
		show: () => {
			responseTab = "body";
			if (responseMode === "tree") responseMode = "pretty";
			drawResponse();
		},
	},
});
responseFind.watch(responseBody);

async function copy(text, button, label = true) {
	try {
		await navigator.clipboard.writeText(text);
	} catch {
		// Not allowed: nothing is copied.
	}
	const before = [...button.childNodes];
	button.replaceChildren(icon("check"), ...(label ? [document.createTextNode(t("Copied"))] : []));
	setTimeout(() => button.replaceChildren(...before), 1200);
}

function drawResponse() {
	responseTabs.hidden = response === null || response.error !== undefined || sending;
	if (sending) {
		responseHead.replaceChildren(
			el("span", { class: "k-spinner" }),
			el("span", { class: "k-muted", text: t("Sending") }),
		);
		responseBody.replaceChildren();
		return;
	}
	if (response === null) {
		responseHead.replaceChildren(el("span", { class: "k-section-title", text: t("Response") }));
		responseBody.replaceChildren(
			el("div", { class: "k-empty" }, [
				el("span", { class: "k-empty-icon" }, [icon("send")]),
				el("strong", { text: t("Send the request") }),
				el("p", { text: t("The response shows here, with any SOAP fault.") }),
			]),
		);
		return;
	}
	if (response.error !== undefined) {
		responseHead.replaceChildren(el("span", { class: "k-badge error", text: t("Request failed") }));
		responseBody.replaceChildren(
			el("div", { class: "soap-pad" }, [
				el("div", { class: "k-notice error" }, [
					icon("alert"),
					el("span", { text: response.error }),
				]),
			]),
		);
		return;
	}
	const copyButton = el(
		"button",
		{
			class: "k-button ghost icon small",
			title: t("Copy"),
			"aria-label": t("Copy"),
			onclick: () => void copy(response.body, copyButton, false),
		},
		[icon("copy")],
	);
	responseHead.replaceChildren(
		el("span", {
			class: `k-badge ${statusKind(response.status)} soap-status`,
			text: `${response.status} ${response.statusText}`.trim(),
			title: `${response.time} ms · ${formatSize(response.size)}`,
		}),
		...(response.fault ? [el("span", { class: "k-badge error", text: t("SOAP fault") })] : []),
		el("span", { class: "soap-metric" }, [
			el("span", { class: "k-muted soap-metric-label", text: `${t("Time")} ` }),
			el("strong", { text: `${response.time} ms` }),
		]),
		el("span", { class: "soap-metric" }, [
			el("span", { class: "k-muted soap-metric-label", text: `${t("Size")} ` }),
			el("strong", { text: formatSize(response.size) }),
		]),
		el("span", { class: "k-spacer" }),
		el(
			"div",
			{ class: "k-segmented" },
			["pretty", "raw", "tree"].map((mode) =>
				el(
					"button",
					{
						type: "button",
						"aria-pressed": String(mode === responseMode),
						onclick: () => {
							responseMode = mode;
							drawResponse();
						},
					},
					[document.createTextNode(t({ pretty: "Pretty", raw: "Raw", tree: "Tree" }[mode]))],
				),
			),
		),
		responseFind.button,
		compareButton(),
		el(
			"button",
			{
				class: "k-button ghost icon small",
				title: t("Save as a mock"),
				"aria-label": t("Save as a mock"),
				onclick: () => void openMock(),
			},
			[icon("server")],
		),
		copyButton,
	);
	responseTabs.replaceChildren(
		...[
			["body", t("Body")],
			["headers", t("Headers")],
		].map(([id, label]) =>
			el(
				"button",
				{
					class: "k-tab",
					role: "tab",
					"aria-selected": String(responseTab === id),
					onclick: () => {
						responseTab = id;
						drawResponse();
					},
				},
				[document.createTextNode(label)],
			),
		),
	);
	if (responseTab === "headers") {
		const table = (rows) =>
			el("table", { class: "k-table" }, [
				el(
					"tbody",
					{},
					Object.entries(rows).map(([name, value]) =>
						el("tr", {}, [
							el("td", { class: "k-mono soap-header-name", text: name }),
							el("td", { class: "k-mono", text: value }),
						]),
					),
				),
			]);
		const sentEnvelope = el("pre", { class: "k-code wrap soap-response" });
		renderBody(sentEnvelope, response.sentEnvelope ?? "", "xml");
		responseBody.replaceChildren(
			table(response.headers),
			el("p", { class: "k-section-title soap-sent-title", text: t("Sent headers") }),
			table(response.sentHeaders),
			...(response.sentEnvelope && response.sentEnvelope !== response.envelopeTyped
				? [
						el("p", {
							class: "k-section-title soap-sent-title",
							text: t("Sent envelope (with WS-Security)"),
						}),
						sentEnvelope,
					]
				: []),
		);
		return;
	}
	const parts = [];
	if (response.fault) {
		parts.push(
			el("div", { class: "k-notice error soap-fault" }, [
				icon("alert"),
				el("div", {}, [
					el("strong", { text: response.fault.code || t("SOAP fault") }),
					el("div", { text: response.fault.message }),
				]),
			]),
		);
	}
	if (responseMode === "tree") {
		parts.push(
			xmlTree(response.body, {
				t,
				actions: (node) => [
					...(node.leaf
						? [
								{
									label: t("Assert this value in a test case"),
									short: t("Assert"),
									icon: "check",
									run: (info) => {
										const step = requestStep(chosen, {
											version: versionSelect.value,
											endpoint: endpointInput.value,
											envelope: editor.value,
											headers: extraHeaders.map((row) => ({ ...row })),
											auth: { ...auth },
										});
										step.assertions.push({
											...defaultAssertion("xpath"),
											expression: info.xpath,
											expected: info.value,
										});
										tests.addToCase(step, {
											suiteName: `${suiteBase()} TestSuite`,
											caseName: `${chosen.operation.name} TestCase`,
										});
									},
								},
							]
						: []),
					{
						label: t("Copy XPath"),
						short: "XPath",
						run: (info, button) => void copy(info.xpath, button),
					},
				],
			}),
		);
	} else {
		const pre = el("pre", { class: "k-code wrap soap-response" });
		if (responseMode === "pretty") renderBody(pre, response.body, "xml");
		else pre.textContent = response.body;
		parts.push(pre);
	}
	responseBody.replaceChildren(...parts);
}

/** The current request, as the host's `call` and `prepare` take it. */
const currentRequest = () => ({
	version: versionSelect.value,
	endpoint: endpointInput.value,
	action: chosen.operation.action,
	envelope: editor.value,
	headers: Object.fromEntries(
		extraHeaders.filter((row) => row.on && row.key !== "").map((row) => [row.key, row.value]),
	),
	auth,
});
const sourceOf = (selection) => ({
	wsdl: wsdl?.url ?? "",
	port: selection.port.name,
	operation: selection.operation.name,
	operationId: selection.operation.id,
});

/** Compare the response with the one before, or with the same request in another environment. */
function compareButton() {
	const button = el(
		"button",
		{
			class: "k-button ghost icon small",
			title: t("Compare"),
			"aria-label": t("Compare"),
			onclick: () => {
				const shown = response;
				const here = { title: shown.environment || t("No environment"), detail: shown.endpoint, text: shown.body };
				const elsewhere = async (env) => {
					const request = currentRequest();
					try {
						const other = await kalem.call("call", { ...request, environment: env?.id ?? "" });
						compare.open({
							left: here,
							right: { title: env?.name ?? t("No environment"), detail: other.endpoint, text: other.body },
						});
					} catch (error) {
						compare.open({ left: here, right: { title: env?.name ?? t("No environment"), detail: error.message, text: "" } });
					}
				};
				const active = envs.active();
				compare.menu(button, [
					{
						label: t("With the previous response"),
						icon: "history",
						disabled: !shown.previous,
						run: () =>
							compare.open({
								left: { title: t("Previous"), detail: shown.previous.endpoint, text: shown.previous.body },
								right: { title: t("This response"), detail: shown.endpoint, text: shown.body },
							}),
					},
					...envs
						.list()
						.filter((env) => env.id !== active?.id)
						.map((env) => ({
							label: t("Send in {name} and compare").replace("{name}", env.name),
							icon: "globe",
							hint: env.prod ? "PROD" : "",
							run: async () => {
								if (!(await envs.confirm(endpointInput.value, "", env))) return;
								await elsewhere(env);
							},
						})),
					...(active
						? [{ label: t("Send without an environment and compare"), icon: "globe", run: () => void elsewhere(null) }]
						: []),
				]);
			},
		},
		[icon("compare")],
	);
	return button;
}

async function send() {
	if (sending || chosen === null) return;
	if (!(await envs.confirm(endpointInput.value))) return;
	const target = chosen;
	const key = keyOf(target);
	sending = true;
	sendButton.disabled = true;
	drawResponse();
	let answer;
	try {
		const request = currentRequest();
		const previous = lastResponses.get(key);
		answer = await kalem.call("call", { ...request, record: true, source: sourceOf(target) });
		answer.envelopeTyped = request.envelope;
		answer.previous = previous && !previous.error ? { ...previous, previous: null } : null;
	} catch (error) {
		answer = { error: error.message };
	} finally {
		sending = false;
		sendButton.disabled = false;
	}
	lastResponses.set(key, answer);
	if (chosen !== null && keyOf(chosen) === key) response = answer;
	drawResponse();
}

// --- Save as a mock --------------------------------------------------------------------

const mockDialog = el("dialog", { class: "soap-dialog soap-mock-dialog" });
async function openMock() {
	if (chosen === null || response === null) return;
	const shown = response;
	const request = currentRequest();
	const { folder, servers } = await kalem.call("mockServers");
	const notice = el("div", { class: "k-notice error", hidden: true });
	const fail = (message) => {
		notice.replaceChildren(icon("alert"), el("span", { text: message }));
		notice.hidden = false;
	};
	const serverSelect = el("select", { class: "k-select", "aria-label": t("Mock server") }, [
		...servers.map((each) =>
			el("option", { value: each.id, text: `${each.name} · :${each.port} · ${fillCounts(t("{n} routes"), { n: each.routes })}` }),
		),
		el("option", { value: "", text: t("New mock server…") }),
	]);
	const portInput = el("input", { class: "k-input k-mono", type: "number", min: "1", max: "65535", value: "8089", "aria-label": t("Port") });
	const portRow = el("label", { class: "k-field" }, [el("span", { class: "k-label", text: t("Port") }), portInput]);
	const syncPort = () => (portRow.hidden = serverSelect.value !== "");
	serverSelect.addEventListener("change", syncPort);
	syncPort();
	const nameInput = el("input", { class: "k-input", value: chosen.operation.name, "aria-label": t("Route name") });
	const statusInput = el("input", { class: "k-input k-mono", type: "number", value: String(shown.status || 200), "aria-label": t("Status") });
	const bodyInput = el("textarea", { class: "k-input k-mono soap-mock-body", spellcheck: "false", "aria-label": t("Response") });
	bodyInput.value = prettyXml(shown.body ?? "") ?? shown.body ?? "";
	const useEnv = el("input", { type: "checkbox" });
	useEnv.checked = true;
	const saveButton = el("button", { class: "k-button primary" }, [document.createTextNode(t("Save the mock"))]);
	saveButton.addEventListener("click", async () => {
		notice.hidden = true;
		saveButton.disabled = true;
		try {
			const saved = await kalem.call("saveMock", {
				server: serverSelect.value,
				port: portInput.value,
				name: nameInput.value.trim() || chosen.operation.name,
				endpoint: request.endpoint,
				envelope: request.envelope,
				version: request.version,
				status: statusInput.value,
				body: bodyInput.value,
			});
			if (useEnv.checked) await envs.upsert("Mock", `http://127.0.0.1:${saved.server.port}`);
			mockDialog.close();
			toast(
				(saved.replaced ? t("The mock of {op} was updated in {server}.") : t("{op} is mocked in {server}."))
					.replace("{op}", chosen.operation.name)
					.replace("{server}", `${saved.server.name} (:${saved.server.port})`) +
					" " +
					t("Start it from the Mocks pane."),
			);
		} catch (error) {
			fail(error.message);
		} finally {
			saveButton.disabled = false;
		}
	});
	mockDialog.replaceChildren(
		el("header", { class: "soap-dialog-head" }, [
			el("strong", { text: t("Save as a mock") }),
			el("span", {
				class: "k-muted k-small",
				text: t("The Mock Server extension answers this operation with this response, kept in the folder's .kalem/mocks.json."),
			}),
		]),
		el("div", { class: "soap-pad soap-mock-body-wrap" }, [
			...(folder
				? [
						el("label", { class: "k-field" }, [el("span", { class: "k-label", text: t("Mock server") }), serverSelect]),
						portRow,
						el("div", { class: "soap-mock-row" }, [
							el("label", { class: "k-field" }, [el("span", { class: "k-label", text: t("Route name") }), nameInput]),
							el("label", { class: "k-field soap-mock-status" }, [el("span", { class: "k-label", text: t("Status") }), statusInput]),
						]),
						el("p", {
							class: "k-muted k-small",
							text: t("Answers POST {path} when the request's body has <{element}>.")
								.replace("{path}", pathFromEndpoint(request.endpoint))
								.replace("{element}", firstBodyElement(request.envelope) || "…"),
						}),
						el("label", { class: "k-field soap-mock-grow" }, [el("span", { class: "k-label", text: t("Response") }), bodyInput]),
						el("label", { class: "soap-import-check" }, [
							useEnv,
							el("span", { text: t("Add a \"Mock\" environment that sends to this server") }),
						]),
					]
				: [
						el("div", { class: "k-notice warn" }, [
							icon("alert"),
							el("span", { text: t("Open a folder first: mocks are kept in its .kalem/mocks.json.") }),
						]),
					]),
			notice,
		]),
		el("footer", { class: "soap-dialog-foot" }, [
			el("button", { class: "k-button ghost", onclick: () => mockDialog.close() }, [document.createTextNode(t("Cancel"))]),
			...(folder ? [saveButton] : []),
		]),
	);
	mockDialog.showModal();
}

const toaster = el("div", { class: "soap-toast", role: "status", hidden: true });
let toastTimer = 0;
function toast(text, kind = "ok") {
	toaster.dataset.kind = kind;
	toaster.replaceChildren(
		icon(kind === "error" ? "alert" : "check"),
		el("span", { text }),
		el("button", { class: "k-button ghost icon small", type: "button", title: t("Close"), "aria-label": t("Close"), onclick: () => (toaster.hidden = true) }, [icon("close")]),
	);
	toaster.hidden = false;
	clearTimeout(toastTimer);
	if (kind !== "error") toastTimer = setTimeout(() => (toaster.hidden = true), 3000);
}

const pathFromEndpoint = (endpoint) => {
	try {
		return new URL(endpoint).pathname;
	} catch {
		return "/";
	}
};
const firstBodyElement = (envelope) => {
	const body = bodyOf(parseXml(envelope).doc);
	return body?.firstElementChild?.localName ?? "";
};

// --- Copy as code ----------------------------------------------------------------------

let codeTarget = "curl";
let hideSecrets = true;
const codeDialog = el("dialog", { class: "soap-dialog soap-code-dialog" });
async function openCode() {
	if (chosen === null) return;
	const selection = chosen;
	const prepared = await kalem.call("prepare", currentRequest());
	const call = () => ({
		endpoint: prepared.request.endpoint,
		version: prepared.version,
		action: prepared.request.action,
		headers: prepared.headers,
		envelope: prepared.envelope,
		typedEnvelope: prepared.request.envelope,
		extraHeaders: prepared.request.headers,
		auth: prepared.request.auth,
		wsdlUrl: /^https?:/i.test(wsdl?.url ?? "") ? wsdl.url : "",
		defaultEndpoint: selection.port.endpoint,
		binding: selection.port.binding,
		operation: selection.operation.name,
		hideSecrets,
	});
	const output = el("pre", { class: "k-code soap-code-output k-scroll" });
	const copyCode = el(
		"button",
		{ class: "k-button primary", onclick: () => void copy(output.textContent, copyCode) },
		[icon("copy"), document.createTextNode(t("Copy"))],
	);
	const targets = el("div", { class: "k-segmented soap-code-targets", role: "tablist" });
	const draw = () => {
		targets.replaceChildren(
			...TARGETS.map((target) =>
				el(
					"button",
					{
						type: "button",
						"aria-pressed": String(target.id === codeTarget),
						onclick: () => {
							codeTarget = target.id;
							draw();
						},
					},
					[document.createTextNode(target.label)],
				),
			),
		);
		output.textContent = codeFor(codeTarget, call());
	};
	const secrets = el("input", { type: "checkbox" });
	secrets.checked = hideSecrets;
	secrets.addEventListener("change", () => {
		hideSecrets = secrets.checked;
		draw();
	});
	codeDialog.replaceChildren(
		el("header", { class: "soap-dialog-head" }, [
			el("strong", { text: t("Copy as code") }),
			el("span", {
				class: "k-muted k-small",
				text: prepared.environment
					? t("As it would go in {name}, with its server, properties and credentials.").replace("{name}", prepared.environment)
					: t("As it would go now, with its headers and credentials."),
			}),
		]),
		el("div", { class: "soap-code-body" }, [
			targets,
			el("label", { class: "soap-import-check" }, [
				secrets,
				el("span", { text: t("Read credentials from environment variables (SOAP_AUTHORIZATION, SOAP_USERNAME…)") }),
			]),
			output,
		]),
		el("footer", { class: "soap-dialog-foot" }, [
			el("button", { class: "k-button ghost", onclick: () => codeDialog.close() }, [document.createTextNode(t("Close"))]),
			copyCode,
		]),
	);
	draw();
	if (!codeDialog.open) codeDialog.showModal();
}
const loadTest = createLoadTest({
	kalem,
	t,
	request: () => currentRequest(),
	confirm: (request) =>
		envs.confirm(request.endpoint, t("A load test sends many calls to this environment.")),
	title: () => chosen?.operation.name ?? "",
});
const loadTestButton = el(
	"button",
	{ class: "k-button ghost small", title: t("Load test"), onclick: () => chosen && loadTest.open() },
	[icon("play"), document.createTextNode(t("Load test"))],
);
const codeButton = el(
	"button",
	{ class: "k-button ghost small", title: t("Code"), onclick: () => void openCode() },
	[icon("code"), document.createTextNode(t("Code"))],
);

// --- Environments ---------------------------------------------------------------------

const envs = createEnvironments({
	kalem,
	t,
	onChange: () => {
		if (chosen !== null && view === "services") drawActionLine();
		if (view === "tests") tests.environmentChanged();
	},
});
function drawActionLine() {
	if (chosen === null) return;
	const env = envs.active();
	const moved = envs.where(endpointInput.value);
	sendButton.classList.toggle("danger", env?.prod === true);
	const fromEnv = env !== null && normalizeAuth(env.auth).type !== "none";
	credentialsButton.show(fromEnv ? env.auth : auth, fromEnv ? env.name : "");
	actionLine.replaceChildren(
		el("span", { class: "k-muted", text: "SOAPAction " }),
		document.createTextNode(chosen.operation.action || "—"),
		...(env
			? [
					el("span", { class: `k-badge ${env.prod ? "error" : "info"} soap-env-badge`, text: env.name }),
					...(moved ? [el("span", { class: "k-muted soap-moved", text: `→ ${moved}` })] : []),
				]
			: []),
	);
}
let targetTimer = 0;
let writeTarget = null;
/** An endpoint or version set by hand stays with the request; empty or the WSDL's own brings that back. */
function keepTarget() {
	if (chosen === null) return;
	const key = keyOf(chosen);
	const { port } = chosen;
	const endpoint = endpointInput.value.trim();
	const own = (endpoint === "" || endpoint === port.endpoint) && versionSelect.value === port.version;
	const value = own ? null : { endpoint: endpoint || port.endpoint, version: versionSelect.value };
	if (own) delete targets[key];
	else targets[key] = value;
	if (writeTarget?.key !== key) writeTarget?.();
	clearTimeout(targetTimer);
	writeTarget = () => {
		clearTimeout(targetTimer);
		writeTarget = null;
		void persist("keepTarget", { key, value });
	};
	writeTarget.key = key;
	targetTimer = setTimeout(() => writeTarget?.(), 400);
}
endpointInput.addEventListener("input", () => {
	drawActionLine();
	keepTarget();
});
endpointInput.addEventListener("blur", () => {
	if (endpointInput.value.trim() !== "" || chosen === null) return;
	endpointInput.value = chosen.port.endpoint;
	drawActionLine();
});
versionSelect.addEventListener("change", keepTarget);

// --- Import ---------------------------------------------------------------------------

const importButton = el(
	"button",
	{
		class: "k-button ghost icon small",
		title: t("Import"),
		"aria-label": t("Import"),
		onclick: () => importer.open(),
	},
	[icon("download")],
);


/** Finds the loaded WSDL's operation an imported call is for: by SOAPAction, else by name. */
function matchingOperation(call) {
	if (wsdl === null || isImported(wsdl.url)) return null;
	const all = wsdl.services.flatMap((service) =>
		service.ports.flatMap((port) =>
			port.operations.map((operation) => ({ service, port, operation })),
		),
	);
	const sameVersion = (each) => each.port.version === call.version;
	const byAction = all.filter(
		(each) => call.action !== "" && each.operation.action === call.action,
	);
	const byName = all.filter((each) => each.operation.name === call.name);
	return byAction.find(sameVersion) ?? byAction[0] ?? byName.find(sameVersion) ?? byName[0] ?? null;
}

async function useCalls(calls) {
	const match = calls.length === 1 ? matchingOperation(calls[0]) : null;
	if (match !== null) {
		const [call] = calls;
		select(match);
		const formatted = prettyEnvelope(call.envelope) ?? call.envelope;
		envelopes[keyOf(match)] = formatted;
		void persist("keepEnvelope", { key: keyOf(match), value: formatted });
		extraHeaders = Object.entries(call.headers).map(([key, value]) => ({ key, value, on: true }));
		auth = normalizeAuth(call.auth, call);
		keepSettings();
		draw();
		if (call.endpoint !== "") {
			endpointInput.value = call.endpoint;
			drawActionLine();
			keepTarget();
		}
		return;
	}
	const tidy = calls.map((call) => ({
		...call,
		envelope: prettyEnvelope(call.envelope) ?? call.envelope,
	}));
	const { workspace, ids } = await kalem.call("importCalls", { calls: tidy });
	show(workspace, (operation) => operation.id === ids[0]);
	recent = await kalem.call("recent");
	draw();
}

const importer = createImport({
	t,
	matchingOperation,
	known: (name) =>
		recent.some((each) => each.url === `${IMPORTED}/${name}`) || tests.projects().has(name),
	onWsdl: async (text, name) => {
		show(await kalem.call("loadText", { text, name }));
		recent = await kalem.call("recent");
		adding = false;
		view = "services";
		draw();
	},
	onCalls: async (calls) => {
		view = "services";
		adding = false;
		await useCalls(calls);
	},
	onCases: (text) => tests.takeFile(text),
	onProject: async (project) => {
		await tests.flush();
		const { workspace, suites, first } = await kalem.call("importProject", {
			name: project.name,
			calls: project.calls,
			suites: project.suites,
		});
		recent = await kalem.call("recent");
		adding = false;
		if (workspace !== null) show(workspace);
		if (first !== null) tests.show(suites, first);
		else {
			view = "services";
			draw();
		}
		toast(t("{name} is imported and kept.").replace("{name}", project.name));
	},
});

const credentials = createCredentials({ t });

/** A protected WSDL's credentials: kept for its address, then it is loaded again. */
function openWsdlCredentials(address) {
	const kept = settings[address] ?? {};
	const known = normalizeAuth(kept.auth);
	credentials.open({
		detail: address,
		action: t("Save and load"),
		targets: [
			{
				id: address,
				label: t("This service"),
				auth: known,
				forWsdl: true,
				save: async (next) => {
					settings[address] = { auth: next, headers: kept.headers ?? [] };
					if (chosen !== null && scopeOf(chosen) === address) auth = normalizeAuth(next);
					await persist("keepSettings", { scope: address, ...settings[address] });
				},
			},
		],
		done: () => load(address, true),
	});
}

const credentialsButton = credentials.button(() => {
	if (chosen === null) return;
	const own = chosen.operation.id === undefined;
	credentials.open({
		detail: own ? (wsdl?.url ?? "") : chosen.operation.name,
		targets: [
			{
				id: "own",
				label: own ? t("This service") : t("This request"),
				auth,
				hint: own
					? t("Kept for all of this WSDL's operations, and used to load it.")
					: t("Kept with this imported request."),
				save: (next) => {
					auth = next;
					drawActionLine();
					return keepSettings(0);
				},
			},
			...envs.credentialTargets(),
		],
		selected: envs.credentialTarget() ?? "own",
	});
});

// --- Tests ----------------------------------------------------------------------------

const requestStep = (selection, values) => ({
	type: "request",
	name: selection.operation.name,
	wsdl: wsdl?.url ?? "",
	port: selection.port.name,
	operation: selection.operation.name,
	version: values.version,
	endpoint: values.endpoint,
	action: selection.operation.action ?? "",
	envelope: values.envelope,
	headers: values.headers,
	auth: values.auth,
	assertions: [defaultAssertion("notFault")],
});

/** The auth and headers a new test step of the operation starts with. */
function keptFor(selection) {
	const kept = settings[scopeOf(selection)];
	const { operation } = selection;
	if (kept !== undefined)
		return {
			auth: normalizeAuth(kept.auth),
			headers: (kept.headers ?? []).map((row) => ({ ...row })),
		};
	return {
		auth: normalizeAuth(operation.auth, operation),
		headers: Object.entries(operation.headers ?? {}).map(([key, value]) => ({
			key,
			value,
			on: true,
		})),
	};
}

/** The loaded WSDL's operations, each ready to become a test step. */
function operations() {
	if (wsdl === null) return [];
	return wsdl.services.flatMap((service) =>
		service.ports.flatMap((port) =>
			port.operations.map((operation) => {
				const selection = { service, port, operation };
				return {
					label: `${port.name} › ${operation.name}`,
					make: () =>
						requestStep(selection, {
							version: port.version,
							endpoint: port.endpoint,
							envelope: envelopes[keyOf(selection)] ?? operation.sample,
							...keptFor(selection),
						}),
				};
			}),
		),
	);
}

const tests = createTests({
	kalem,
	t,
	operations,
	openImport: () => importer.open(),
	credentials,
	envs,
	onSelect: (at) => keepSession({ test: at }),
	onError: (error) => toast(t(error.message), "error"),
	confirmRun: () => envs.confirm("", t("The test run's requests go to this environment.")),
	reveal: () => {
		view = "tests";
		draw();
	},
});

const addToCaseButton = el(
	"button",
	{
		class: "k-button ghost small",
		onclick: () => {
			if (chosen === null) return;
			tests.addToCase(
				requestStep(chosen, {
					version: versionSelect.value,
					endpoint: endpointInput.value,
					envelope: editor.value,
					headers: extraHeaders.map((row) => ({ ...row })),
					auth: { ...auth },
				}),
				{
					suiteName: `${suiteBase()} TestSuite`,
					caseName: `${chosen.operation.name} TestCase`,
				},
			);
		},
	},
	[icon("plus"), document.createTextNode(t("Add to test case"))],
);

const viewSwitch = el("div", { class: "k-segmented soap-view-switch", role: "group" });
const servicesSide = el("div", { class: "soap-side-part" });
const testsSide = el("div", { class: "soap-side-part" }, [tests.side]);

// --- History --------------------------------------------------------------------------

/** Opens a call from the history as the request: in its WSDL's operation when it can. */
async function restore(entry) {
	const source = entry.source ?? {};
	let found = null;
	if (source.wsdl && !isImported(source.wsdl)) {
		try {
			if (wsdl?.url !== source.wsdl) show(await kalem.call("load", { url: source.wsdl }));
			adding = false;
			for (const service of wsdl.services)
				for (const port of service.ports)
					for (const operation of port.operations)
						if (found === null && port.name === source.port && operation.name === source.operation)
							found = { service, port, operation };
		} catch {
			found = null;
		}
	}
	if (found === null && source.operationId) {
		const workspace = await kalem.call("load", { url: isImported(source.wsdl) ? source.wsdl : IMPORTED });
		for (const service of workspace.services)
			for (const port of service.ports)
				for (const operation of port.operations)
					if (found === null && operation.id === source.operationId) {
						show(workspace);
						found = { service, port, operation };
					}
	}
	if (found === null) {
		const { workspace, ids } = await kalem.call("importCalls", {
			calls: [
				{
					name: source.operation || "Request",
					version: entry.version,
					endpoint: entry.endpoint,
					action: entry.action,
					envelope: entry.envelope,
					headers: {},
				},
			],
		});
		show(workspace, (operation) => operation.id === ids[0]);
	} else {
		select(found);
		envelopes[keyOf(found)] = entry.envelope;
		void persist("keepEnvelope", { key: keyOf(found), value: entry.envelope });
	}
	recent = await kalem.call("recent");
	view = "services";
	requestTab = "envelope";
	draw();
}

const compare = createCompare(t);
const history = createHistory({ kalem, t, onRestore: (entry) => void restore(entry), compare });
const historySide = el("div", { class: "soap-side-part" }, [history.side]);

// --- The page --------------------------------------------------------------------------

const main = el("main", { class: "soap-main" });
for (const button of [addToCaseButton, codeButton, loadTestButton, resetButton])
	button.title ||= button.textContent.trim();
const workspace = el("div", { class: "soap-workspace" }, [
	el("div", { class: "k-toolbar soap-toolbar" }, [
		title,
		el("span", { class: "k-spacer" }),
		addToCaseButton,
		codeButton,
		loadTestButton,
		resetButton,
	]),
	el("div", { class: "soap-line" }, [
		el("div", { class: "soap-request-line" }, [
			el("div", { class: "k-group" }, [versionSelect, endpointInput, sendButton]),
			credentialsButton.box,
		]),
		actionLine,
	]),
	el("div", { class: "k-split soap-split" }, [
		el("section", { class: "soap-pane" }, [
			el("div", { class: "find-tabs" }, [requestTabs, requestFind.button, beautifyButton]),
			requestFind.bar,
			requestBody,
			issuesBar,
		]),
		el("section", { class: "soap-pane soap-response-pane" }, [
			el("div", { class: "soap-response-bar" }, [responseTabs, responseHead]),
			responseFind.bar,
			responseBody,
		]),
	]),
]);
const nothing = el("div", { class: "k-empty" }, [
	el("span", { class: "k-empty-icon" }, [icon("list")]),
	el("strong", { text: t("Pick an operation") }),
	el("p", { text: t("Its request opens here, ready to fill in and send.") }),
]);

/** Without a service there is no operation to pick: the ways to get one. */
const welcome = el("div", { class: "k-empty" }, [
	el("span", { class: "k-empty-icon" }, [icon("file")]),
	el("strong", { text: t("Load a WSDL") }),
	el("p", { text: t("Its services and operations are listed at the left, each with a sample request made from its schema.") }),
	el("div", { class: "soap-welcome-actions" }, [
		el("button", { class: "k-button primary", onclick: () => (view = "services", draw(), wsdlInput.focus()) }, [icon("plus"), document.createTextNode(t("Type its address"))]),
		el("button", { class: "k-button", onclick: () => importer.open() }, [icon("download"), document.createTextNode(t("Import a project or a file"))]),
	]),
]);

function drawSwitch() {
	viewSwitch.replaceChildren(
		...[
			["services", t("Services")],
			["tests", t("Tests")],
			["history", t("History")],
		].map(([id, label]) =>
			el(
				"button",
				{
					type: "button",
					"aria-pressed": String(view === id),
					"data-view": id,
					onclick: () => {
						view = id;
						draw();
						if (id === "history") void history.load();
					},
				},
				[document.createTextNode(label)],
			),
		),
	);
	servicesSide.hidden = view !== "services";
	testsSide.hidden = view !== "tests";
	historySide.hidden = view !== "history";
}

function draw() {
	keepSession({
		view,
		url: wsdl?.url ?? session.url,
		operation: chosen
			? { id: chosen.operation.id, name: chosen.operation.name, port: chosen.port.name }
			: session.operation,
	});
	drawSwitch();
	if (view === "tests") {
		tests.draw();
		main.replaceChildren(tests.main);
		return;
	}
	if (view === "history") {
		history.draw();
		main.replaceChildren(history.main);
		return;
	}
	drawTree();
	if (chosen === null) {
		main.replaceChildren(wsdl === null && !loading ? welcome : nothing);
		return;
	}
	main.replaceChildren(workspace);
	title.replaceChildren(
		el("strong", { class: "soap-op-name", text: chosen.operation.name }),
		el("span", {
			class: "k-muted k-small",
			text: `${serviceName(chosen.service)} › ${chosen.port.name}`,
		}),
	);
	const target = targets[keyOf(chosen)];
	versionSelect.value = target?.version ?? chosen.port.version;
	endpointInput.value = target?.endpoint ?? chosen.port.endpoint;
	drawActionLine();
	editor.value = unfolded(envelopes[keyOf(chosen)] ?? chosen.operation.sample);
	drawRequest();
	validate();
	drawResponse();
}

const layout = el("div", { class: "soap-layout" }, [
	el("aside", { class: "k-sidebar soap-side" }, [
		el("div", { class: "soap-view-bar" }, [viewSwitch]),
		envs.bar,
		servicesSide,
		testsSide,
		historySide,
	]),
	main,
]);
const loadForm = el("div", { class: "soap-load" }, [
	el("div", { class: "soap-load-row" }, [wsdlInput, loadButton]),
]);
servicesSide.append(
	el("div", { class: "soap-source-row" }, [
		sourceSelect,
		reloadButton,
		addButton,
		importButton,
		moreButton,
	]),
	loadForm,
	sideNotice,
	filterBox,
	el("div", { class: "k-scroll k-grow soap-side-scroll" }, [tree]),
);
app.append(
	layout,
	credentials.dialog,
	importer.dialog,
	...tests.dialogs,
	...envs.dialogs,
	compare.dialog,
	codeDialog,
	loadTest.dialog,
	mockDialog,
	toaster,
	changesDialog,
);

resizer(layout, {
	label: t("Sidebar width"),
	min: 220,
	max: () => Math.min(620, layout.clientWidth * 0.6),
	initial: 300,
	onChange: (width) => keepSession({ sideWidth: width }),
});

window.addEventListener("pagehide", () => {
	for (const { timer, write } of [...keepTimers.values(), ...settingsTimers.values()]) {
		clearTimeout(timer);
		write();
	}
	writeTarget?.();
	void tests.flush();
	if (sessionTimer !== 0) flushSession();
});

[recent, envelopes, settings, targets, session] = await Promise.all([
	kalem.call("recent"),
	kalem.call("envelopes"),
	kalem.call("settings"),
	kalem.call("targets"),
	kalem.call("session"),
	envs.load(),
]);
await tests.load(session.test ?? null);
layout.style.setProperty("--soap-side", `${session.sideWidth ?? 300}px`);
if (["services", "tests", "history"].includes(session.view)) view = session.view;
if (view === "history") void history.load();
const last = session.operation;
draw();
if (recent.some((each) => each.url === session.url)) {
	await load(session.url, false, (operation, port) =>
		last?.id !== undefined
			? operation.id === last.id
			: operation.name === last?.name && port.name === last?.port,
	);
}
restored = true;
draw();
