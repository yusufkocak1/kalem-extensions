import { askFirst } from "./confirm.js";
import { copyText, el, icon } from "./dom.js";
import { prettyJson, renderBody } from "./highlight.js";
import { translator } from "./i18n.js";

const kalem = window.kalem;
const t = translator(kalem.language);
const app = document.getElementById("app");
document.documentElement.lang = kalem.language;

let state = { broken: null, servers: [], running: {}, methods: [], folder: null };
let log = [];
let serverId = null;
let routeId = null;
let entryId = null;
let view = "routes";
let notice = "";
let filter = "";

const button = (text, onclick, kind = "", iconName = null, extra = {}) =>
	el("button", { class: `k-button ${kind}`.trim(), type: "button", onclick, ...extra }, [
		iconName ? icon(iconName) : null,
		text ? el("span", { text }) : null,
	]);

const iconButton = (iconName, title, onclick, extra = {}) =>
	el(
		"button",
		{ class: "k-button small ghost icon", type: "button", title, "aria-label": title, onclick, ...extra },
		[icon(iconName)],
	);

const server = () => state.servers.find((each) => each.id === serverId) ?? null;
const route = () => server()?.routes.find((each) => each.id === routeId) ?? null;
const statusOf = (id) => state.running[id] ?? { status: "stopped" };
const urlOf = (each) => {
	const running = statusOf(each.id);
	const port = running.status === "running" ? running.port : each.port;
	return `http://${each.host === "0.0.0.0" ? "localhost" : "127.0.0.1"}:${port}`;
};
const statusClass = (status) => (status >= 500 ? "error" : status >= 400 ? "warn" : status >= 300 ? "info" : "ok");

async function call(name, input) {
	try {
		notice = "";
		return await kalem.call(name, input);
	} catch (error) {
		notice = error.message;
		render();
		throw error;
	}
}

const quiet = (promise) => promise.catch(() => null);

function adopt(next) {
	state = { ...state, ...next };
	if (!state.servers.some((each) => each.id === serverId)) serverId = state.servers[0]?.id ?? null;
	const current = server();
	if (current && !current.routes.some((each) => each.id === routeId)) routeId = current.routes[0]?.id ?? null;
}

async function refresh() {
	const next = await kalem.call("state");
	log = next.log ?? [];
	adopt(next);
	render();
}

kalem.onMessage((message) => {
	if (message.type === "state") {
		adopt(message);
		renderAround();
	} else if (message.type === "entry") {
		const index = log.findIndex((each) => each.id === message.entry.id);
		if (index === -1) log.push(message.entry);
		else log[index] = message.entry;
		if (log.length > 500) log.splice(0, log.length - 500);
		if (view === "requests") renderRequests(true);
		else updateCount();
	}
});

// --- The toolbar ------------------------------------------------------------------------

function toolbar() {
	const current = server();
	const running = current ? statusOf(current.id) : null;
	const select = el(
		"select",
		{
			class: "k-select mk-server-select",
			"aria-label": t("Mock server"),
			onchange: (event) => {
				serverId = event.target.value;
				routeId = server()?.routes[0]?.id ?? null;
				if (view === "server") view = "routes";
				render();
			},
		},
		state.servers.map((each) =>
			el("option", { value: each.id, selected: each.id === serverId, text: `${each.name} · :${each.port}` }),
		),
	);
	const live = running?.status === "running";
	const busy = running?.status === "starting";
	return el("div", { class: "k-toolbar mk-toolbar" }, [
		select,
		current
			? el("span", { class: "mk-state", "data-status": running.status }, [
					el("span", { class: `k-dot ${live ? "ok" : running.status === "failed" ? "error" : ""}` }),
					live
						? el("a", {
								class: "mk-url",
								href: "#",
								text: urlOf(current),
								title: t("Open in the browser"),
								onclick: (event) => {
									event.preventDefault();
									void kalem.call("openUrl", urlOf(current));
								},
							})
						: el("span", { class: "k-muted", text: busy ? t("Starting…") : running.status === "failed" ? t("Failed") : t("Stopped") }),
				])
			: null,
		current
			? live
				? button(t("Stop"), () => quiet(call("stop", current.id)), "stop small", "stop")
				: button(t("Start"), () => quiet(call("start", current.id)), "go small", "play", { disabled: busy })
			: null,
		current
			? iconButton("settings", t("Server settings"), () => {
					view = view === "server" ? "routes" : "server";
					render();
				}, { "aria-pressed": String(view === "server") })
			: null,
		iconButton("plus", t("New mock server"), async () => {
			const made = await quiet(call("newServer"));
			if (made) {
				serverId = made.id;
				view = "server";
				render();
			}
		}),
		el("span", { class: "k-spacer" }),
		current
			? el("div", { class: "k-segmented" }, [
					segment("routes", t("Routes"), current.routes.length),
					segment("requests", t("Requests"), log.filter((each) => each.server === current.id).length),
				])
			: null,
	]);
}

