import { button, bytes, confirmButton, el, held, icon, iconButton, mount } from "./dom.js";
import { connectionForm } from "./form.js";
import { AUTH_FIELDS } from "./http.js";

const compact = (n, language) => new Intl.NumberFormat(language, { notation: n >= 10_000 ? "compact" : "standard" }).format(n);

export function startPane(kalem, t, app) {
	let state = { connections: [], sessions: {} };
	let editing = null;
	const views = new Map();
	const asking = new Set();
	const view = (id) => {
		if (!views.has(id)) views.set(id, { filter: "", hidden: false });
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
		const mine = (v.latest = (v.latest ?? 0) + 1);
		v.loading = true;
		render();
		try {
			const found = await kalem.call("indices", { id: connection.id, hidden: v.hidden });
			if (mine !== v.latest) return;
			v.data = found;
			v.error = "";
		} catch (error) {
			if (mine !== v.latest) return;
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
				if (/^401/.test(error.message)) asking.add(connection.id);
				render();
				return;
			}
		}
		v.expanded = true;
		await load(connection);
	}

	const fields = [
		{ key: "name", label: t("Connection name"), placeholder: "logs (prod)" },
		{
			key: "kind",
			label: t("Connect to"),
			type: "select",
			options: [
				{ value: "direct", label: t("Elasticsearch or OpenSearch (its REST address)") },
				{ value: "kibana", label: t("Kibana or OpenSearch Dashboards (through its console)") },
			],
		},
		{ key: "url", label: (values) => (values.kind === "kibana" ? t("Kibana address") : t("Address")), placeholder: "https://search.example.com:9200", mono: true },
		...AUTH_FIELDS(t),
		{ key: "readOnly", label: t("Read-only: only requests that read are sent"), type: "check" },
	];

	function form() {
		const values = editing.id ? { ...state.connections.find((each) => each.id === editing.id) } : { kind: "direct", auth: "none" };
		return connectionForm({
			t,
			title: editing.id ? t("Edit connection") : t("New search connection"),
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

	const healthDot = (health) => el("span", { class: `es-health`, "data-health": health ?? "", title: health ?? "" });

	function rows(connection) {
		const v = view(connection.id);
		const session = state.sessions[connection.id];
		const out = [
			el(
				"div",
				{
					class: "x-row es-connection",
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
					session ? healthDot(session.health) : el("span", { class: "x-color" }),
					el("span", { class: "x-name", text: connection.name }),
					connection.readOnly ? el("span", { class: "k-badge warn", text: t("read-only") }) : null,
					el("span", { class: "x-meta", text: session ? `${session.distribution} ${session.version}` : connection.url.replace(/^https?:\/\//, "") }),
					el("span", { class: "x-actions" }, [
						iconButton("terminal", t("Open the console"), () => kalem.call("openConsole", { id: connection.id })),
						session ? iconButton("refresh", t("Refresh"), () => load(connection)) : null,
						iconButton("external", t("Open in the browser"), () => kalem.call("openBrowser", { id: connection.id })),
						iconButton("edit", t("Edit"), () => ((editing = { id: connection.id }), render())),
						confirmButton("trash", t("Remove"), t("Remove?"), () => kalem.call("removeConnection", { id: connection.id })),
					]),
				],
			),
		];
		if (asking.has(connection.id)) {
			const input = el("input", { class: "k-input", type: "password", placeholder: connection.auth === "basic" ? t("Password") : t("Token"), "aria-label": t("Password or token"), onkeydown: (event) => event.key === "Enter" && toggle(connection, input.value) });
			out.push(el("div", { class: "x-ask" }, [input, button(t("Connect"), () => toggle(connection, input.value), "primary small")]));
		}
		if (v.loading) out.push(el("div", { class: "x-progress" }, [el("span", { class: "k-spinner" }), el("span", { text: t("Loading…") })]));
		if (v.error) out.push(el("div", { class: "x-error-row", text: v.error }));
		if (!v.expanded || !v.data) return out;
		const needle = v.filter.trim().toLowerCase();
		const match = (name) => name.toLowerCase().includes(needle);
		out.push(
			el("div", { class: "es-filter" }, [
				el("input", {
					class: "k-input",
					type: "search",
					placeholder: t("Filter indices"),
					"aria-label": t("Filter indices"),
					value: v.filter,
					oninput: (event) => {
						v.filter = event.target.value;
						render();
						const again = app.querySelector(`[data-for="${connection.id}"] .es-filter input`);
						again?.focus();
						again?.setSelectionRange(again.value.length, again.value.length);
					},
				}),
				el("label", { class: "k-check k-small", title: t("Show hidden and system indices (.kibana…)") }, [
					el("input", { type: "checkbox", checked: v.hidden, onchange: (event) => ((v.hidden = event.target.checked), load(connection)) }),
					el("span", { text: t("hidden") }),
				]),
			]),
		);
		const open = (name) => kalem.call("openIndex", { id: connection.id, index: name });
		const item = (name, iconName, meta, extra = {}) =>
			el("div", { class: "x-row es-index", role: "treeitem", tabindex: "0", "data-index": name, style: "--depth:1", onclick: () => open(name), onkeydown: (event) => event.key === "Enter" && open(name), ...extra }, [
				el("span", { class: "x-twisty" }),
				iconName,
				el("span", { class: "x-name", text: name }),
				el("span", { class: "x-meta", text: meta }),
			]);
		for (const stream of v.data.streams.filter((each) => match(each.name))) out.push(item(stream.name, icon("layers"), t("{0} indices", stream.indices), { title: t("Data stream") }));
		for (const alias of v.data.aliases.filter((each) => match(each.name))) out.push(item(alias.name, icon("link"), alias.indices.length === 1 ? alias.indices[0] : t("{0} indices", alias.indices.length), { title: t("Alias of {0}", alias.indices.join(", ")) }));
		for (const index of v.data.indices.filter((each) => match(each.name)))
			out.push(item(index.name, healthDot(index.health), `${compact(index.docs, kalem.language)} · ${bytes(index.size)}`, { title: t("{0} documents, {1}, shards {2}", index.docs, bytes(index.size), index.shards) }));
		if (v.data.indices.length === 0) out.push(el("div", { class: "x-empty-small", style: "padding-left:42px", text: t("No indices") }));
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
								el("div", { class: "k-empty-icon" }, [icon("search")]),
								el("strong", { text: t("Connect to Elasticsearch or OpenSearch") }),
								el("p", { text: t("Directly or through Kibana / OpenSearch Dashboards: browse indices, search documents with a query string or JSON, see mappings, and send any request in a console like Dev Tools.") }),
								button(t("New connection"), () => ((editing = {}), render()), "primary", "plus"),
							])
						: el("div", { class: "x-tree", role: "tree", "aria-label": t("Search connections") }, state.connections.map((connection) => el("div", { "data-for": connection.id }, rows(connection)))),
			]),
		);
	}

	kalem.call("state").then((first) => {
		state = first;
		render();
	});
	render();
}
