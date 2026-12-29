import { isCaseFile } from "./case-file.js";
import { askFirst } from "./confirm.js";
import { el, formatSize, icon, renderBody } from "./highlight.js";
import { beautify, layoutProblem, replaceText } from "./beautify.js";
import { bodyColours, codeEditor, isTextBody } from "./code-editor.js";
import { createFind } from "./find.js";
import { translator } from "./i18n.js";
import { isBrowserHeader, parseImport } from "./import.js";
import {
	fromImported,
	AUTH_TYPES,
	BODY_MODES,
	METHODS,
	newId,
	newRequest,
	normalize,
	paramsOf,
	resolveRequest,
	statusKind,
	toCurl,
	variablesOf,
	withParams,
} from "./requests.js";
import { parsePostmanTests } from "./postman.js";
import { isSoapUiProject, parseSoapUiProject } from "./soapui.js";
import { requestFields } from "./test-edits.js";
import { defaultAssertion } from "./testing.js";
import { createTests } from "./tests-ui.js";
import { keyboardRows } from "./keys.js";
import { fillCounts } from "./plural.js";

keyboardRows("li.k-list-item:has(> .k-name), .rt-step-row");

const kalem = window.kalem;
const t = translator(kalem.language);
const app = document.getElementById("app");

let data = { collection: [], history: [], environments: [], environment: null };
let request = newRequest();
let side = "collection";
let requestTab = "params";
let responseTab = "body";
let pretty = true;
let response = null;
/** The request whose answer is waited for. */
let sending = null;
/** Changes not saved, by request: kept while another request is open. `base` is the request before them. */
const drafts = new Map();
let opened = JSON.stringify(request);
let filter = "";

// --- Small pieces ----------------------------------------------------------------------

const methodBadge = (method) =>
	el("span", { class: "k-method", "data-method": method, text: method });

function kvEditor(list, onChange, placeholderKey = t("Key")) {
	const grid = el("div", { class: "k-kv" }, [
		el("span"),
		el("span", { class: "k-kv-head", text: t("Key") }),
		el("span", { class: "k-kv-head", text: t("Value") }),
		el("span"),
	]);
	const rows = [...list, { key: "", value: "", on: true, blank: true }];
	rows.forEach((row, index) => {
		const update = () => {
			const next = rows
				.filter((each) => !each.blank || each.key !== "" || each.value !== "")
				.map(({ blank, ...rest }) => rest);
			onChange(next, row.blank && (row.key !== "" || row.value !== ""));
		};
		const check = el("input", { type: "checkbox", "aria-label": t("Value") });
		check.checked = row.on;
		check.disabled = row.blank === true;
		check.addEventListener("change", () => {
			row.on = check.checked;
			update();
		});
		const key = el("input", {
			class: "k-input",
			placeholder: placeholderKey,
			value: row.key,
			spellcheck: "false",
			"data-row": String(index),
			"data-col": "key",
		});
		const value = el("input", {
			class: "k-input",
			placeholder: t("Value"),
			value: row.value,
			spellcheck: "false",
			"data-row": String(index),
			"data-col": "value",
		});
		key.addEventListener("input", () => {
			row.key = key.value;
			update();
		});
		value.addEventListener("input", () => {
			row.value = value.value;
			update();
		});
		const remove = el(
			"button",
			{
				class: "k-button ghost icon small",
				title: t("Remove"),
				"aria-label": t("Remove"),
				onclick: () => {
					rows.splice(index, 1);
					update();
					drawRequestTab(true);
				},
			},
			[icon("close")],
		);
		remove.hidden = row.blank === true;
		grid.append(check, key, value, remove);
	});
	return grid;
}

/** Keeps the cursor where it was when a part of the page is drawn again. */
function keepFocus(draw) {
	const active = document.activeElement;
	const where =
		active?.dataset?.row !== undefined
			? { row: active.dataset.row, col: active.dataset.col, at: active.selectionStart }
			: null;
	draw();
	if (where !== null) {
		const target = app.querySelector(`[data-row="${where.row}"][data-col="${where.col}"]`);
		if (target) {
			target.focus();
			target.setSelectionRange?.(where.at, where.at);
		}
	}
}

// --- Sidebar ---------------------------------------------------------------------------

const sideList = el("ul", { class: "k-list rest-list" });
const sideSearch = el("input", {
	class: "k-input",
	placeholder: t("Filter"),
	type: "search",
	"aria-label": t("Filter"),
});
sideSearch.addEventListener("input", () => {
	filter = sideSearch.value.trim().toLocaleLowerCase(kalem.language);
	drawSide();
});
const sideTabs = el("div", { class: "k-segmented", role: "tablist" });
for (const [id, label] of [
	["collection", t("Collection")],
	["tests", t("Tests")],
	["history", t("History")],
]) {
	sideTabs.append(
		el(
			"button",
			{
				type: "button",
				"data-side": id,
				"aria-pressed": String(side === id),
				onclick: () => {
					side = id;
					drawSide();
					void kalem.call("keepSession", { side, test: testAt });
				},
			},
			[document.createTextNode(label)],
		),
	);
}
const envSelect = el("select", { class: "k-select rest-env", "aria-label": t("Environment") });
envSelect.addEventListener("change", async () => {
	data = await kalem.call("environments", {
		environments: data.environments,
		environment: envSelect.value || null,
	});
	drawSide();
});
const envButton = el(
	"button",
	{
		class: "k-button ghost icon",
		title: t("Environments"),
		"aria-label": t("Environments"),
		onclick: () => openEnvironments(),
	},
	[icon("settings")],
);