function segment(id, text, count) {
	return el(
		"button",
		{
			type: "button",
			"aria-pressed": String(view === id),
			"data-view": id,
			onclick: () => {
				view = id;
				render();
			},
		},
		[el("span", { text }), el("span", { class: "k-tab-count mk-count", text: String(count) })],
	);
}

function updateCount() {
	const current = server();
	const count = app.querySelector('[data-view="requests"] .mk-count');
	if (current && count) count.textContent = String(log.filter((each) => each.server === current.id).length);
}

// --- Routes -----------------------------------------------------------------------------

function routeList(current) {
	const items = current.routes.map((each) =>
		el(
			"button",
			{
				type: "button",
				class: "k-list-item mk-route-item",
				"aria-selected": String(each.id === routeId),
				"data-enabled": String(each.enabled),
				onclick: () => {
					routeId = each.id;
					render();
				},
			},
			[
				el("span", { class: "k-method", "data-method": each.method, text: each.method }),
				el("span", { class: "k-grow mk-route-text" }, [
					el("span", { class: "mk-route-path", text: each.path }),
					each.name ? el("span", { class: "k-muted k-small mk-route-name", text: each.name }) : null,
				]),
				el("span", { class: `k-badge ${statusClass(each.response.status)}`, text: String(each.response.status) }),
			],
		),
	);
	return el("aside", { class: "k-sidebar mk-routes" }, [
		el("div", { class: "mk-side-head" }, [
			el("h3", { class: "k-section-title k-grow", text: t("Routes") }),
			iconButton("import", t("Import OpenAPI…"), async () => {
				const count = await quiet(call("importOpenApi", { server: current.id }));
				if (typeof count === "number") {
					notice = "";
					flash(t("{0} routes imported.", count));
				}
			}),
			iconButton("plus", t("New route"), () => addRoute(current)),
		]),
		el("div", { class: "k-list k-scroll mk-route-list" }, items),
		items.length > 1 ? el("p", { class: "k-muted k-small mk-hint", text: t("The first route that matches answers.") }) : null,
	]);
}

async function addRoute(current, template = {}) {
	const made = await quiet(
		call("saveRoute", {
			server: current.id,
			route: {
				method: "GET",
				path: "/api/hello",
				response: { status: 200, body: '{\n  "message": "Hello from {{path}}"\n}', headers: [] },
				...template,
				id: undefined,
			},
		}),
	);
	if (made) {
		routeId = made.id;
		render();
		app.querySelector(".mk-path")?.focus();
	}
}

let savedTimer = null;
function flash(text) {
	const target = app.querySelector(".mk-saved");
	if (!target) return;
	target.textContent = text;
	target.hidden = false;
	clearTimeout(savedTimer);
	savedTimer = setTimeout(() => {
		target.hidden = true;
	}, 1600);
}

