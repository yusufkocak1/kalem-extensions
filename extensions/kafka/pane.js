import { button, confirmButton, el, held, icon, iconButton, mount } from "./dom.js";
import { connectionForm } from "./form.js";

export const count = (n, language) => new Intl.NumberFormat(language, { notation: n >= 10_000 ? "compact" : "standard" }).format(n);

export function startPane(kalem, t, app) {
	let state = { connections: [], sessions: {} };
	let editing = null;
	let progress = "";
	/** id → { topics, groups, error, loading, filter, internal, open: Set, creating } */
	const views = new Map();
	const asking = new Set();
	const view = (id) => {
		if (!views.has(id)) views.set(id, { filter: "", internal: false, open: new Set(["topics"]), creating: false });
		return views.get(id);
	};

	kalem.onMessage((message) => {
		if (message.type === "state") {
			state = message;
			progress = "";
			for (const id of views.keys()) if (!state.sessions[id]) views.get(id).expanded = false;
			render();
		} else if (message.type === "progress") {
			progress = message.text;
			render();
		} else if (message.type === "changed") {
			const v = views.get(message.id);
			const connection = state.connections.find((each) => each.id === message.id);
			if (v?.expanded && connection) void load(connection, { quiet: true });
		} else if (message.type === "topic" || message.type === "group") {
			const v = views.get(message.id);
			const row = message.type === "topic" ? v?.topics?.find((each) => each.name === message.name) : v?.groups?.find((each) => each.id === message.group);
			if (!row) return;
			if (message.type === "topic") Object.assign(row, { partitions: message.partitions, messages: message.messages });
			else Object.assign(row, { state: message.state, lag: message.lag });
			render();
		}
	});

	async function load(connection, { quiet = false } = {}) {
		const v = view(connection.id);
		const mine = (v.latest = (v.latest ?? 0) + 1);
		if (!quiet) {
			v.loading = true;
			v.error = "";
			render();
		}
		try {
			const [topics, groups] = await Promise.all([kalem.call("topics", { id: connection.id, internal: v.internal }), kalem.call("groups", { id: connection.id })]);
			if (mine !== v.latest) return;
			v.topics = topics;
			v.groups = groups;
		} catch (error) {
			if (mine !== v.latest) return;
			v.error = error.message;
		}
		v.loading = false;
		render();
	}

	async function toggle(connection, password) {
		const v = view(connection.id);
		if (v.expanded && password === undefined) {
			v.expanded = false;
			render();
			return;
		}
		if (!state.sessions[connection.id]) {
			if (!connection.hasSecret && !password) {
				asking.add(connection.id);
				render();
				app.querySelector(`[data-connection="${connection.id}"] + .x-ask input`)?.focus();
				return;
			}
			v.loading = true;
			v.error = "";
			v.expanded = true;
			render();
			try {
				await kalem.call("connect", { id: connection.id, password });
				asking.delete(connection.id);
			} catch (error) {
				v.loading = false;
				v.error = error.message;
				if (/SaslAuthentication|Authentication failed/i.test(error.message)) asking.add(connection.id);
				render();
				return;
			}
		}
		v.expanded = true;
		await load(connection);
	}

	const fields = [
		{ key: "name", label: t("Connection name"), placeholder: "orders (prod)" },
		{ key: "bootstrap", label: t("Bootstrap servers"), placeholder: "broker1:9092,broker2:9092", mono: true },
		{
			key: "security",
			label: t("Security"),
			type: "select",
			options: [
				{ value: "PLAINTEXT", label: "PLAINTEXT" },
				{ value: "SSL", label: "SSL" },
				{ value: "SASL_PLAINTEXT", label: "SASL_PLAINTEXT" },
				{ value: "SASL_SSL", label: "SASL_SSL" },
			],
		},
		{
			key: "mechanism",
			label: t("SASL mechanism"),
			type: "select",
			options: ["PLAIN", "SCRAM-SHA-256", "SCRAM-SHA-512"].map((value) => ({ value, label: value })),
			show: (values) => String(values.security ?? "").startsWith("SASL"),
		},
		{ key: "user", label: t("User"), mono: true, show: (values) => String(values.security ?? "").startsWith("SASL") },
		{ key: "password", label: t("Password"), type: "password", show: (values) => String(values.security ?? "").startsWith("SASL") },
		...[
			["registry", t("Schema Registry"), "http://schema-registry:8081"],
			["connect", t("Kafka Connect"), "http://connect:8083"],
			["ksql", t("ksqlDB"), "http://ksqldb:8088"],
		].flatMap(([name, label, placeholder]) => {
			const on = `use${name[0].toUpperCase()}${name.slice(1)}`;
			return [
				{ key: on, label, type: "check" },
				{ key: `${name}Url`, label: t("{0} address", label), placeholder, mono: true, show: (values) => values[on] === true },
				{ key: `${name}User`, label: t("User or API key (optional)"), mono: true, show: (values) => values[on] === true },
				{ key: `${name}Password`, label: t("Password or API secret"), type: "password", show: (values) => values[on] === true },
			];
		}),
		{
			key: "savePassword",
			label: t("Save the passwords"),
			type: "check",
			show: (values) => String(values.security ?? "").startsWith("SASL") || values.useRegistry || values.useConnect || values.useKsql,
		},
		{
			key: "properties",
			label: t("More client properties, one key=value per line"),
			type: "textarea",
			placeholder: "ssl.truststore.location=/path/truststore.jks\nssl.truststore.password=…",
		},
		{ key: "readOnly", label: t("Read-only: no messages are sent and nothing is created, changed or deleted"), type: "check" },
	];

	function form() {
		const values = editing.id ? { ...state.connections.find((each) => each.id === editing.id) } : { security: "PLAINTEXT", mechanism: "PLAIN" };
		for (const name of ["registry", "connect", "ksql"]) values[`use${name[0].toUpperCase()}${name.slice(1)}`] = Boolean(values[`${name}Url`]);
		return connectionForm({
			t,
			title: editing.id ? t("Edit connection") : t("New Kafka connection"),
			fields,
			values,
			onTest: async (input) => {
				const info = await kalem.call("test", input);
				return t("Connected: cluster {0}, {1} brokers", info.clusterId, info.nodes.length);
			},
			onSave: async (input) => {
				const id = await kalem.call("save", { ...input, id: editing.id });
				editing = null;
				render();
				return id;
			},
			onConnect: (id) => {
				view(id).expanded = false;
				void toggle(state.connections.find((each) => each.id === id));
			},
			onCancel: () => {
				editing = null;
				render();
			},
		});
	}

	function topicCreator(connection) {
		const v = view(connection.id);
		const values = { topic: "", partitions: "3", replication: "1", configs: "" };
		const input = (key, label, extra = {}) => el("input", { class: "k-input k-mono", "aria-label": label, placeholder: label, value: values[key], oninput: (event) => (values[key] = event.target.value), ...extra });
		const configs = el("textarea", { class: "k-textarea k-mono x-textarea", rows: 2, "aria-label": t("Settings, one key=value per line"), placeholder: "retention.ms=604800000\ncleanup.policy=compact", oninput: (event) => (values.configs = event.target.value) });
		const create = async () => {
			if (values.topic.trim() === "") return;
			try {
				await kalem.call("createTopic", { id: connection.id, topic: values.topic.trim(), partitions: Number(values.partitions), replication: Number(values.replication), configs: values.configs });
				v.creating = false;
				await load(connection);
				await kalem.call("openTopic", { id: connection.id, topic: values.topic.trim() });
			} catch (error) {
				v.error = error.message;
				render();
			}
		};
		return el("div", { class: "kf-create" }, [
			input("topic", t("Topic name")),
			el("div", { class: "x-inline" }, [el("label", { class: "k-small k-muted", text: t("Partitions") }), input("partitions", t("Partitions"), { type: "number", min: "1", class: "k-input kf-number" }), el("label", { class: "k-small k-muted", text: t("Replication") }), input("replication", t("Replication"), { type: "number", min: "1", class: "k-input kf-number" })]),
			configs,
			el("div", { class: "x-inline" }, [button(t("Create"), create, "primary small"), button(t("Cancel"), () => ((v.creating = false), render()), "ghost small")]),
		]);
	}

	function section(connection, key, label, size, children) {
		const v = view(connection.id);
		const isOpen = v.open.has(key);
		return [
			el(
				"div",
				{
					class: `x-row kf-section`,
					role: "treeitem",
					"aria-expanded": String(isOpen),
					"data-section": key,
					style: "--depth:1",
					onclick: () => {
						if (isOpen) v.open.delete(key);
						else v.open.add(key);
						render();
					},
				},
				[el("span", { class: `x-twisty${isOpen ? " open" : ""}` }, [icon("chevron")]), icon(key === "topics" ? "stack" : "layers"), el("span", { class: "x-name", text: label }), el("span", { class: "x-meta", text: size === undefined ? "" : String(size) })],
			),
			...(isOpen ? children() : []),
		];
	}

	const viewRow = (connection, view, label, iconName, meta, tab) =>
		el(
			"div",
			{
				class: "x-row kf-view",
				role: "treeitem",
				tabindex: "0",
				"data-view": tab ?? view,
				style: "--depth:1",
				onclick: () => kalem.call("openView", { id: connection.id, view, tab }),
				onkeydown: (event) => event.key === "Enter" && kalem.call("openView", { id: connection.id, view, tab }),
			},
			[el("span", { class: "x-twisty" }), icon(iconName), el("span", { class: "x-name", text: label }), el("span", { class: "x-meta", text: meta ?? "" })],
		);

	function connectionRows(connection) {
		const v = view(connection.id);
		const session = state.sessions[connection.id];
		const out = [
			el(
				"div",
				{
					class: "x-row kf-connection",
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
					connection.readOnly ? el("span", { class: "k-badge warn", text: t("read-only") }) : null,
					el("span", { class: "x-meta", text: session ? t("{0} brokers", session.nodes.length) : connection.bootstrap }),
					el("span", { class: "x-actions" }, [
						session ? iconButton("refresh", t("Refresh"), () => load(connection)) : null,
						session && !connection.readOnly ? iconButton("plus", t("New topic"), () => ((v.creating = true), (v.expanded = true), render())) : null,
						session ? iconButton("unplug", t("Disconnect"), () => kalem.call("disconnect", { id: connection.id })) : null,
						iconButton("edit", t("Edit"), () => ((editing = { id: connection.id }), render())),
						confirmButton("trash", t("Remove"), t("Remove?"), () => kalem.call("removeConnection", { id: connection.id })),
					]),
				],
			),
		];
		if (asking.has(connection.id)) {
			const input = el("input", { class: "k-input", type: "password", placeholder: t("Password"), "aria-label": t("Password"), onkeydown: (event) => event.key === "Enter" && toggle(connection, input.value) });
			out.push(el("div", { class: "x-ask" }, [input, button(t("Connect"), () => toggle(connection, input.value), "primary small")]));
		}
		if (v.loading) out.push(el("div", { class: "x-progress" }, [el("span", { class: "k-spinner" }), el("span", { text: progress || t("Connecting…") })]));
		if (v.error) out.push(el("div", { class: "x-error-row", text: v.error }));
		if (!v.expanded || !session) return out;
		if (v.creating) out.push(topicCreator(connection));
		out.push(
			viewRow(connection, "cluster", t("Overview"), "chart", "", "overview"),
			viewRow(connection, "cluster", t("Brokers"), "server", "", "brokers"),
			viewRow(connection, "cluster", t("ACLs"), "lock", "", "acls"),
			connection.registryUrl ? viewRow(connection, "registry", t("Schema Registry"), "file") : null,
			connection.connectUrl ? viewRow(connection, "connect", t("Kafka Connect"), "plug") : null,
			connection.ksqlUrl ? viewRow(connection, "ksql", t("ksqlDB"), "terminal") : null,
		);
		const needle = v.filter.trim().toLowerCase();
		const topics = (v.topics ?? []).filter((topic) => topic.name.toLowerCase().includes(needle));
		const groups = (v.groups ?? []).filter((group) => group.id.toLowerCase().includes(needle));
		out.push(
			el("div", { class: "kf-filter" }, [
				el("input", {
					class: "k-input",
					type: "search",
					placeholder: t("Filter topics and groups"),
					"aria-label": t("Filter topics and groups"),
					value: v.filter,
					oninput: (event) => {
						v.filter = event.target.value;
						render();
						const again = app.querySelector(`[data-for="${connection.id}"] .kf-filter input`);
						again?.focus();
						again?.setSelectionRange(again.value.length, again.value.length);
					},
				}),
				el("label", { class: "k-check k-small", title: t("Show Kafka's own topics (__consumer_offsets…)") }, [
					el("input", { type: "checkbox", checked: v.internal, onchange: (event) => ((v.internal = event.target.checked), load(connection)) }),
					el("span", { text: t("internal") }),
				]),
			]),
		);
		out.push(
			...section(connection, "topics", t("Topics"), v.topics ? topics.length : undefined, () =>
				topics.map((topic) =>
					el(
						"div",
						{
							class: "x-row kf-topic",
							role: "treeitem",
							tabindex: "0",
							"data-topic": topic.name,
							style: "--depth:2",
							title: t("{0} partitions, replication {1}", topic.partitions, topic.replication),
							onclick: () => kalem.call("openTopic", { id: connection.id, topic: topic.name }),
							onkeydown: (event) => event.key === "Enter" && kalem.call("openTopic", { id: connection.id, topic: topic.name }),
						},
						[el("span", { class: "x-twisty" }), icon("inbox"), el("span", { class: "x-name", text: topic.name }), el("span", { class: "x-meta", text: `${topic.partitions}p · ${count(topic.messages, kalem.language)}` })],
					),
				),
			),
			...section(connection, "groups", t("Consumer groups"), v.groups ? groups.length : undefined, () =>
				groups.map((group) =>
					el(
						"div",
						{
							class: "x-row kf-group",
							role: "treeitem",
							tabindex: "0",
							"data-group": group.id,
							style: "--depth:2",
							onclick: () => kalem.call("openGroup", { id: connection.id, group: group.id }),
							onkeydown: (event) => event.key === "Enter" && kalem.call("openGroup", { id: connection.id, group: group.id }),
						},
						[
							el("span", { class: "x-twisty" }),
							icon("layers"),
							el("span", { class: "x-name", text: group.id }),
							el("span", { class: `k-badge ${group.state === "STABLE" ? "ok" : group.state === "EMPTY" ? "" : "warn"}`, text: group.state.toLowerCase() }),
							el("span", { class: `x-meta${group.lag > 0 ? " kf-lag" : ""}`, title: t("Lag"), text: t("lag {0}", count(group.lag, kalem.language)) }),
						],
					),
				),
			),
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
								el("div", { class: "k-empty-icon" }, [icon("stack")]),
								el("strong", { text: t("Connect to Kafka") }),
								el("p", { text: t("See topics, partitions and consumer group lag; read messages from the end, the beginning, an offset or a time, follow them live, and send new ones.") }),
								button(t("New connection"), () => ((editing = {}), render()), "primary", "plus"),
							])
						: el(
								"div",
								{ class: "x-tree", role: "tree", "aria-label": t("Kafka connections") },
								state.connections.map((connection) => el("div", { "data-for": connection.id }, connectionRows(connection))),
							),
			]),
		);
	}

	kalem.call("state").then((first) => {
		state = first;
		render();
	});
	render();
}