function drawSide() {
	for (const button of sideTabs.children)
		button.setAttribute("aria-pressed", String(button.dataset.side === side));
	requestsSide.hidden = side === "tests";
	tests.side.hidden = side !== "tests";
	requestMain.hidden = side === "tests";
	tests.main.hidden = side !== "tests";
	newButton.hidden = side === "tests";
	if (side === "tests") {
		tests.draw();
		drawEnvironments();
		return;
	}
	const matches = (item) =>
		filter === "" ||
		`${item.name} ${item.url} ${item.method}`.toLocaleLowerCase(kalem.language).includes(filter);
	if (side === "collection") {
		const kept = [...drafts.values()].map((each) => each.request).filter((each) => !data.collection.some((item) => item.id === each.id));
		const items = [...data.collection, ...kept].filter(matches);
		sideList.replaceChildren(
			...(items.length === 0
				? [
						el("li", { class: "rest-side-empty" }, [
							el("strong", { text: t("No saved requests yet") }),
							el("span", { text: t("Save a request to keep it here.") }),
						]),
					]
				: items.map((item) =>
						el(
							"li",
							{
								class: `k-list-item${item.id === request.id ? (isChanged() ? " changed" : "") : drafts.has(item.id) ? " changed" : ""}`,
								"aria-selected": String(item.id === request.id),
								"data-request": item.name,
								"data-id": item.id,
								onclick: () => open(item),
							},
							[
								methodBadge(item.method),
								el("span", { class: "k-name", text: item.name || item.url }),
								el("span", { class: "k-actions" }, [
									askFirst(
										el(
											"button",
											{
												class: "k-button ghost icon small",
												title: t("Delete"),
												"aria-label": t("Delete"),
											},
											[icon("trash")],
										),
										t("Delete?"),
										async () => {
											data = await kalem.call("delete", item.id);
											if (request.id === item.id) {
												opened = JSON.stringify(request);
												show(newRequest());
											}
											drafts.delete(item.id);
											drawSide();
										},
									),
								]),
							],
						),
					)),
		);
	} else {
		const items = data.history.filter((entry) => matches(entry.request));
		sideList.replaceChildren(
			...(items.length === 0
				? [el("li", { class: "rest-side-empty" }, [el("strong", { text: t("Nothing sent yet") })])]
				: items.map((entry) =>
						el(
							"li",
							{
								class: "k-list-item rest-history",
								onclick: () => {
									open({ ...entry.request, id: newId() });
									if (entry.cut) showNotice(t("This request's body was too large to be kept in the history."));
								},
							},
							[
								methodBadge(entry.request.method),
								el("span", { class: "k-name", text: entry.request.url }),
								el("span", {
									class: `rest-code ${statusKind(entry.status)}`,
									text: String(entry.status),
								}),
							],
						),
					)),
		);
	}
	drawEnvironments();
}

function drawEnvironments() {
	envSelect.replaceChildren(
		el("option", { value: "", text: t("No environment") }),
		...data.environments.map((each) => el("option", { value: each.id, text: each.name })),
	);
	envSelect.value = data.environment ?? "";
}

const isChanged = () => JSON.stringify(request) !== opened;

/** `unsaved`: it is nowhere else yet, as one pasted or imported. */
function show(next, { unsaved = false } = {}) {
	if (isChanged()) drafts.set(request.id, { request, response, base: opened });
	else drafts.delete(request.id);
	const draft = drafts.get(next.id);
	request = draft?.request ?? next;
	response = draft?.response ?? null;
	opened = draft?.base ?? (unsaved ? "" : JSON.stringify(next));
	responseTab = "body";
	draw();
}

const open = (item) => show(normalize(JSON.parse(JSON.stringify(item))));

function markChanged() {
	sideList.querySelector(`[data-id="${CSS.escape(request.id)}"]`)?.classList.toggle("changed", isChanged());
}

// --- Request ---------------------------------------------------------------------------