function kvEditor(rows, onChange, labels) {
	const list = rows.map((each) => ({ ...each }));
	const grid = el("div", { class: "k-kv mk-kv" });
	const draw = () => {
		grid.replaceChildren(
			el("span"),
			el("span", { class: "k-kv-head", text: labels[0] }),
			el("span", { class: "k-kv-head", text: labels[1] }),
			el("span"),
		);
		[...list, { name: "", value: "", enabled: true, blank: true }].forEach((row, index) => {
			const commit = () => {
				if (row.blank && (row.name !== "" || row.value !== "")) {
					delete row.blank;
					list.push(row);
					draw();
				}
				onChange(list.filter((each) => each.name !== "" || each.value !== ""));
			};
			grid.append(
				el("span", { class: "k-kv-row" }, [
					el("input", {
						type: "checkbox",
						class: "k-check",
						checked: row.enabled,
						disabled: row.blank,
						"aria-label": t("Use"),
						onchange: (event) => {
							row.enabled = event.target.checked;
							commit();
						},
					}),
					el("input", {
						class: "k-input",
						value: row.name,
						placeholder: labels[0],
						"aria-label": `${labels[0]} ${index + 1}`,
						oninput: (event) => {
							row.name = event.target.value;
						},
						onchange: commit,
					}),
					el("input", {
						class: "k-input",
						value: row.value,
						placeholder: labels[2] ?? labels[1],
						"aria-label": `${labels[1]} ${index + 1}`,
						oninput: (event) => {
							row.value = event.target.value;
						},
						onchange: commit,
					}),
					row.blank
						? el("span")
						: iconButton("close", t("Remove"), () => {
								list.splice(list.indexOf(row), 1);
								draw();
								onChange(list);
							}),
				]),
			);
		});
	};
	draw();
	return grid;
}

function routeEditor(current, chosen) {
	let draft = structuredClone(chosen);
	const save = async () => {
		const saved = await quiet(call("saveRoute", { server: current.id, route: draft }));
		if (saved) {
			draft = structuredClone(saved);
			flash(t("Saved"));
		}
	};
	const field = (label, control, extra = "") => el("label", { class: `mk-field ${extra}`.trim() }, [el("span", { class: "mk-label", text: label }), control]);
	const bodyArea = el("textarea", {
		class: "k-textarea k-mono mk-response-body",
		spellcheck: "false",
		"aria-label": t("Response body"),
		value: draft.response.body,
		oninput: (event) => {
			draft.response.body = event.target.value;
		},
		onchange: save,
	});
	const index = current.routes.findIndex((each) => each.id === chosen.id);
	const matchCount = draft.query.length + draft.headers.length + (draft.bodyContains ? 1 : 0);
	const url = `${urlOf(current)}${draft.path.replace(/\{([^}]+)\}|:([A-Za-z_]\w*)/g, (whole, a, b) => a ?? b).replace(/\*\*?/g, "x")}`;
	return el("section", { class: "mk-editor k-scroll" }, [
		el("div", { class: "mk-editor-head" }, [
			el("label", { class: "mk-enabled" }, [
				el("input", {
					type: "checkbox",
					class: "k-check",
					checked: draft.enabled,
					onchange: (event) => {
						draft.enabled = event.target.checked;
						void save();
					},
				}),
				el("span", { text: t("On") }),
			]),
			el("input", {
				class: "k-input mk-name",
				placeholder: t("Name (optional)"),
				"aria-label": t("Route name"),
				value: draft.name,
				oninput: (event) => {
					draft.name = event.target.value;
				},
				onchange: () => void save(),
			}),
			el("span", { class: "mk-saved k-badge ok", hidden: true }),
			el("span", { class: "k-spacer" }),
			iconButton("up", t("Move up"), () => void call("moveRoute", { server: current.id, route: chosen.id, by: -1 }), { disabled: index <= 0 }),
			iconButton("downArrow", t("Move down"), () => void call("moveRoute", { server: current.id, route: chosen.id, by: 1 }), { disabled: index >= current.routes.length - 1 }),
			iconButton("duplicate", t("Duplicate"), () => addRoute(current, { ...structuredClone(draft), name: draft.name ? `${draft.name} (2)` : "" })),
			iconButton("copy", t("Copy the URL"), () => copyText(url) && flash(t("Copied"))),
			askFirst(iconButton("trash", t("Delete the route")), t("Delete the route?"), async () => {
				await quiet(call("deleteRoute", { server: current.id, route: chosen.id }));
			}),
		]),
		el("div", { class: "k-group mk-request-line" }, [
			el(
				"select",
				{
					class: "k-select mk-method",
					"aria-label": t("Method"),
					onchange: (event) => {
						draft.method = event.target.value;
						void save();
					},
				},
				state.methods.map((method) => el("option", { value: method, selected: method === draft.method, text: method })),
			),
			el("input", {
				class: "k-input k-mono mk-path",
				"aria-label": t("Path"),
				placeholder: "/api/users/{id}",
				value: draft.path,
				oninput: (event) => {
					draft.path = event.target.value;
				},
				onchange: () => void save(),
			}),
		]),
		el("details", { class: "mk-section", open: matchCount > 0 ? true : null }, [
			el("summary", { text: matchCount > 0 ? t("Match only when ({0})", matchCount) : t("Match only when…") }),
			el("p", { class: "k-muted k-small", text: t("A value of * only asks that it is there; /…/ is a regular expression.") }),
			el("h4", { class: "k-section-title", text: t("Query parameters") }),
			kvEditor(draft.query, (rows) => {
				draft.query = rows;
				void save();
			}, [t("Name"), t("Value"), "*"]),
			el("h4", { class: "k-section-title", text: t("Request headers") }),
			kvEditor(draft.headers, (rows) => {
				draft.headers = rows;
				void save();
			}, [t("Name"), t("Value"), "*"]),
			field(
				t("The body contains"),
				el("input", {
					class: "k-input k-mono",
					placeholder: '"type":"vip"  /…/',
					value: draft.bodyContains,
					oninput: (event) => {
						draft.bodyContains = event.target.value;
					},
					onchange: save,
				}),
			),
		]),
		el("h3", { class: "k-section-title mk-response-title", text: t("Response") }),
		el("div", { class: "mk-response-line" }, [
			field(
				t("Status"),
				el("input", {
					class: "k-input mk-status",
					type: "number",
					min: "100",
					max: "599",
					value: String(draft.response.status),
					onchange: (event) => {
						draft.response.status = Number(event.target.value);
						void save();
					},
				}),
			),
			field(
				t("Delay (ms)"),
				el("input", {
					class: "k-input mk-delay",
					type: "number",
					min: "0",
					step: "100",
					value: String(draft.response.delayMs),
					onchange: (event) => {
						draft.response.delayMs = Number(event.target.value);
						void save();
					},
				}),
			),
			el("label", { class: "mk-template", title: t("{{path.id}}, {{query.page}}, {{header.Authorization}}, {{body.user.name}}, {{uuid}}, {{now}}, {{randomInt 1 100}}") }, [
				el("input", {
					type: "checkbox",
					class: "k-check",
					checked: draft.response.template,
					onchange: (event) => {
						draft.response.template = event.target.checked;
						void save();
					},
				}),
				el("span", { text: t("Fill in {{templates}}") }),
			]),
		]),
		el("h4", { class: "k-section-title", text: t("Response headers") }),
		kvEditor(draft.response.headers, (rows) => {
			draft.response.headers = rows;
			void save();
		}, [t("Name"), t("Value")]),
		el("div", { class: "mk-body-head" }, [
			el("h4", { class: "k-section-title k-grow", text: t("Body") }),
			button(t("Format JSON"), () => {
				const pretty = prettyJson(bodyArea.value);
				if (pretty === null) {
					flash(t("Not valid JSON"));
					return;
				}
				bodyArea.value = pretty;
				draft.response.body = pretty;
				void save();
			}, "small ghost", "code"),
		]),
		bodyArea,
		el("p", { class: "k-muted k-small mk-hint", text: t("Templates: {{path.id}}, {{query.page}}, {{header.Authorization}}, {{body.user.name}}, {{uuid}}, {{now}}, {{randomInt 1 100}}.") }),
	]);
}

