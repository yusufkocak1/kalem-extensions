import { button, confirmButton, el, held, icon, iconButton, mount } from "./dom.js";
import { connectionForm } from "./form.js";
import { AUTH_FIELDS } from "./http.js";

export function startPane(kalem, t, app) {
	let state = { connections: [], sessions: {} };
	let editing = null;
	const views = new Map();
	const asking = new Set();
	const view = (id) => {
		if (!views.has(id)) views.set(id, { search: "" });
		return views.get(id);
	};

	kalem.onMessage((message) => {
		if (message.type === "state") {
			state = message;
			render();
		}
	});

	async function load(connection) {
		const v = view(connection.id);
		v.loading = true;
		render();
		try {
			v.summary = await kalem.call("summary", { id: connection.id });
			if (connection.kind === "grafana") v.dashboards = await kalem.call("dashboards", { id: connection.id, text: v.search });
			v.error = "";
		} catch (error) {
			v.error = error.message;
		}
		v.loading = false;
		render();
	}

	async function toggle(connection, secret) {
		const v = view(connection.id);
		if (v.expanded && secret === undefined) {
			v.expanded = false;
			render();
			return;
		}
		if (!state.sessions[connection.id]) {
			if (!connection.hasSecret && !secret) {
				asking.add(connection.id);
				render();
				app.querySelector(`[data-connection="${connection.id}"] + .x-ask input`)?.focus();
				return;
			}
			v.loading = true;
			v.error = "";
			render();
			try {
				await kalem.call("connect", { id: connection.id, secret });
				asking.delete(connection.id);
			} catch (error) {
				v.loading = false;
				v.error = error.message;
				if (/^40[13]/.test(error.message)) asking.add(connection.id);
				render();
				return;
			}
		}
		v.expanded = true;
		await load(connection);
	}

	const fields = [
		{ key: "name", label: t("Connection name"), placeholder: "monitoring (prod)" },
		{
			key: "kind",
			label: t("Kind"),
			type: "select",
			options: [
				{ value: "prometheus", label: t("Prometheus (or Thanos, Mimir, VictoriaMetrics)") },
				{ value: "grafana", label: t("Grafana (its Prometheus data sources, dashboards and alerts)") },
			],
		},
		{ key: "url", label: t("Address"), placeholder: (values) => (values.kind === "grafana" ? "https://grafana.example.com" : "http://prometheus:9090"), mono: true },
		...AUTH_FIELDS(t, { apiKey: false }),
	].map((field) => (field.key === "token" ? { ...field, label: (values) => (values.kind === "grafana" ? t("Service account token") : t("Token")) } : field));

	function form() {
		const values = editing.id ? { ...state.connections.find((each) => each.id === editing.id) } : { kind: "prometheus", auth: "none" };
		return connectionForm({
			t,
			title: editing.id ? t("Edit connection") : t("New metrics connection"),
			fields,
			values,
			onTest: async (input) => t("Connected: {0}", await kalem.call("test", input)),
			onSave: async (input) => {
				const id = await kalem.call("save", { ...input, id: editing.id });
				views.delete(editing.id);
				editing = null;
				render();
				return id;
			},
			onConnect: (id) => {
				void toggle(state.connections.find((each) => each.id === id));
			},
			onCancel: () => {
				editing = null;
				render();
			},
		});
	}

	const leaf = (label, iconName, meta, onclick, extra = {}) =>
		el("div", { class: "x-row pm-item", role: "treeitem", tabindex: "0", style: "--depth:1", onclick, onkeydown: (event) => event.key === "Enter" && onclick(), ...extra }, [el("span", { class: "x-twisty" }), icon(iconName), el("span", { class: "x-name", text: label }), meta]);

	function rows(connection) {
		const v = view(connection.id);
		const session = state.sessions[connection.id];
		const out = [
			el(
				"div",
				{
					class: "x-row pm-connection",
					role: "treeitem",
					tabindex: "0",
					"data-connection": connection.id,
					"data-connected": String(Boolean(session)),
					"aria-expanded": String(Boolean(v.expanded)),
					onclick: (event) => !event.target.closest(".x-actions") && toggle(connection),
					onkeydown: (event) => event.key === "Enter" && toggle(connection),
				},
				[
					el("span", { class: `x-twisty${v.expanded ? " open" : ""}` }, [icon("chevron")]),
					el("span", { class: "x-color", "data-on": String(Boolean(session)) }),
					el("span", { class: "x-name", text: connection.name }),
					el("span", { class: "x-meta", text: session ? `${connection.kind === "grafana" ? "Grafana" : "Prometheus"} ${session.version}` : connection.url.replace(/^https?:\/\//, "") }),
					el("span", { class: "x-actions" }, [
						session ? iconButton("refresh", t("Refresh"), () => load(connection)) : null,
						iconButton("external", t("Open in the browser"), () => kalem.call("openBrowser", { id: connection.id })),
						iconButton("edit", t("Edit"), () => ((editing = { id: connection.id }), render())),
						confirmButton("trash", t("Remove"), t("Remove?"), () => kalem.call("removeConnection", { id: connection.id })),
					]),
				],
			),
		];
		if (asking.has(connection.id)) {
			const input = el("input", { class: "k-input", type: "password", placeholder: t("Password or token"), "aria-label": t("Password or token"), onkeydown: (event) => event.key === "Enter" && toggle(connection, input.value) });
			out.push(el("div", { class: "x-ask" }, [input, button(t("Connect"), () => toggle(connection, input.value), "primary small")]));
		}
		if (v.loading) out.push(el("div", { class: "x-progress" }, [el("span", { class: "k-spinner" }), el("span", { text: t("Loading…") })]));
		if (v.error) out.push(el("div", { class: "x-error-row", text: v.error }));
		if (!v.expanded || !session) return out;
		const summary = v.summary ?? {};
		const firing = summary.firing === null || summary.firing === undefined ? null : el("span", { class: `k-badge ${summary.firing > 0 ? "error" : "ok"}`, text: t("{0} firing", summary.firing) });
		if (connection.kind === "prometheus") {
			out.push(leaf(t("Query (PromQL)"), "chart", null, () => kalem.call("openQuery", { id: connection.id }), { "data-item": "query" }));
			out.push(leaf(t("Alerts"), "bell", firing, () => kalem.call("openStatus", { id: connection.id, tab: "alerts" }), { "data-item": "alerts" }));
			out.push(
				leaf(t("Targets"), "target", summary.down === null || summary.down === undefined ? null : el("span", { class: `k-badge ${summary.down > 0 ? "error" : "ok"}`, text: summary.down > 0 ? t("{0} down", summary.down) : t("all up") }), () => kalem.call("openStatus", { id: connection.id, tab: "targets" }), { "data-item": "targets" }),
			);
			return out;
		}
		out.push(leaf(t("Alerts"), "bell", firing, () => kalem.call("openStatus", { id: connection.id, tab: "alerts" }), { "data-item": "alerts" }));
		out.push(el("div", { class: "x-section pm-heading", text: t("Data sources") }));
		for (const source of session.datasources)
			out.push(
				leaf(source.name, "database", el("span", { class: "x-meta", text: source.type }), () => kalem.call("openQuery", { id: connection.id, datasource: source.uid }), { "data-datasource": source.uid, title: t("Query {0} with PromQL", source.name) }),
			);
		if (session.datasources.length === 0) out.push(el("div", { class: "x-empty-small pm-indent", text: t("No Prometheus data source this token may see") }));
		out.push(el("div", { class: "x-section pm-heading", text: t("Dashboards") }));
		out.push(
			el("div", { class: "pm-search" }, [
				el("input", {
					class: "k-input",
					type: "search",
					placeholder: t("Find dashboards"),
					"aria-label": t("Find dashboards"),
					value: v.search,
					oninput: (event) => (v.search = event.target.value),
					onkeydown: (event) => event.key === "Enter" && load(connection),
				}),
			]),
		);
		for (const dashboard of v.dashboards ?? [])
			out.push(
				leaf(dashboard.title, "grid", el("span", { class: "x-meta", text: dashboard.folder }), () => kalem.call("openDashboard", { id: connection.id, url: dashboard.url }), { "data-dashboard": dashboard.uid, title: t("Open in the browser") }),
			);
		return out;
	}

	function render() {
		if (held(render)) return;
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar" }, [button(t("New connection"), () => ((editing = {}), render()), "small ghost", "plus")]),
			el("div", { class: "x-scroll" }, [
				editing
					? (editing.form ??= form())
					: state.connections.length === 0
						? el("div", { class: "k-empty" }, [
								el("div", { class: "k-empty-icon" }, [icon("chart")]),
								el("strong", { text: t("Connect to Prometheus or Grafana") }),
								el("p", { text: t("Chart PromQL queries, see what is firing and which targets are down, and find Grafana dashboards.") }),
								button(t("New connection"), () => ((editing = {}), render()), "primary", "plus"),
							])
						: el("div", { class: "x-tree", role: "tree", "aria-label": t("Metrics connections") }, state.connections.flatMap(rows)),
			]),
		);
	}

	kalem.call("state").then((first) => {
		state = first;
		render();
	});
	render();
}