const nameInput = el("input", {
	class: "k-input rest-name",
	placeholder: t("Untitled request"),
	spellcheck: "false",
	"aria-label": t("Name"),
});
nameInput.addEventListener("input", () => {
	request.name = nameInput.value;
});
const methodSelect = el(
	"select",
	{ class: "k-select rest-method", "aria-label": "Method" },
	METHODS.map((method) => el("option", { value: method, text: method })),
);
methodSelect.addEventListener("change", () => {
	request.method = methodSelect.value;
	methodSelect.dataset.method = request.method;
});
const urlInput = el("input", {
	class: "k-input k-mono rest-url",
	placeholder: t("Enter a URL, e.g. {{baseUrl}}/users"),
	spellcheck: "false",
	"aria-label": "URL",
});
urlInput.addEventListener("input", () => {
	request.url = urlInput.value;
	if (requestTab === "params") drawRequestTab();
	updateCounts();
});
urlInput.addEventListener("paste", (event) => {
	const text = event.clipboardData?.getData("text") ?? "";
	if (!/^\s*(curl|fetch\s*\(|Invoke-(WebRequest|RestMethod))/i.test(text)) return;
	const found = parseImport(text);
	if (found.requests.length === 0) return;
	event.preventDefault();
	if (found.requests.length === 1) {
		show(fromImported(found.requests[0], { isBrowserHeader }), { unsaved: true });
		flash(importButton, "");
	} else openImport(text);
});
urlInput.addEventListener("keydown", (event) => {
	if (event.key === "Enter") void send();
});
const sendButton = el(
	"button",
	{ class: "k-button primary rest-send", onclick: () => void send() },
	[icon("send"), document.createTextNode(t("Send"))],
);
const saveButton = el("button", { class: "k-button small", onclick: () => void save() }, [
	icon("save"),
	document.createTextNode(t("Save")),
]);
const importButton = el(
	"button",
	{ class: "k-button ghost icon small", title: t("Import"), "aria-label": t("Import"), onclick: () => openImport() },
	[icon("download")],
);
const moreButton = el(
	"button",
	{
		class: "k-button ghost icon small",
		title: t("More"),
		"aria-label": t("More"),
		"aria-haspopup": "menu",
		onclick: () =>
			openMenu(moreButton, [
				{ label: t("Copy as cURL"), icon: "code", run: () => void copy(toCurl(resolveRequest(request, currentVars())), moreButton, "") },
				{ label: t("Add to test"), icon: "check", run: addToTest },
				{ label: `${t("Import")}…`, icon: "download", run: () => openImport() },
			]),
	},
	[icon("more")],
);

function openMenu(anchor, items) {
	const rect = anchor.getBoundingClientRect();
	const box = el(
		"div",
		{ class: "rest-menu", role: "menu", popover: "auto" },
		items.map((item) =>
			el("button", { type: "button", role: "menuitem", class: "rest-menu-item", onclick: () => (box.hidePopover(), item.run()) }, [icon(item.icon), el("span", { text: item.label })]),
		),
	);
	box.style.top = `${rect.bottom + 4}px`;
	box.style.right = `${Math.max(8, window.innerWidth - rect.right)}px`;
	box.addEventListener("toggle", (event) => event.newState === "closed" && box.remove());
	box.addEventListener("keydown", (event) => {
		const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
		if (step === undefined) return;
		event.preventDefault();
		const all = [...box.children];
		all[(all.indexOf(document.activeElement) + step + all.length) % all.length].focus();
	});
	document.body.append(box);
	box.showPopover();
	box.firstElementChild.focus();
}

function addToTest() {
		const name = request.name.trim() || `${request.method} ${request.url.split("?")[0].split("/").pop() || request.url}`.trim();
	tests.addToCase({ type: "request", name, ...structuredClone(requestFields(request)), assertions: [defaultAssertion("status")] }, { suiteName: "TestSuite", caseName: "TestCase" });
}

const currentVars = () =>
	variablesOf(data.environments.find((each) => each.id === data.environment));

const requestTabs = el("div", { class: "k-tabs", role: "tablist" });
const requestBody = el("div", { class: "rest-pane-body k-scroll" });
const requestFind = createFind({ t, code: ".rt-editor" });
requestFind.watch(requestBody);
const beautifyButton = el(
	"button",
	{
		class: "k-button ghost icon small",
		title: t("Beautify"),
		"aria-label": t("Beautify"),
		onclick: () => {
			const input = requestBody.querySelector(".rest-body");
			try {
				replaceText(input, beautify(input.value, request.body.mode));
			} catch (error) {
				showNotice(layoutProblem(error, t));
			}
		},
	},
	[icon("format")],
);
const counts = {};
for (const [id, label] of [
	["params", t("Params")],
	["headers", t("Headers")],
	["body", t("Body")],
	["auth", t("Auth")],
]) {
	counts[id] = el("span", { class: "k-tab-count", hidden: true });
	requestTabs.append(
		el(
			"button",
			{
				class: "k-tab",
				role: "tab",
				"data-tab": id,
				onclick: () => {
					requestTab = id;
					drawRequestTab();
				},
			},
			[document.createTextNode(label), counts[id]],
		),
	);
}

function updateCounts() {
	const set = (id, n) => {
		counts[id].textContent = String(n);
		counts[id].hidden = n === 0;
	};
	set("params", paramsOf(request.url).length);
	set("headers", request.headers.filter((row) => row.on && row.key !== "").length);
	counts.body.hidden = request.body.mode === "none";
	// kalem-locale-ok: HTTP methods and header names are ASCII
	counts.body.textContent = request.body.mode.toUpperCase();
	counts.auth.hidden = request.auth.type === "none";
	// kalem-locale-ok: HTTP methods and header names are ASCII
	counts.auth.textContent =
		request.auth.type === "apikey" ? "KEY" : request.auth.type.toUpperCase();
}

function choice(options, current, onPick, labels = {}) {
	return el(
		"div",
		{ class: "k-segmented" },
		options.map((option) =>
			el(
				"button",
				{
					type: "button",
					"aria-pressed": String(option === current),
					onclick: () => onPick(option),
				},
				[document.createTextNode(labels[option] ?? option)],
			),
		),
	);
}

function labelled(label, control) {
	return el("label", { class: "rest-field" }, [
		el("span", { class: "rest-field-label", text: label }),
		control,
	]);
}

function textInput(value, onInput, attrs = {}) {
	const input = el("input", { class: "k-input k-mono", value, spellcheck: "false", ...attrs });
	input.addEventListener("input", () => onInput(input.value));
	return input;
}

/** A secret's box, shown as dots until its eye is pressed; a {{variable}} is no secret and is read as it is. */
function secretInput(value, onInput, placeholder = "") {
	const input = textInput(value, (next) => (onInput(next), draw()), { placeholder, autocomplete: "off" });
	let shown = false;
	const eye = el(
		"button",
		{
			class: "k-button ghost icon small",
			type: "button",
			onclick: () => {
				shown = !shown;
				draw();
			},
		},
		[icon("eye")],
	);
	const draw = () => {
		input.type = shown || input.value === "" || /^\{\{[^}]*\}\}$/.test(input.value) ? "text" : "password";
		eye.title = t(shown ? "Hide" : "Show");
		eye.setAttribute("aria-label", eye.title);
		eye.setAttribute("aria-pressed", String(shown));
	};
	draw();
	return el("span", { class: "rest-secret" }, [input, eye]);
}