// --- Requests ---------------------------------------------------------------------------

const KIND_TEXT = () => ({
	mock: t("Mock"),
	proxy: t("Proxied"),
	unmatched: t("No match"),
	cors: "CORS",
});

function requestRow(entry) {
	const kind = KIND_TEXT()[entry.kind] ?? entry.kind;
	return el(
		"tr",
		{
			class: "mk-entry",
			"data-kind": entry.kind,
			"aria-selected": String(entry.id === entryId),
			tabindex: "0",
			onclick: () => {
				entryId = entry.id;
				renderRequests(false);
			},
		},
		[
			el("td", { class: "k-muted k-mono", text: new Date(entry.time).toLocaleTimeString(kalem.language) }),
			el("td", {}, [el("span", { class: "k-method", "data-method": entry.method, text: entry.method })]),
			el("td", { class: "k-mono mk-entry-path", text: entry.path + (entry.query ? `?${entry.query}` : "") }),
			el("td", {}, [
				entry.response
					? el("span", { class: `k-badge ${statusClass(entry.response.status)}`, text: String(entry.response.status) })
					: el("span", { class: "k-spinner", "aria-label": t("Waiting") }),
			]),
			el("td", { class: "mk-kind" }, [
				el("span", { class: `mk-kind-chip`, "data-kind": entry.kind, text: entry.routeName || kind }),
			]),
		],
	);
}

