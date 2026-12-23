import { button, bytes, confirmButton, el, held, icon, iconButton, mount } from "./dom.js";
import { connectionForm } from "./form.js";

export function startPane(kalem, t, app) {
	let state = { connections: [], sessions: {} };
	let editing = null;
	let progress = "";
	/** key → { open, loading, error, items } for connections, databases, buckets and scopes */
	const nodes = new Map();
	const asking = new Set();
	const node = (key) => {
		if (!nodes.has(key)) nodes.set(key, { open: false });
		return nodes.get(key);
	};

	kalem.onMessage((message) => {
		if (message.type === "state") {
			state = message;
			progress = "";
			for (const [key, value] of nodes) if (!state.sessions[key.split("|")[0]]) value.open = false;
			render();
		} else if (message.type === "progress") {
			progress = message.text;
			render();
		}
	});

	async function load(key, call, input) {
		const entry = node(key);
		entry.loading = true;
		entry.error = "";
		render();
		try {
			entry.items = await kalem.call(call, input);
		} catch (error) {
			entry.error = error.message;
		}
		entry.loading = false;
		render();
	}

	async function toggle(connection, password) {
		const entry = node(connection.id);
		if (entry.open && password === undefined) {
			entry.open = false;
			render();
			return;
		}
		if (!state.sessions[connection.id]) {
			if (!connection.hasSecret && !password) {
				asking.add(connection.id);
				render();
				app.querySelector(`[data-for="${connection.id}"] .x-ask input`)?.focus();
				return;
			}
			entry.loading = true;
			entry.error = "";
			entry.open = true;
			render();
			try {
				await kalem.call("connect", { id: connection.id, password });
				asking.delete(connection.id);
			} catch (error) {
				entry.loading = false;
				entry.error = error.message;
				if (/refused the user|Authentication failed|auth/i.test(error.message)) asking.add(connection.id);
				render();
				return;
			}
		}
		entry.open = true;
		await load(connection.id, connection.type === "mongo" ? "databases" : "buckets", { id: connection.id });
	}

	async function toggleChild(key, call, input) {
		const entry = node(key);
		entry.open = !entry.open;
		if (entry.open && !entry.items) await load(key, call, input);
		else render();
	}

	const open = (input) => kalem.call("open", input);

	// --- The form -------------------------------------------------------------------------------

	const fields = [
		{
			key: "type",
			label: t("Database"),
			type: "select",
			options: [
				{ value: "mongo", label: "MongoDB" },
				{ value: "couchbase", label: "Couchbase" },
			],
		},
		{ key: "name", label: t("Connection name"), placeholder: "orders (test)" },
		{
			key: "uri",
			label: t("Connection string"),
			mono: true,
			placeholder: "mongodb://host:27017/?replicaSet=rs0   or   mongodb+srv://cluster0.example.mongodb.net",
			hint: t("Leave the password out of it and give it below: it is then kept only if you ask."),
			show: (values) => values.type !== "couchbase",
		},
		{ key: "host", label: t("Host"), mono: true, placeholder: "cb.example.com   or   couchbases://cb.xyz.cloud.couchbase.com", show: (values) => values.type === "couchbase" },
		{ key: "tls", label: t("TLS (https; Capella needs it)"), type: "check", show: (values) => values.type === "couchbase" },
		{ key: "managementPort", label: t("Management port"), placeholder: "8091 (18091 with TLS)", wide: false, show: (values) => values.type === "couchbase" },
		{ key: "queryPort", label: t("Query port"), placeholder: "8093 (18093 with TLS)", wide: false, show: (values) => values.type === "couchbase" },
		{ key: "user", label: t("User"), mono: true },
		{ key: "password", label: t("Password"), type: "password" },
		{ key: "authSource", label: t("Authentication database"), placeholder: "admin", wide: false, show: (values) => values.type !== "couchbase" },
		{ key: "savePassword", label: t("Save the password"), type: "check" },
		{ key: "readOnly", label: t("Read-only: nothing is inserted, changed or deleted (for production)"), type: "check" },
	];

	function form() {
		const values = editing.id ? { ...state.connections.find((each) => each.id === editing.id) } : { type: "mongo", uri: "mongodb://localhost:27017", host: "localhost" };
		return connectionForm({
			t,
			title: editing.id ? t("Edit connection") : t("New connection"),
			fields,
			values,
			onTest: async (input) => {
				const info = await kalem.call("test", { ...input, id: editing.id });
				return input.type === "couchbase" ? t("Connected: Couchbase {0}", `${info.version} ${info.edition}`.trim()) : t("Connected: MongoDB {0}{1}", info.version, info.replicaSet ? `, replica set ${info.replicaSet}` : "");
			},
			onSave: async (input) => {
				const id = await kalem.call("save", { ...input, id: editing.id });
				editing = null;
				render();
				return id;
			},
			onConnect: (id) => {
				node(id).open = false;
				void toggle(state.connections.find((each) => each.id === id));
			},
			onCancel: () => {
				editing = null;
				render();
			},
		});
	}

	// --- The tree --------------------------------------------------------------------------------

	const row = (depth, props, children) => el("div", { class: "x-row", role: "treeitem", tabindex: "0", style: `--depth:${depth}`, ...props }, children);
	const twisty = (isOpen) => el("span", { class: `x-twisty${isOpen ? " open" : ""}` }, [icon("chevron")]);
	const status = (entry, depth) => [
		entry.loading ? el("div", { class: "x-progress", style: `--depth:${depth}` }, [el("span", { class: "k-spinner" }), el("span", { text: progress || t("Loading…") })]) : null,
		entry.error ? el("div", { class: "x-error-row", style: `--depth:${depth}`, text: entry.error }) : null,
	];

	function mongoRows(connection) {
		const entry = node(connection.id);
		return (entry.items ?? []).flatMap((database) => {
			const key = `${connection.id}|${database.name}`;
			const child = node(key);
			return [
				row(1, { class: "x-row ns-database", "data-database": database.name, "aria-expanded": String(child.open), onclick: () => toggleChild(key, "collections", { id: connection.id, db: database.name }), onkeydown: (event) => event.key === "Enter" && toggleChild(key, "collections", { id: connection.id, db: database.name }) }, [
					twisty(child.open),
					icon("database"),
					el("span", { class: "x-name", text: database.name }),
					el("span", { class: "x-meta", text: database.size ? bytes(database.size) : "" }),
				]),
				...status(child, 2),
				...(child.open
					? (child.items ?? []).map((collection) =>
							row(2, { class: "x-row ns-collection", "data-collection": collection.name, onclick: () => open({ id: connection.id, db: database.name, collection: collection.name }), onkeydown: (event) => event.key === "Enter" && open({ id: connection.id, db: database.name, collection: collection.name }) }, [
								el("span", { class: "x-twisty" }),
								icon(collection.type === "view" ? "eye" : "stack"),
								el("span", { class: "x-name", text: collection.name }),
								collection.type !== "collection" ? el("span", { class: "x-meta", text: collection.type }) : null,
							]),
						)
					: []),
			];
		});
	}

	function couchbaseRows(connection) {
		const entry = node(connection.id);
		return (entry.items ?? []).flatMap((bucket) => {
			const key = `${connection.id}|${bucket.name}`;
			const child = node(key);
			const scopes = child.items ?? [];
			return [
				row(1, { class: "x-row ns-bucket", "data-bucket": bucket.name, "aria-expanded": String(child.open), onclick: () => toggleChild(key, "scopes", { id: connection.id, bucket: bucket.name }), onkeydown: (event) => event.key === "Enter" && toggleChild(key, "scopes", { id: connection.id, bucket: bucket.name }) }, [
					twisty(child.open),
					icon("bucket"),
					el("span", { class: "x-name", text: bucket.name }),
					el("span", { class: "x-meta", text: bucket.items === null ? "" : t("{0} items", new Intl.NumberFormat(kalem.language).format(bucket.items)) }),
				]),
				...status(child, 2),
				...(child.open
					? scopes.flatMap((scope) => [
							row(2, { class: "x-row ns-scope", "data-scope": scope.name, "aria-expanded": "true" }, [el("span", { class: "x-twisty" }), icon("layers"), el("span", { class: "x-name", text: scope.name })]),
							...scope.collections.map((collection) =>
								row(3, { class: "x-row ns-collection", "data-collection": collection, "data-scope": scope.name, onclick: () => open({ id: connection.id, bucket: bucket.name, scope: scope.name, collection }), onkeydown: (event) => event.key === "Enter" && open({ id: connection.id, bucket: bucket.name, scope: scope.name, collection }) }, [
									el("span", { class: "x-twisty" }),
									icon("stack"),
									el("span", { class: "x-name", text: collection }),
								]),
							),
						])
					: []),
			];
		});
	}

	function connectionRows(connection) {
		const entry = node(connection.id);
		const session = state.sessions[connection.id];
		const out = [
			row(0, {
				class: "x-row ns-connection",
				"data-connection": connection.id,
				"data-connected": String(Boolean(session)),
				"aria-expanded": String(entry.open),
				title: connection.type === "mongo" ? connection.shownUri : connection.host,
				onclick: (event) => !event.target.closest(".x-actions") && toggle(connection),
				onkeydown: (event) => event.key === "Enter" && event.target === event.currentTarget && toggle(connection),
			}, [
				twisty(entry.open),
				el("span", { class: "x-color", "data-on": String(Boolean(session)) }),
				el("span", { class: "ns-kind", "data-kind": connection.type, text: connection.type === "mongo" ? "M" : "C" }),
				el("span", { class: "x-name", text: connection.name }),
				connection.readOnly ? el("span", { class: "k-badge warn", text: t("read-only") }) : null,
				el("span", { class: "x-meta", text: session?.version ? `${connection.type === "mongo" ? "MongoDB" : "Couchbase"} ${session.version}` : connection.type === "mongo" ? "MongoDB" : "Couchbase" }),
				el("span", { class: "x-actions" }, [
					session ? iconButton("refresh", t("Refresh"), () => load(connection.id, connection.type === "mongo" ? "databases" : "buckets", { id: connection.id })) : null,
					session ? iconButton("unplug", t("Disconnect"), () => kalem.call("disconnect", { id: connection.id })) : null,
					iconButton("edit", t("Edit"), () => ((editing = { id: connection.id }), render())),
					confirmButton("trash", t("Remove"), t("Remove?"), () => kalem.call("removeConnection", { id: connection.id })),
				]),
			]),
		];
		if (asking.has(connection.id)) {
			const input = el("input", { class: "k-input", type: "password", placeholder: t("Password of {0}", connection.user), "aria-label": t("Password"), onkeydown: (event) => event.key === "Enter" && toggle(connection, input.value) });
			out.push(el("div", { class: "x-ask" }, [input, button(t("Connect"), () => toggle(connection, input.value), "primary small")]));
		}
		out.push(...status(entry, 1));
		if (entry.open && session) out.push(...(connection.type === "mongo" ? mongoRows(connection) : couchbaseRows(connection)));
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
								el("div", { class: "k-empty-icon" }, [icon("database")]),
								el("strong", { text: t("Connect to MongoDB or Couchbase") }),
								el("p", { text: t("Browse databases, buckets and collections; find, insert, edit and delete documents; run aggregations and SQL++ queries; see and create indexes.") }),
								button(t("New connection"), () => ((editing = {}), render()), "primary", "plus"),
							])
						: el("div", { class: "x-tree", role: "tree", "aria-label": t("Connections") }, state.connections.map((connection) => el("div", { "data-for": connection.id }, connectionRows(connection)))),
			]),
		);
	}

	kalem.call("state").then((first) => {
		state = first;
		render();
	});
	render();
}