/** The auth's type and fields; `redraw` after a choice, `changed` after typing. */
function authEditor(auth, redraw, changed = () => {}) {
	const set = (key) => (value) => {
		auth[key] = value;
		changed();
	};
	const fields =
		auth.type === "bearer"
			? [
					labelled(
						t("Token"),
						secretInput(auth.token, set("token"), "{{token}}"),
					),
				]
			: auth.type === "basic"
				? [
						labelled(
							t("Username"),
							textInput(auth.username, set("username")),
						),
						labelled(
							t("Password"),
							textInput(auth.password, set("password"), {
								type: "password",
							}),
						),
					]
				: auth.type === "apikey"
					? [
							labelled(
								t("Key"),
								textInput(auth.key, set("key"), {
									placeholder: "X-Api-Key",
								}),
							),
							labelled(
								t("Value"),
								textInput(auth.value, set("value"), {
									placeholder: "{{apiKey}}",
								}),
							),
							labelled(
								t("Add to"),
								choice(
									["header", "query"],
									auth.in,
									(where) => {
										auth.in = where;
										redraw();
									},
									{ header: t("Header"), query: t("Query") },
								),
							),
						]
					: [el("p", { class: "k-muted rest-hint", text: t("No auth") })];
	return [
		el("div", { class: "rest-body-modes" }, [
			choice(
				AUTH_TYPES,
				auth.type,
				(type) => {
					auth.type = type;
					redraw();
				},
				{ none: t("none"), bearer: "Bearer", basic: "Basic", apikey: "API Key" },
			),
		]),
		el("div", { class: "rest-auth" }, fields),
	];
}

function drawRequestTab(keep = false) {
	for (const tab of requestTabs.children)
		tab.setAttribute("aria-selected", String(tab.dataset.tab === requestTab));
	requestFind.button.hidden = beautifyButton.hidden = requestTab !== "body" || !isTextBody(request.body);
	const draw = () => {
		if (requestTab === "params") {
			requestBody.replaceChildren(
				kvEditor(paramsOf(request.url), (rows, grew) => {
					request.url = withParams(request.url, rows);
					urlInput.value = request.url;
					updateCounts();
					if (grew) keepFocus(() => drawRequestTab());
				}),
			);
		} else if (requestTab === "headers") {
			requestBody.replaceChildren(
				kvEditor(
					request.headers,
					(rows, grew) => {
						request.headers = rows;
						updateCounts();
						if (grew) keepFocus(() => drawRequestTab());
					},
					"Content-Type",
				),
			);
		} else if (requestTab === "body") {
			const editor =
				request.body.mode === "none"
					? el("p", { class: "k-muted rest-hint", text: t("No body") })
					: request.body.mode === "form"
						? kvEditor(request.body.form, (rows, grew) => {
								request.body.form = rows;
								if (grew) keepFocus(() => drawRequestTab());
							})
						: (() => {
								const editor = codeEditor(
									request.body.text,
									(value) => {
										request.body.text = value;
									},
									t("Body"),
									bodyColours(request.body.mode),
								);
								const area = editor.querySelector("textarea");
								area.classList.add("rest-body");
								area.placeholder =
									request.body.mode === "json"
										? '{\n  "name": "Kalem"\n}'
										: request.body.mode === "xml"
											? "<request/>"
											: "";
								return el("div", { class: "rest-body-box" }, [editor]);
							})();
			requestBody.replaceChildren(
				el("div", { class: "rest-body-modes" }, [
					choice(
						BODY_MODES,
						request.body.mode,
						(mode) => {
							request.body.mode = mode;
							updateCounts();
							drawRequestTab();
						},
						{ none: t("none"), json: "JSON", xml: "XML", text: "Text", form: "Form" },
					),
				]),
				editor,
			);
		} else {
			requestBody.replaceChildren(
				...authEditor(request.auth, () => {
					updateCounts();
					drawRequestTab();
				}),
			);
		}
	};
	if (keep) keepFocus(draw);
	else draw();
}

// --- Response --------------------------------------------------------------------------

const responseHead = el("div", { class: "rest-response-head" });
const responseTabs = el("div", { class: "k-tabs rest-response-tabs", role: "tablist" });
const responseBody = el("div", { class: "rest-pane-body k-scroll" });
const responseFind = createFind({
	t,
	code: ".rest-response",
	reveal: {
		ready: () => !responseTabs.hidden,
		show: () => {
			responseTab = "body";
			drawResponse();
		},
	},
});
responseFind.watch(responseBody);