function headersTable(headers) {
	const rows = Object.entries(headers ?? {});
	if (rows.length === 0) return el("p", { class: "k-muted k-small", text: t("No headers") });
	return el("table", { class: "k-table mk-headers" }, [
		el(
			"tbody",
			{},
			rows.map(([name, value]) =>
				el("tr", {}, [
					el("td", { class: "k-mono mk-header-name", text: name }),
					el("td", { class: "k-mono", text: Array.isArray(value) ? value.join(", ") : String(value) }),
				]),
			),
		),
	]);
}

function bodyBlock(body, base64, headers) {
	if (!body) return el("p", { class: "k-muted k-small", text: t("No body") });
	if (base64) return el("p", { class: "k-muted k-small", text: t("Binary body ({0} bytes)", Math.floor((body.length * 3) / 4)) });
	const target = el("pre", { class: "k-code wrap mk-detail-body" });
	const type = Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === "content-type")?.[1];
	renderBody(target, body, Array.isArray(type) ? type.join(",") : (type ?? ""));
	return target;
}

const curlOf = (entry, current) => {
	const quote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;
	const parts = [`curl -X ${entry.method} ${quote(`${urlOf(current)}${entry.path}${entry.query ? `?${entry.query}` : ""}`)}`];
	for (const [name, value] of Object.entries(entry.headers ?? {})) {
		if (["host", "content-length", "connection"].includes(name.toLowerCase())) continue;
		parts.push(`-H ${quote(`${name}: ${[value].flat().join(", ")}`)}`);
	}
	if (entry.body && !entry.base64) parts.push(`--data-raw ${quote(entry.body)}`);
	return parts.join(" \\\n  ");
};

function entryDetail(entry, current) {
	if (!entry) return el("div", { class: "k-empty" }, [el("span", { text: t("Choose a request to see it and its response.") })]);
	return el("section", { class: "mk-detail k-scroll" }, [
		el("div", { class: "mk-detail-head" }, [
			el("span", { class: "k-method", "data-method": entry.method, text: entry.method }),
			el("strong", { class: "k-mono k-grow mk-detail-path", text: entry.path + (entry.query ? `?${entry.query}` : "") }),
			entry.response && entry.kind !== "mock"
				? button(t("Save as mock"), async () => {
						const made = await quiet(call("entryToRoute", { entry: entry.id, server: current.id }));
						if (made) {
							routeId = made.id;
							view = "routes";
							render();
						}
					}, "small primary", "save")
				: null,
			entry.route
				? button(t("Show the route"), () => {
						routeId = entry.route;
						view = "routes";
						render();
					}, "small ghost", "chevron")
				: null,
			iconButton("copy", t("Copy as cURL"), () => void copyText(curlOf(entry, current))),
		]),
		el("p", { class: "k-muted k-small" }, [
			`${KIND_TEXT()[entry.kind] ?? entry.kind}${entry.routeName ? ` · ${entry.routeName}` : ""}${entry.target ? ` · ${entry.target}` : ""}${entry.ms !== null && entry.ms !== undefined ? ` · ${entry.ms} ms` : ""} · ${entry.remote ?? ""}`,
		]),
		entry.error ? el("div", { class: "k-notice error", text: entry.error }) : null,
		el("h4", { class: "k-section-title", text: t("Request") }),
		headersTable(entry.headers),
		bodyBlock(entry.body, entry.base64, entry.headers),
		el("h4", { class: "k-section-title" }, [
			t("Response"),
			entry.response ? el("span", { class: `k-badge ${statusClass(entry.response.status)} mk-detail-status`, text: String(entry.response.status) }) : null,
		]),
		entry.response
			? el("div", {}, [headersTable(entry.response.headers), bodyBlock(entry.response.body, entry.response.base64, entry.response.headers)])
			: el("span", { class: "k-spinner" }),
	]);
}

