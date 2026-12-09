import { authLabel, normalizeAuth } from "./auth.js";
import { authForm } from "./auth-form.js";
import { codeFor, TARGETS } from "./codegen.js";
import { createLoadTest } from "./loadtest-ui.js";
import { createCompare } from "./compare-ui.js";
import { createEnvironments } from "./env-ui.js";
import { createHistory } from "./history-ui.js";
import { xmlTree } from "./xml-tree.js";
import { formView } from "./form-view.js";
import { bodyOf, parseXml, validateEnvelope } from "./schema.js";
import { el, formatSize, highlightXml, icon, prettyXml, renderBody } from "./highlight.js";
import { translator } from "./i18n.js";
import { parseSoapImport } from "./import.js";
import { isSoapUiProject, parseSoapUiProject } from "./soapui.js";
import { defaultAssertion } from "./testing.js";
import { createTests } from "./tests-ui.js";

const kalem = window.kalem;
const t = translator(kalem.language);
const app = document.getElementById("app");

let wsdl = null;
let recent = [];
let envelopes = {};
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
const nameOf = (item) => (item.url === IMPORTED ? t("Imported requests") : item.name);
const serviceName = (service) => (wsdl?.url === IMPORTED ? t("Imported") : service.name);

/** Where auth and headers are kept: the WSDL, or the imported request itself. */
const scopeOf = (selection) =>
	selection.operation.id === undefined ? wsdl?.url : `${IMPORTED}#${selection.operation.id}`;