function drawResponse() {
	if (sending === request.id) {
		responseHead.replaceChildren(
			el("span", { class: "k-spinner" }),
			el("span", { class: "k-muted", text: t("Sending") }),
		);
		responseTabs.hidden = true;
		responseBody.replaceChildren();
		return;
	}
	if (response === null) {
		responseHead.replaceChildren(el("span", { class: "k-section-title", text: t("Response") }));
		responseTabs.hidden = true;
		responseBody.replaceChildren(
			el("div", { class: "k-empty" }, [
				el("span", { class: "k-empty-icon" }, [icon("send")]),
				el("strong", { text: t("Send a request") }),
				el("p", {
					text: t("Its response shows here: status, time, size, headers and the body, pretty."),
				}),
			]),
		);
		return;
	}
	if (response.error) {
		responseHead.replaceChildren(el("span", { class: "k-badge error", text: t("Request failed") }));
		responseTabs.hidden = true;
		responseBody.replaceChildren(
			el("div", { class: "rest-error" }, [
				el("div", { class: "k-notice error" }, [
					icon("alert"),
					el("span", { text: response.error }),
				]),
			]),
		);
		return;
	}
	// kalem-locale-ok: HTTP methods and header names are ASCII
	const contentType =
		Object.entries(response.headers).find(([name]) => name.toLowerCase() === "content-type")?.[1] ??
		"";
	const copyButton = el(
		"button",
		{ class: "k-button ghost small", onclick: () => void copy(response.body, copyButton) },
		[icon("copy"), document.createTextNode(t("Copy"))],
	);
	responseHead.replaceChildren(
		el("span", {
			class: `k-badge ${statusKind(response.status)} rest-status`,
			text: `${response.status} ${response.statusText}`.trim(),
		}),
		el("span", { class: "rest-metric" }, [
			el("span", { class: "k-muted", text: "Time " }),
			el("strong", { text: `${response.time} ms` }),
		]),
		el("span", { class: "rest-metric" }, [
			el("span", { class: "k-muted", text: "Size " }),
			el("strong", { text: formatSize(response.size) }),
		]),
		el("span", { class: "k-spacer" }),
		...(responseTab === "body"
			? [
					choice(
						["pretty", "raw"],
						pretty ? "pretty" : "raw",
						(mode) => {
							pretty = mode === "pretty";
							drawResponse();
						},
						{ pretty: t("Pretty"), raw: t("Raw") },
					),
				]
			: []),
		responseFind.button,
		copyButton,
	);
	responseTabs.hidden = false;
	responseTabs.replaceChildren(
		...[
			["body", t("Body")],
			["headers", t("Headers"), Object.keys(response.headers).length],
		].map(([id, label, count]) =>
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
				[
					document.createTextNode(label),
					...(count ? [el("span", { class: "k-tab-count", text: String(count) })] : []),
				],
			),
		),
	);
	if (responseTab === "headers") {
		responseBody.replaceChildren(
			el("table", { class: "k-table rest-headers" }, [
				el("thead", {}, [
					el("tr", {}, [el("th", { text: t("Key") }), el("th", { text: t("Value") })]),
				]),
				el(
					"tbody",
					{},
					Object.entries(response.headers).map(([name, value]) =>
						el("tr", {}, [
							el("td", { class: "k-mono rest-header-name", text: name }),
							el("td", { class: "k-mono", text: value }),
						]),
					),
				),
			]),
		);
		return;
	}
	const pre = el("pre", { class: "k-code wrap rest-response" });
	if (pretty) renderBody(pre, response.body, contentType);
	else pre.textContent = response.body;
	responseBody.replaceChildren(pre);
}

// --- Actions ---------------------------------------------------------------------------

async function send() {
	if (sending !== null) return;
	const { id } = request;
	sending = id;
	sendButton.disabled = true;
	drawResponse();
	let answer;
	try {
		answer = await kalem.call("send", { request, environment: data.environment });
		data = await kalem.call("state");
		drawSide();
	} catch (error) {
		answer = { error: error.message };
	}
	sending = null;
	sendButton.disabled = false;
	// Another request may be open by now: the answer is not shown under it.
	if (request.id === id) response = answer;
	else if (drafts.has(id)) drafts.get(id).response = answer;
	drawResponse();
}