function requestsView(current) {
	const shown = log
		.filter((each) => each.server === current.id)
		.filter((each) => filter === "" || `${each.method} ${each.path}?${each.query} ${each.response?.status ?? ""}`.toLowerCase().includes(filter.toLowerCase()))
		.slice()
		.reverse();
	const chosen = log.find((each) => each.id === entryId) ?? null;
	return el("div", { class: "mk-requests" }, [
		el("div", { class: "mk-log" }, [
			el("div", { class: "mk-log-head" }, [
				el("input", {
					class: "k-input mk-filter",
					type: "search",
					placeholder: t("Filter"),
					"aria-label": t("Filter the requests"),
					value: filter,
					oninput: (event) => {
						filter = event.target.value;
						renderRequests(true);
					},
				}),
				button(t("Clear"), async () => {
					await quiet(call("clearLog"));
					log = [];
					entryId = null;
					render();
				}, "small ghost", "eraser"),
			]),
			shown.length === 0
				? el("div", { class: "k-empty" }, [
						el("strong", { text: t("No requests yet") }),
						el("span", { text: statusOf(current.id).status === "running" ? t("Send a request to {0}.", urlOf(current)) : t("Start the server, then send it requests.") }),
					])
				: el("div", { class: "k-scroll mk-log-scroll" }, [
						el("table", { class: "k-table mk-log-table" }, [
							el("thead", {}, [
								el("tr", {}, [t("Time"), t("Method"), t("Path"), t("Status"), t("Answered by")].map((text) => el("th", { text }))),
							]),
							el("tbody", {}, shown.map(requestRow)),
						]),
					]),
		]),
		entryDetail(chosen, current),
	]);
}

function renderRequests(keepScroll) {
	const current = server();
	const target = app.querySelector(".mk-requests");
	if (!current || !target || view !== "requests") {
		render();
		return;
	}
	const scroll = target.querySelector(".mk-log-scroll")?.scrollTop ?? 0;
	const detailScroll = target.querySelector(".mk-detail")?.scrollTop ?? 0;
	const next = requestsView(current);
	// Not the filter: it may be being typed in.
	target.querySelector(".mk-log").lastElementChild.replaceWith(next.querySelector(".mk-log").lastElementChild);
	target.lastElementChild.replaceWith(next.lastElementChild);
	if (keepScroll) {
		const list = app.querySelector(".mk-log-scroll");
		if (list) list.scrollTop = scroll;
		const detail = app.querySelector(".mk-detail");
		if (detail) detail.scrollTop = detailScroll;
	}
	updateCount();
}

// --- Server settings --------------------------------------------------------------------

function serverView(current) {
	const draft = { ...current };
	delete draft.routes;
	const field = (label, control, hint) =>
		el("label", { class: "mk-field" }, [
			el("span", { class: "mk-label", text: label }),
			control,
			hint ? el("span", { class: "k-muted k-small", text: hint }) : null,
		]);
	const save = async () => {
		await quiet(call("saveServer", draft));
	};
	return el("section", { class: "mk-server k-scroll" }, [
		el("div", { class: "k-card mk-server-card" }, [
			el("h3", { class: "k-section-title", text: t("Server settings") }),
			field(t("Name"), el("input", { class: "k-input", "aria-label": t("Server name"), value: draft.name, oninput: (e) => (draft.name = e.target.value), onchange: save })),
			el("div", { class: "mk-two" }, [
				field(
					t("Port"),
					el("input", { class: "k-input", type: "number", min: "0", max: "65535", "aria-label": t("Port"), value: String(draft.port), onchange: (e) => {
						draft.port = Number(e.target.value);
						void save();
					} }),
					t("0 picks a free port."),
				),
				field(
					t("Listen on"),
					el("select", { class: "k-select", "aria-label": t("Listen on"), onchange: (e) => {
						draft.host = e.target.value;
						void save();
					} }, [
						el("option", { value: "127.0.0.1", selected: draft.host === "127.0.0.1", text: t("This computer only (127.0.0.1)") }),
						el("option", { value: "0.0.0.0", selected: draft.host === "0.0.0.0", text: t("The network too (0.0.0.0)") }),
					]),
				),
			]),
			field(
				t("Send unmatched requests to"),
				el("input", { class: "k-input k-mono", "aria-label": t("Proxy target"), placeholder: "https://test-api.example.com", value: draft.proxyTo, oninput: (e) => (draft.proxyTo = e.target.value), onchange: save }),
				t("The real service: what no route answers goes there, and its answers can be saved as mocks. Empty: 404."),
			),
			el("label", { class: "mk-check-line" }, [
				el("input", { type: "checkbox", class: "k-check", checked: draft.cors, onchange: (e) => {
					draft.cors = e.target.checked;
					void save();
				} }),
				el("span", { text: t("Allow calls from web pages (CORS)") }),
			]),
			el("label", { class: "mk-check-line" }, [
				el("input", { type: "checkbox", class: "k-check", checked: draft.autoStart, onchange: (e) => {
					draft.autoStart = e.target.checked;
					void save();
				} }),
				el("span", { text: t("Start with Kalem") }),
			]),
			el("p", { class: "k-muted k-small" }, [
				state.folder
					? t("The mocks are kept in the folder, in .kalem/mocks.json, to share with the team.")
					: t("Open a folder to keep the mocks in it (.kalem/mocks.json) and share them with the team."),
			]),
			el("div", { class: "k-row" }, [
				button(t("Done"), () => {
					view = "routes";
					render();
				}, "primary small", "check"),
				el("span", { class: "k-spacer" }),
				askFirst(button(t("Delete the server"), null, "small ghost mk-danger", "trash"), t("Delete the server and its routes?"), async () => {
					await quiet(call("deleteServer", current.id));
					view = "routes";
				}),
			]),
		]),
	]);
}