/** Picks an operation, with the auth and headers kept for it (an imported one brings its own). */
function select(selection) {
	chosen = selection;
	response = null;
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

const settingsTimers = new Map();
/** Keeps the request's auth and headers, so they are there on the next call and the next start. */
function keepSettings() {
	if (chosen === null) return;
	const scope = scopeOf(chosen);
	const kept = { auth: { ...auth }, headers: extraHeaders.map((row) => ({ ...row })) };
	settings[scope] = kept;
	drawAuthCount();
	clearTimeout(settingsTimers.get(scope));
	settingsTimers.set(
		scope,
		setTimeout(() => {
			settingsTimers.delete(scope);
			void kalem.call("keepSettings", { scope, ...kept });
		}, 300),
	);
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
const userInput = el("input", {
	class: "k-input",
	placeholder: t("Username"),
	autocomplete: "off",
	spellcheck: "false",
	"aria-label": t("Username"),
});
const passwordInput = el("input", {
	class: "k-input",
	type: "password",
	placeholder: t("Password"),
	autocomplete: "off",
	"aria-label": t("Password"),
});

/** The Basic auth kept for this address, in the fields under it. */
function fillLogin(scope) {
	const kept = normalizeAuth(settings[scope]?.auth);
	userInput.value = kept.type === "basic" ? kept.username : "";
	passwordInput.value = kept.type === "basic" ? kept.password : "";
}

/** Keeps what the fields say as the address's Basic auth, then loads it. */
async function loadFromBar() {
	const scope = wsdlInput.value.trim();
	if (/^https?:\/\//i.test(scope)) {
		const kept = settings[scope] ?? {};
		const before = normalizeAuth(kept.auth);
		const username = userInput.value;
		const password = passwordInput.value;
		let next = null;
		if (username !== "" || password !== "")
			next = normalizeAuth({ ...before, type: "basic", username, password });
		else if (before.type === "basic") next = normalizeAuth(null);
		if (next !== null) {
			settings[scope] = { auth: next, headers: kept.headers ?? [] };
			await kalem.call("keepSettings", { scope, ...settings[scope] });
			if (chosen !== null && scopeOf(chosen) === scope) auth = normalizeAuth(next);
		}
	}
	await load(scope, wsdl?.url === scope);
}

for (const input of [wsdlInput, userInput, passwordInput])
	input.addEventListener("keydown", (event) => {
		if (event.key === "Enter") void loadFromBar();
	});
wsdlInput.addEventListener("change", () => fillLogin(wsdlInput.value.trim()));
const loadButton = el(
	"button",
	{ class: "k-button primary", onclick: () => void loadFromBar() },
	[document.createTextNode(t("Load"))],
);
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

async function load(url, force = false) {
	sideNotice.hidden = true;
	loadButton.disabled = true;
	loadButton.replaceChildren(el("span", { class: "k-spinner" }));
	try {
		const next = await kalem.call("load", { url, force });
		[recent, settings] = await Promise.all([kalem.call("recent"), kalem.call("settings")]);
		show(next);
		draw();
	} catch (error) {
		const locked = / answered 40[13]\b/.test(error.message);
		if (locked && userInput.value === "") userInput.focus();
		sideNotice.replaceChildren(
			el("div", { class: "k-notice error" }, [
				icon("alert"),
				el("div", {}, [
					el("span", { text: error.message }),
					...(locked
						? [
								el("div", { class: "soap-notice-action" }, [
									el(
										"button",
										{ class: "k-button small", onclick: () => openCredentials() },
										[icon("key"), document.createTextNode(t("Set credentials…"))],
									),
								]),
							]
						: []),
				]),
			]),
		);
		sideNotice.hidden = false;
	} finally {
		loadButton.disabled = false;
		loadButton.replaceChildren(document.createTextNode(t("Load")));
	}
}

function show(next, pick = null) {
	wsdl = next;
	wsdlInput.value = wsdl.url === IMPORTED || wsdl.url.startsWith("text:") ? "" : wsdl.url;
	fillLogin(wsdlInput.value);
	chosen = null;
	response = null;
	for (const service of wsdl.services)
		for (const port of service.ports)
			for (const operation of port.operations)
				if (chosen === null && (pick === null || pick(operation)))
					select({ service, port, operation });
}

function drawTree() {
	if (wsdl === null) {
		tree.replaceChildren(
			el("div", { class: "k-empty soap-side-empty" }, [
				el("span", { class: "k-empty-icon" }, [icon("file")]),
				el("strong", { text: t("Load a WSDL") }),
				el("p", {
					text: t(
						"Its services and operations show here, each with a sample request made from its schema.",
					),
				}),
			]),
			...(recent.length === 0
				? []
				: [
						el("p", { class: "k-section-title soap-recent-title", text: t("Recent") }),
						el(
							"ul",
							{ class: "k-list" },
							recent.map((item) =>
								el(
									"li",
									{ class: "k-list-item", title: item.url, onclick: () => void load(item.url) },
									[
										icon(
											item.url === IMPORTED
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
														recent = await kalem.call("forget", item.url);
														drawTree();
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
			groups.push(
				el("section", { class: "soap-port" }, [
					el("header", { class: "soap-port-head", title: port.endpoint }, [
						el("span", { class: "soap-port-name", text: `${serviceName(service)} › ${port.name}` }),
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
													el(
														"button",
														{
															class: "k-button ghost icon small",
															title: t("Delete"),
															"aria-label": t("Delete"),
															onclick: async (event) => {
																event.stopPropagation();
																const keptId = chosen?.operation.id;
																show(
																	await kalem.call("forgetImported", operation.id),
																	(each) => each.id === keptId,
																);
																if (wsdl.services.length === 0) wsdl = null;
																else if (chosen === null) show(wsdl);
																recent = await kalem.call("recent");
																draw();
															},
														},
														[icon("trash")],
													),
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
				text: `${wsdl.services.reduce((n, service) => n + service.ports.reduce((m, port) => m + port.operations.length, 0), 0)} ${t("operations")}`,
			}),
		]),
		...(wsdl.changes ? [changesBanner(wsdl.changes)] : []),
		el("div", { class: "k-search soap-filter" }, [icon("search"), opFilter]),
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
		.map(([n, text]) => t(text).replace("{n}", n))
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
	await kalem.call("acceptChanges", wsdl.url);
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
			void kalem.call("keepEnvelope", { key: keyOf(chosen), text: "" });
			delete envelopes[keyOf(chosen)];
			paint();
		},
	},
	[icon("refresh"), document.createTextNode(t("Reset to sample"))],
);
const formatButton = el(
	"button",
	{
		class: "k-button ghost small",
		onclick: () => {
			const formatted = prettyXml(editor.value);
			if (formatted !== null) {
				editor.value = formatted;
				keep();
				paint();
			}
		},
	},
	[icon("code"), document.createTextNode(t("Format"))],
);

const requestTabs = el("div", { class: "k-tabs", role: "tablist" });
const authCount = el("span", { class: "k-tab-count", hidden: true });
const headerCount = el("span", { class: "k-tab-count", hidden: true });
for (const [id, label, count] of [
	["envelope", t("Envelope"), null],
	["form", t("Form"), null],
	["headers", t("Headers"), headerCount],
	["auth", t("Auth"), authCount],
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
function drawAuthCount() {
	authCount.textContent = authLabel(auth);
	authCount.hidden = authCount.textContent === "";
	const headers = extraHeaders.filter((row) => row.on && row.key !== "").length;
	headerCount.textContent = String(headers);
	headerCount.hidden = headers === 0;
}
const requestBody = el("div", { class: "soap-pane-body" });

/** The envelope, editable, with its colours drawn underneath. */
const editor = el("textarea", {
	class: "soap-editor-input",
	spellcheck: "false",
	"aria-label": t("Envelope"),
});
const shade = el("pre", { class: "k-code soap-editor-shade", "aria-hidden": "true" });
const marksInner = el("div", { class: "soap-editor-marks-inner" });
const marks = el("div", { class: "soap-editor-marks", "aria-hidden": "true" }, [marksInner]);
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
						? el("span", { class: "soap-issues-errors", text: (errors === 1 ? t("1 error") : t("{n} errors").replace("{n}", String(errors))) })
						: null,
					warnings > 0
						? el("span", { class: "soap-issues-warnings", text: (warnings === 1 ? t("1 warning") : t("{n} warnings").replace("{n}", String(warnings))) })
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
let keepTimer = 0;
const keep = () => {
	if (chosen === null) return;
	envelopes[keyOf(chosen)] = editor.value;
	clearTimeout(keepTimer);
	keepTimer = setTimeout(
		() => void kalem.call("keepEnvelope", { key: keyOf(chosen), text: editor.value }),
		400,
	);
};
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
	} else {
		requestBody.replaceChildren(
			el("div", { class: "k-scroll soap-fill" }, [
				authForm(auth, keepSettings, t, {
					hint:
						chosen?.operation.id === undefined
							? t("Kept for all of this WSDL's operations, and used to load it.")
							: t("Kept with this imported request."),
				}),
			]),
		);
	}
	drawAuthCount();
	drawIssues();
}

// --- Response --------------------------------------------------------------------------

const responseHead = el("div", { class: "soap-response-head" });
const responseTabs = el("div", { class: "k-tabs", role: "tablist" });
const responseBody = el("div", { class: "soap-pane-body k-scroll" });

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
			el("span", { class: "k-muted soap-metric-label", text: "Time " }),
			el("strong", { text: `${response.time} ms` }),
		]),
		el("span", { class: "soap-metric" }, [
			el("span", { class: "k-muted soap-metric-label", text: "Size " }),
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
											suiteName: `${wsdl.url === IMPORTED ? t("Imported") : wsdl.name} TestSuite`,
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
	sending = true;
	sendButton.disabled = true;
	drawResponse();
	try {
		const request = currentRequest();
		const previous = lastResponses.get(keyOf(chosen));
		response = await kalem.call("call", { ...request, record: true, source: sourceOf(chosen) });
		response.envelopeTyped = request.envelope;
		response.previous = previous && !previous.error ? { ...previous, previous: null } : null;
		lastResponses.set(keyOf(chosen), response);
	} catch (error) {
		response = { error: error.message };
	} finally {
		sending = false;
		sendButton.disabled = false;
		drawResponse();
	}
}

const lastResponses = new Map();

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
			el("option", { value: each.id, text: `${each.name} · :${each.port} · ${t("{n} routes").replace("{n}", each.routes)}` }),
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
function toast(text) {
	toaster.replaceChildren(icon("check"), el("span", { text }));
	toaster.hidden = false;
	clearTimeout(toastTimer);
	toastTimer = setTimeout(() => (toaster.hidden = true), 6000);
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
	{ class: "k-button ghost small", onclick: () => chosen && loadTest.open() },
	[icon("play"), document.createTextNode(t("Load test"))],
);
const codeButton = el(
	"button",
	{ class: "k-button ghost small", onclick: () => void openCode() },
	[icon("code"), document.createTextNode(t("Code"))],
);

// --- Environments ---------------------------------------------------------------------

const envs = createEnvironments({
	kalem,
	t,
	onChange: () => {
		if (chosen !== null && view === "services") drawActionLine();
	},
});
function drawActionLine() {
	if (chosen === null) return;
	const env = envs.active();
	const moved = envs.where(endpointInput.value);
	sendButton.classList.toggle("danger", env?.prod === true);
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
endpointInput.addEventListener("input", drawActionLine);

// --- Import ---------------------------------------------------------------------------

const FORMATS = {
	curl: "cURL",
	fetch: "fetch",
	powershell: "PowerShell",
	http: "HTTP",
	har: "HAR",
	wsdl: "WSDL",
	envelope: "SOAP envelope",
	soapui: "SoapUI",
};

const importButton = el(
	"button",
	{
		class: "k-button icon",
		title: t("Import"),
		"aria-label": t("Import"),
		onclick: () => openImport(),
	},
	[icon("download")],
);
const dialog = el("dialog", { class: "soap-dialog" });

/** Finds the loaded WSDL's operation an imported call is for: by SOAPAction, else by name. */
function matchingOperation(call) {
	if (wsdl === null || wsdl.url === IMPORTED) return null;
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
		const formatted = prettyXml(call.envelope) ?? call.envelope;
		envelopes[keyOf(match)] = formatted;
		void kalem.call("keepEnvelope", { key: keyOf(match), text: formatted });
		extraHeaders = Object.entries(call.headers).map(([key, value]) => ({ key, value, on: true }));
		auth = normalizeAuth(call.auth, call);
		keepSettings();
		draw();
		if (call.endpoint !== "") endpointInput.value = call.endpoint;
		return;
	}
	const tidy = calls.map((call) => ({
		...call,
		envelope: prettyXml(call.envelope) ?? call.envelope,
	}));
	const { workspace, ids } = await kalem.call("importCalls", { calls: tidy });
	show(workspace, (operation) => operation.id === ids[0]);
	recent = await kalem.call("recent");
	draw();
}

function openImport() {
	let browserHeaders = false;
	const input = el("textarea", {
		class: "k-textarea k-mono soap-import-input",
		spellcheck: "false",
		"aria-label": t("Text to import"),
		placeholder: `curl 'https://…/Service' -H 'SOAPAction: "…"' --data-raw '<soapenv:Envelope …>'`,
	});
	const preview = el("div", { class: "soap-import-preview k-scroll" });
	const openButton = el("button", { class: "k-button primary" });
	const fileInput = el("input", {
		type: "file",
		hidden: true,
		accept: ".wsdl,.xml,.har,.json,.txt,.sh",
		"aria-label": t("Choose a file"),
	});
	let fileName = "";
	const readFile = async (file) => {
		fileName = file.name.replace(/\.(wsdl|xml)$/i, "");
		input.value = await file.text();
		update();
	};
	fileInput.addEventListener("change", () => {
		if (fileInput.files?.[0]) void readFile(fileInput.files[0]);
	});
	input.addEventListener("dragover", (event) => event.preventDefault());
	input.addEventListener("drop", (event) => {
		const file = event.dataTransfer?.files?.[0];
		if (!file) return;
		event.preventDefault();
		void readFile(file);
	});
	const keepBox = el("input", { type: "checkbox" });
	keepBox.addEventListener("change", () => {
		browserHeaders = keepBox.checked;
		update();
	});
	const failure = el("div", { class: "k-notice error", hidden: true });

	let found = { format: null, calls: [] };
	function update() {
		found = isSoapUiProject(input.value)
			? { format: "soapui", calls: [], project: parseSoapUiProject(input.value) }
			: parseSoapImport(input.value, { browserHeaders });
		failure.hidden = true;
		const count = found.calls.length;
		openButton.hidden = found.format !== "wsdl" && count === 0;
		const match = count === 1 ? matchingOperation(found.calls[0]) : null;
		openButton.replaceChildren(
			document.createTextNode(
				found.format === "wsdl"
					? t("Open the WSDL")
					: match !== null
						? t("Open in {name}").replace("{name}", match.operation.name)
						: count > 1
							? t("Add {n} requests").replace("{n}", String(count))
							: t("Open"),
			),
		);
		if (input.value.trim() === "") {
			preview.replaceChildren(
				el("p", {
					class: "k-muted k-small",
					text: t(
						"In the browser's DevTools, Network tab: right-click the call › Copy › Copy as cURL, then paste it here. A WSDL's text or a bare envelope works too.",
					),
				}),
			);
			return;
		}
		if (found.format === "soapui") {
			const { project } = found;
			openButton.hidden = project.error !== undefined;
			openButton.replaceChildren(document.createTextNode(t("Import the project")));
			if (project.error !== undefined) {
				preview.replaceChildren(
					el("div", { class: "k-notice warn" }, [
						icon("alert"),
						el("span", { text: t(project.error) }),
					]),
				);
				return;
			}
			const cases = project.suites.reduce((n, suite) => n + suite.cases.length, 0);
			const steps = project.suites.reduce(
				(n, suite) => n + suite.cases.reduce((m, testCase) => m + testCase.steps.length, 0),
				0,
			);
			preview.replaceChildren(
				el("div", { class: "soap-import-found" }, [
					el("span", { class: "k-badge ok", text: "SoapUI" }),
					el("span", {
						class: "k-muted k-small soap-import-counts",
						text: t("{suites} test suites, {cases} test cases, {steps} steps, {calls} requests")
							.replace("{suites}", String(project.suites.length))
							.replace("{cases}", String(cases))
							.replace("{steps}", String(steps))
							.replace("{calls}", String(project.calls.length)),
					}),
				]),
				el(
					"ul",
					{ class: "k-list soap-import-list" },
					project.suites.flatMap((suite) =>
						suite.cases.map((testCase) =>
							el("li", { class: "k-list-item", title: suite.name }, [
								el("span", { class: "soap-case-icon" }, [icon("check")]),
								el("span", { class: "k-name", text: `${suite.name} › ${testCase.name}` }),
								el("span", {
									class: "k-muted k-small soap-import-meta",
									text: `${testCase.steps.length} ${t("steps")}`,
								}),
							]),
						),
					),
				),
				...(project.skipped.length === 0
					? []
					: [
							el("div", { class: "k-notice warn soap-import-skipped" }, [
								icon("alert"),
								el("div", {}, [
									el("strong", {
										text: t("Not imported (Kalem has no such step or assertion):"),
									}),
									el(
										"ul",
										{},
										project.skipped.map((each) => el("li", { class: "k-small", text: each })),
									),
								]),
							]),
						]),
			);
			return;
		}
		if (found.format === "wsdl") {
			preview.replaceChildren(
				el("div", { class: "soap-import-found" }, [
					el("span", { class: "k-badge ok", text: "WSDL" }),
					el("span", {
						class: "k-muted k-small",
						text: t("Its services and operations open as if loaded from an address."),
					}),
				]),
			);
			return;
		}
		if (count === 0) {
			preview.replaceChildren(
				el("div", { class: "k-notice warn" }, [
					icon("alert"),
					el("span", {
						text:
							found.error === "none-soap"
								? t("No SOAP call here: the requests found carry no SOAP envelope.")
								: (found.error ?? t("This is not a SOAP call or a WSDL Kalem can read.")),
					}),
				]),
			);
			return;
		}
		preview.replaceChildren(
			el("div", { class: "soap-import-found" }, [
				el("span", { class: "k-badge ok", text: FORMATS[found.format] ?? found.format }),
				el("span", {
					class: "k-muted k-small",
					text:
						match !== null
							? t("Opens in the loaded WSDL's {name} operation.").replace(
									"{name}",
									match.operation.name,
								)
							: t("Kept under Imported requests."),
				}),
			]),
			el(
				"ul",
				{ class: "k-list soap-import-list" },
				found.calls.map((call) =>
					el("li", { class: "k-list-item", title: call.endpoint }, [
						el("span", { class: "soap-op-icon", text: "ƒ" }),
						el("span", { class: "k-name", text: call.name }),
						el("span", {
							class: "k-muted k-small soap-import-meta",
							text: [`SOAP ${call.version}`, call.endpoint || t("no endpoint")].join(" · "),
						}),
					]),
				),
			),
		);
	}
	input.addEventListener("input", update);
	openButton.addEventListener("click", async () => {
		openButton.disabled = true;
		try {
			if (found.format === "soapui") {
				const { project } = found;
				if (project.calls.length > 0) {
					const { workspace } = await kalem.call("importCalls", { calls: project.calls });
					show(workspace);
					recent = await kalem.call("recent");
				}
				dialog.close();
				tests.importSuites(project.suites);
				return;
			}
			if (found.format === "wsdl") {
				show(await kalem.call("loadText", { text: found.wsdl, name: fileName }));
				recent = await kalem.call("recent");
				draw();
			} else await useCalls(found.calls);
			dialog.close();
		} catch (error) {
			failure.replaceChildren(icon("alert"), el("span", { text: error.message }));
			failure.hidden = false;
		} finally {
			openButton.disabled = false;
		}
	});

	dialog.replaceChildren(
		el("header", { class: "soap-dialog-head" }, [
			el("strong", { text: t("Import") }),
			el("span", {
				class: "k-muted k-small",
				text: t(
					"cURL (bash or cmd), fetch, PowerShell, a raw HTTP request, HAR, a WSDL, an envelope or a SoapUI project.",
				),
			}),
		]),
		el("div", { class: "soap-import-body" }, [
			input,
			el("div", { class: "soap-import-options" }, [
				el("button", { class: "k-button small", onclick: () => fileInput.click() }, [
					icon("file"),
					document.createTextNode(t("Choose file…")),
				]),
				fileInput,
				el("label", { class: "soap-import-check" }, [
					keepBox,
					el("span", { text: t("Keep the browser's own headers (sec-*, user-agent…)") }),
				]),
			]),
			preview,
			failure,
		]),
		el("footer", { class: "soap-dialog-foot" }, [
			el("button", { class: "k-button ghost", onclick: () => dialog.close() }, [
				document.createTextNode(t("Cancel")),
			]),
			openButton,
		]),
	);
	update();
	if (!dialog.open) dialog.showModal();
	input.focus();
}

/** Credentials for the WSDL address typed in, before it loads (and for its calls after). */
function openCredentials() {
	const scope = wsdlInput.value.trim();
	if (scope === "") {
		wsdlInput.focus();
		return;
	}
	const kept = settings[scope] ?? {};
	const draft = normalizeAuth(kept.auth);
	const save = el("button", { class: "k-button primary" }, [
		document.createTextNode(t("Save and load")),
	]);
	save.addEventListener("click", async () => {
		settings[scope] = { auth: draft, headers: kept.headers ?? [] };
		await kalem.call("keepSettings", { scope, ...settings[scope] });
		if (chosen !== null && scopeOf(chosen) === scope) auth = normalizeAuth(draft);
		dialog.close();
		await load(scope, true);
	});
	dialog.replaceChildren(
		el("header", { class: "soap-dialog-head" }, [
			el("strong", { text: t("Credentials") }),
			el("span", { class: "k-muted k-small k-mono soap-dialog-url", text: scope }),
		]),
		el("div", { class: "soap-import-body" }, [authForm(draft, () => {}, t, { forWsdl: true })]),
		el("footer", { class: "soap-dialog-foot" }, [
			el("button", { class: "k-button ghost", onclick: () => dialog.close() }, [
				document.createTextNode(t("Cancel")),
			]),
			save,
		]),
	);
	if (!dialog.open) dialog.showModal();
	dialog.querySelector("input, select")?.focus();
}

const credentialsButton = el(
	"button",
	{
		class: "k-button icon",
		title: t("Credentials"),
		"aria-label": t("Credentials"),
		onclick: () => openCredentials(),
	},
	[icon("key")],
);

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
	openImport: () => openImport(),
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
					suiteName: `${wsdl.url === IMPORTED ? t("Imported") : wsdl.name} TestSuite`,
					caseName: `${chosen.operation.name} TestCase`,
				},
			);
		},
	},
	[icon("plus"), document.createTextNode(t("Add to test case"))],
);

const viewSwitch = el("div", { class: "k-segmented soap-view-switch", role: "group" });
const servicesSide = el("div", { class: "soap-side-part" });
const testsSide = el("div", { class: "soap-side-part k-scroll" }, [tests.side]);

// --- History --------------------------------------------------------------------------

/** Opens a call from the history as the request: in its WSDL's operation when it can. */
async function restore(entry) {
	const source = entry.source ?? {};
	let found = null;
	if (source.wsdl && source.wsdl !== IMPORTED) {
		try {
			if (wsdl?.url !== source.wsdl) show(await kalem.call("load", { url: source.wsdl }));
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
		const workspace = await kalem.call("load", { url: IMPORTED });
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
		void kalem.call("keepEnvelope", { key: keyOf(found), text: entry.envelope });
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
for (const button of [addToCaseButton, codeButton, loadTestButton, formatButton, resetButton])
	button.title ||= button.textContent.trim();
const workspace = el("div", { class: "soap-workspace" }, [
	el("div", { class: "k-toolbar soap-toolbar" }, [
		title,
		el("span", { class: "k-spacer" }),
		addToCaseButton,
		codeButton,
		loadTestButton,
		formatButton,
		resetButton,
	]),
	el("div", { class: "soap-line" }, [
		el("div", { class: "k-group" }, [versionSelect, endpointInput, sendButton]),
		actionLine,
	]),
	el("div", { class: "k-split soap-split" }, [
		el("section", { class: "soap-pane" }, [requestTabs, requestBody, issuesBar]),
		el("section", { class: "soap-pane soap-response-pane" }, [
			el("div", { class: "soap-response-bar" }, [responseTabs, responseHead]),
			responseBody,
		]),
	]),
]);
const nothing = el("div", { class: "k-empty" }, [
	el("span", { class: "k-empty-icon" }, [icon("list")]),
	el("strong", { text: t("Pick an operation") }),
	el("p", { text: t("Its request opens here, ready to fill in and send.") }),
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
		main.replaceChildren(nothing);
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
	versionSelect.value = chosen.port.version;
	endpointInput.value = chosen.port.endpoint;
	drawActionLine();
	editor.value = envelopes[keyOf(chosen)] ?? chosen.operation.sample;
	drawRequest();
	validate();
	drawResponse();
}

app.append(
	el("div", { class: "soap-layout" }, [
		el("aside", { class: "k-sidebar soap-side" }, [
			el("div", { class: "soap-view-bar" }, [viewSwitch]),
			envs.bar,
			servicesSide,
			testsSide,
			historySide,
		]),
		main,
	]),
	dialog,
	tests.dialog,
	...envs.dialogs,
	compare.dialog,
	codeDialog,
	loadTest.dialog,
	mockDialog,
	toaster,
	changesDialog,
);
servicesSide.append(
	el("div", { class: "soap-load" }, [
		el("div", { class: "soap-load-row" }, [wsdlInput, credentialsButton, importButton]),
		el("div", { class: "soap-load-row" }, [userInput, passwordInput, loadButton]),
	]),
	sideNotice,
	el("div", { class: "k-scroll k-grow" }, [tree]),
);

[recent, envelopes, settings] = await Promise.all([
	kalem.call("recent"),
	kalem.call("envelopes"),
	kalem.call("settings"),
	tests.load(),
	envs.load(),
]);
draw();