async function save() {
	if (request.name.trim() === "") {
		request.name = request.url.replace(/^https?:\/\//, "").slice(0, 60) || t("Untitled request");
		nameInput.value = request.name;
	}
	data = await kalem.call("save", request);
	drafts.delete(request.id);
	opened = JSON.stringify(request);
	side = "collection";
	drawSide();
	flash(saveButton, t("Saved"));
}

async function copy(text, button, done = t("Copied")) {
	try {
		await navigator.clipboard.writeText(text);
	} catch {
		const area = el("textarea", { class: "rest-clip" });
		area.value = text;
		document.body.append(area);
		area.select();
		document.execCommand("copy");
		area.remove();
	}
	flash(button, done);
}

function flash(button, text) {
	const before = [...button.childNodes];
	button.replaceChildren(icon("check"), document.createTextNode(text));
	setTimeout(() => button.replaceChildren(...before), 1200);
}

// --- Environments ----------------------------------------------------------------------

const dialog = el("dialog", { class: "rest-dialog" });
function openEnvironments() {
	dialog.className = "rest-dialog";
	let environments = JSON.parse(JSON.stringify(data.environments));
	let chosen =
		environments.find((each) => each.id === data.environment)?.id ?? environments[0]?.id ?? null;
	const draw = () => {
		const current = environments.find((each) => each.id === chosen);
		const list = el(
			"ul",
			{ class: "k-list" },
			environments.map((each) =>
				el(
					"li",
					{
						class: "k-list-item",
						"aria-selected": String(each.id === chosen),
						onclick: () => {
							chosen = each.id;
							draw();
						},
					},
					[
						el("span", { class: "k-dot ok", hidden: each.id !== data.environment }),
						el("span", { class: "k-name", text: each.name }),
					],
				),
			),
		);
		const add = el(
			"button",
			{
				class: "k-button small",
				onclick: () => {
					const environment = { id: newId(), name: t("New environment"), vars: [] };
					environments.push(environment);
					chosen = environment.id;
					draw();
				},
			},
			[icon("plus"), document.createTextNode(t("Add environment"))],
		);
		const editor =
			current === undefined
				? el("div", { class: "k-empty" }, [
						el("strong", { text: t("Environments") }),
						el("p", { text: t("Use {{name}} in addresses, headers and bodies.") }),
					])
				: el("div", { class: "k-stack" }, [
						el("div", { class: "k-row" }, [
							labelled(
								t("Name"),
								textInput(
									current.name,
									(value) => {
										current.name = value;
									},
									{ "data-row": "env", "data-col": "name" },
								),
							),
							askFirst(
								el("button", { class: "k-button ghost small rest-env-delete" }, [
									icon("trash"),
									document.createTextNode(t("Delete")),
								]),
								t("Delete?"),
								() => {
									environments = environments.filter((each) => each !== current);
									chosen = environments[0]?.id ?? null;
									draw();
								},
							),
						]),
						el("p", { class: "k-section-title", text: t("Variables") }),
						kvEditor(current.vars, (rows, grew) => {
							current.vars = rows;
							if (grew) keepFocus(draw);
						}),
					]);
		dialog.replaceChildren(
			el("header", { class: "rest-dialog-head" }, [
				el("strong", { text: t("Environments") }),
				el("span", {
					class: "k-muted k-small",
					text: t("Use {{name}} in addresses, headers and bodies."),
				}),
			]),
			el("div", { class: "rest-dialog-body" }, [
				el("aside", { class: "rest-dialog-side" }, [list, add]),
				el("section", { class: "rest-dialog-main" }, [editor]),
			]),
			el("footer", { class: "rest-dialog-foot" }, [
				el(
					"button",
					{
						class: "k-button primary",
						onclick: async () => {
							const active = environments.some((each) => each.id === data.environment)
								? data.environment
								: (chosen ?? null);
							data = await kalem.call("environments", { environments, environment: active });
							dialog.close();
							drawSide();
						},
					},
					[document.createTextNode(t("Done"))],
				),
			]),
		);
	};
	draw();
	if (!dialog.open) dialog.showModal();
}

// --- Import ---------------------------------------------------------------------------

const FORMATS = {
	curl: "cURL",
	fetch: "fetch",
	powershell: "PowerShell",
	http: "HTTP",
	har: "HAR",
	postman: "Postman",
	soapui: "SoapUI",
	url: "URL",
};

const BODY_LABELS = { json: "JSON", xml: "XML", text: "Text", form: "Form" };

const LONG_TEXT = 100_000;

/** What of a project's tests is left out or cannot run as it is, folded. */
const foldedList = (heading, hint, lines) =>
	lines.length === 0
		? null
		: el("details", { class: "rest-import-skipped" }, [
				el("summary", {}, [
					icon("chevron"),
					el("strong", { text: heading }),
					el("span", { class: "k-badge warn", text: String(lines.length) }),
					el("span", { class: "k-muted k-small", text: hint }),
				]),
				el("ul", {}, lines.map((each) => el("li", { class: "k-small", text: each }))),
			]);

function openImport(initial = "") {
	dialog.className = "rest-dialog rest-import";
	let browserHeaders = false;
	const input = el("textarea", {
		class: "k-textarea k-mono rest-import-input",
		spellcheck: "false",
		"aria-label": t("Text to import"),
		placeholder: "curl 'https://api.example.com/users' -H 'accept: application/json'",
	});
	let source = "";
	const take = (text) => {
		source = text;
		input.value = text.length > LONG_TEXT ? "" : text;
		update();
	};
	const preview = el("div", { class: "rest-import-preview" });
	const openButton = el("button", { class: "k-button primary" });
	const addButton = el("button", { class: "k-button" });
	const fileInput = el("input", {
		type: "file",
		hidden: true,
		accept: ".har,.json,.xml,.txt,.sh,.http,.curl",
		"aria-label": t("Choose a file"),
	});
	const readFile = async (file) => {
		take(await file.text());
	};
	fileInput.addEventListener("change", () => {
		if (fileInput.files?.[0]) void readFile(fileInput.files[0]).finally(() => (fileInput.value = ""));
	});
	input.addEventListener("dragover", (event) => event.preventDefault());
	input.addEventListener("drop", (event) => {
		const file = event.dataTransfer?.files?.[0];
		if (!file) return;
		event.preventDefault();
		void readFile(file);
	});
	const keep = el("input", { type: "checkbox" });
	keep.addEventListener("change", () => {
		browserHeaders = keep.checked;
		update();
	});

	let found = { format: null, requests: [] };
	let requests = [];
	/** The suites in it, with what is left out of them; null when it has none. */
	let project = null;
	let withTests = true;
	function read() {
		project = null;
		if (isSoapUiProject(source)) {
			const read_ = parseSoapUiProject(source, t);
			found = { format: "soapui", name: read_.name, requests: read_.requests ?? [], error: read_.error && t(read_.error) };
			requests = found.requests;
			if (read_.suites?.length > 0) project = read_;
			return;
		}
		found = parseImport(source);
		requests = found.requests.map((each) => fromImported(each, { browserHeaders, isBrowserHeader }));
		if (found.format !== "postman") return;
		const tests_ = parsePostmanTests(found.collection, t);
		if (tests_.suites.length > 0) project = { ...tests_, name: tests_.suites[0].name, groovy: [] };
	}
	function projectPreview() {
		if (project === null) return [];
		const cases = project.suites.flatMap((each) => each.cases);
		const steps = cases.flatMap((each) => each.steps);
		const box = el("input", { type: "checkbox" });
		box.checked = withTests;
		box.addEventListener("change", () => {
			withTests = box.checked;
			update();
		});
		const values = { suites: project.suites.length, cases: cases.length, steps: steps.length, checks: steps.reduce((n, each) => n + (each.assertions?.length ?? 0), 0) };
		return [
			el("label", { class: "rest-import-check rest-import-tests" }, [
				box,
				el("strong", { text: t("Its tests too") }),
				el("span", {
					class: "k-muted k-small",
					text: fillCounts(t("{suites} test suites, {cases} test cases, {steps} steps, {checks} assertions"), values),
				}),
			]),
			...(withTests
				? [
						tests.projects().has(project.name)
							? el("div", { class: "k-notice warn" }, [
									icon("alert"),
									el("span", { text: t("Its tests were imported before: importing them again replaces its suites, with the changes made to them here.") }),
								])
							: null,
						foldedList(t("Groovy scripts"), t("imported, but Kalem cannot run these as they are"), project.groovy),
						foldedList(t("Other parts"), t(found.format === "postman" ? "of its scripts, not understood: they are not checked" : "left out, each with its reason"), project.skipped),
					]
				: []),
		].filter(Boolean);
	}
	function update() {
		if (isCaseFile(source)) {
			dialog.close();
			tests.takeFile(source);
			return;
		}
		read();
		const taking = project !== null && withTests;
		const count = requests.length;
		openButton.hidden = count !== 1 || taking;
		addButton.hidden = count === 0 && !taking;
		addButton.className = `k-button${count > 1 || taking ? " primary" : ""}`;
		addButton.replaceChildren(
			icon("plus"),
			document.createTextNode(
				taking
					? count === 0
						? t("Add the tests")
						: fillCounts(t("Add {n} requests and the tests"), { n: String(count) })
					: count > 1
					? fillCounts(t("Add {n} to the collection"), { n: String(count) })
					: t("Add to collection"),
			),
		);
		openButton.replaceChildren(document.createTextNode(t("Open")));
		if (source.trim() === "") {
			preview.replaceChildren(
				el("p", {
					class: "k-muted k-small",
					text: t(
						"In the browser's DevTools, Network tab: right-click a request › Copy › Copy as cURL (or fetch, or all as HAR), then paste it here.",
					),
				}),
			);
			return;
		}
		if (count === 0 && project === null) {
			preview.replaceChildren(
				el("div", { class: "k-notice warn" }, [
					icon("alert"),
					el("span", {
						text: found.error ?? t("This is not a request Kalem can read."),
					}),
				]),
			);
			return;
		}
		preview.replaceChildren(
			el("div", { class: "rest-import-found" }, [
				el("span", { class: "k-badge ok", text: FORMATS[found.format] ?? found.format }),
				el("span", {
					class: "k-muted k-small",
					text: count === 1 ? t("1 request") : fillCounts(t("{n} requests"), { n: String(count) }),
				}),
				...(found.variables?.length
					? [
							el("span", {
								class: "k-muted k-small",
								text: fillCounts(t("{n} variables, as an environment"), { n: String(found.variables.length) }),
							}),
						]
					: []),
			]),
			...projectPreview(),
			el(
				"ul",
				{ class: "k-list rest-import-list" },
				requests.map((each) =>
					el("li", { class: "k-list-item", title: each.url }, [
						methodBadge(each.method),
						el("span", { class: "k-name", text: each.name }),
						el("span", {
							class: "k-muted k-small rest-import-meta",
							text: [
								each.headers.length === 1
									? t("1 header")
									: each.headers.length > 1
										? fillCounts(t("{n} headers"), { n: String(each.headers.length) })
										: "",
								each.body.mode !== "none" ? (BODY_LABELS[each.body.mode] ?? "") : "",
								each.auth.type !== "none" ? each.auth.type : "",
							]
								.filter(Boolean)
								.join(" · "),
						}),
					]),
				),
			),
		);
	}
	input.addEventListener("input", () => {
		source = input.value;
		update();
	});
	input.addEventListener("paste", (event) => {
		const text = event.clipboardData?.getData("text/plain") ?? "";
		if (text.length <= LONG_TEXT) return;
		event.preventDefault();
		take(text);
	});

	openButton.addEventListener("click", () => {
		dialog.close();
		show(requests[0], { unsaved: true });
	});
	addButton.addEventListener("click", async () => {
		if (project !== null && withTests) {
			await tests.flush();
			try {
				const { suites, first } = await kalem.call("importTests", { name: project.name, suites: project.suites });
				tests.show(suites, first);
			} catch (error) {
				preview.prepend(el("div", { class: "k-notice error", role: "alert" }, [icon("alert"), el("span", { text: t(error.message) })]));
				return;
			}
		}
		data = await kalem.call("import", {
			requests,
			environment: found.variables?.length
				? {
						name: found.name || "Postman",
						vars: found.variables.map((row) => ({ ...row, on: true })),
					}
				: null,
		});
		if (project === null || !withTests) side = "collection";
		dialog.close();
		if (requests.length === 1) show(requests[0]);
		else draw();
	});

	dialog.replaceChildren(
		el("header", { class: "rest-dialog-head" }, [
			el("strong", { text: t("Import") }),
			el("span", {
				class: "k-muted k-small",
				text: t(
					"cURL (bash or cmd), fetch, PowerShell, a raw HTTP request, HAR, a Postman collection, a SoapUI project or a test case shared from Kalem.",
				),
			}),
		]),
		el("div", { class: "rest-import-body" }, [
			input,
			el("div", { class: "rest-import-options" }, [
				el("button", { class: "k-button small", onclick: () => fileInput.click() }, [
					icon("file"),
					document.createTextNode(t("Choose file…")),
				]),
				fileInput,
				el("label", { class: "rest-import-check" }, [
					keep,
					el("span", { text: t("Keep the browser's own headers (sec-*, user-agent…)") }),
				]),
			]),
			preview,
		]),
		el("footer", { class: "rest-dialog-foot" }, [
			el("button", { class: "k-button ghost", onclick: () => dialog.close() }, [
				document.createTextNode(t("Cancel")),
			]),
			addButton,
			openButton,
		]),
	);
	if (!dialog.open) dialog.showModal();
	take(initial);
	input.focus();
}

// --- The page --------------------------------------------------------------------------

function draw() {
	nameInput.value = request.name;
	methodSelect.value = request.method;
	methodSelect.dataset.method = request.method;
	urlInput.value = request.url;
	updateCounts();
	drawSide();
	drawRequestTab();
	drawResponse();
}

let testAt = null;
const tests = createTests({
	kalem,
	t,
	saved: () => data.collection,
	authEditor,
	openImport: () => openImport(),
	onSelect: (at) => {
		testAt = at;
		void kalem.call("keepSession", { side, test: at });
	},
	onError: (error) => showNotice(t(error.message)),
	reveal: () => {
		side = "tests";
		drawSide();
	},
});
window.addEventListener("pagehide", () => void tests.flush());

const notice = el("div", { class: "k-notice error rest-notice", role: "alert", hidden: true });
let noticeTimer;
function showNotice(text) {
	notice.replaceChildren(icon("alert"), el("span", { text }));
	notice.hidden = false;
	clearTimeout(noticeTimer);
	noticeTimer = setTimeout(() => (notice.hidden = true), 8000);
}

const newButton = el(
	"button",
	{
		class: "k-button ghost icon small",
		title: t("New request"),
		"aria-label": t("New request"),
		onclick: () => {
			show(newRequest());
			urlInput.focus();
		},
	},
	[icon("plus")],
);
const requestsSide = el("div", { class: "rest-side-part" }, [
	el("div", { class: "rest-side-tools" }, [
		el("div", { class: "rest-side-search k-search" }, [icon("search"), sideSearch]),
		newButton,
		importButton,
	]),
	el("div", { class: "k-scroll k-grow" }, [sideList]),
]);
const requestMain = el("main", { class: "rest-main" }, [
	el("div", { class: "k-toolbar rest-toolbar" }, [
		nameInput,
		el("span", { class: "k-spacer" }),
		saveButton,
		moreButton,
	]),
	el("div", { class: "rest-line" }, [
		el("div", { class: "k-group" }, [methodSelect, urlInput, sendButton]),
	]),
	el("div", { class: "k-split rest-split" }, [
		el("section", { class: "rest-pane" }, [
			el("div", { class: "find-tabs" }, [requestTabs, requestFind.button, beautifyButton]),
			requestFind.bar,
			requestBody,
		]),
		el("section", { class: "rest-pane rest-response-pane" }, [
			responseHead,
			responseTabs,
			responseFind.bar,
			responseBody,
		]),
	]),
]);

for (const type of ["input", "change", "click"]) requestMain.addEventListener(type, () => markChanged());

app.append(
	el("div", { class: "rest-layout" }, [
		el("aside", { class: "k-sidebar rest-side" }, [
			el("div", { class: "rest-side-head" }, [sideTabs]),
			el("div", { class: "rest-side-env" }, [icon("globe"), envSelect, envButton]),
			requestsSide,
			tests.side,
		]),
		requestMain,
		tests.main,
	]),
	dialog,
	...tests.dialogs,
	notice,
);

data = await kalem.call("state");
const session = await kalem.call("session");
testAt = session.test ?? null;
await tests.load(testAt);
if (["collection", "tests", "history"].includes(session.side)) side = session.side;
draw();