// --- The pane ---------------------------------------------------------------------------

function render() {
	const current = server();
	const failed = current ? statusOf(current.id) : null;
	const problem = notice || (failed?.status === "failed" ? failed.error : "");
	let body;
	if (!current && state.broken) {
		body = el("div", { class: "k-empty" }, [
			el("div", { class: "k-empty-icon" }, [icon("server")]),
			el("strong", { text: t("The mocks cannot be read") }),
			el("span", { text: t("{0} is not valid JSON, perhaps after a merge. Nothing is written to it until it is put right.", state.broken) }),
			button(t("Read again"), () => quiet(refresh()), "", "refresh"),
		]);
	} else if (!current) {
		body = el("div", { class: "k-empty" }, [
			el("div", { class: "k-empty-icon" }, [icon("server")]),
			el("strong", { text: t("Mock an API") }),
			el("span", { text: t("A local server that answers as the real service would: routes with their responses, templates, delays, and a proxy to the real service for the rest.") }),
			button(t("Create a mock server"), async () => {
				const made = await quiet(call("newServer"));
				if (made) {
					serverId = made.id;
					render();
				}
			}, "primary", "plus"),
		]);
	} else if (view === "server") {
		body = serverView(current);
	} else if (view === "requests") {
		body = requestsView(current);
	} else {
		const chosen = route();
		body = el("div", { class: "mk-main" }, [
			routeList(current),
			chosen
				? routeEditor(current, chosen)
				: current.routes.length === 0
					? el("div", { class: "k-empty" }, [
							el("strong", { text: t("No routes yet") }),
							el("span", { text: t("Add one, import an OpenAPI document, or proxy to the real service and save its answers.") }),
							button(t("Add the first route"), () => addRoute(current), "primary", "plus"),
						])
					: el("div", { class: "k-empty" }, [el("span", { text: t("Choose a route, or add one.") })]),
		]);
	}
	const parts = [
		current ? toolbar() : null,
		problem
			? el("div", { class: "k-notice error mk-notice", role: "alert" }, [
					el("span", { class: "k-grow", text: problem }),
					iconButton("close", t("Close"), () => {
						notice = "";
						render();
					}),
				])
			: null,
		el("div", { class: "mk-body k-grow" }, [body]),
	];
	app.replaceChildren(...parts.filter(Boolean));
}

/** After a save: what the user is typing in stays as it is; the toolbar and the route list follow. */
function renderAround() {
	const focused = document.activeElement;
	const editing = focused && focused !== document.body && focused.closest(".mk-editor, .mk-server");
	const current = server();
	if (!editing || !current || (view === "routes" && route() === null)) {
		render();
		return;
	}
	app.querySelector(".mk-toolbar")?.replaceWith(toolbar());
	if (view === "routes") app.querySelector(".mk-routes")?.replaceWith(routeList(current));
}

app.classList.add("mk");
render();
void refresh().catch((error) => {
	notice = error.message;
	render();
});
kalem.onSettingsChanged(() => void refresh());
