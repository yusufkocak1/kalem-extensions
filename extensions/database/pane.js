import { el, held, icon, mount } from "./dom.js";
import { quoteName } from "./sql.js";

const SYSTEM_SCHEMAS = /^(?:information_schema|pg_catalog|pg_toast|sys|mysql|performance_schema|INFORMATION_SCHEMA|SYS|SYSTEM|XDB|CTXSYS|MDSYS|OLAPSYS|ORDSYS|OUTLN|WMSYS|APPQOSSYS|DBSNMP|GSMADMIN_INTERNAL|LBACSYS|OJVMSYS|AUDSYS|DVSYS|DBSFWUSER|REMOTE_SCHEDULER_AGENT|GGSYS|ANONYMOUS|ORDDATA|ORDPLUGINS|SI_INFORMTN_SCHEMA|MDDATA|DVF|GSMCATUSER|GSMUSER|SYSBACKUP|SYSDG|SYSKM|SYSRAC|XS\$NULL|DIP|ORACLE_OCM|SYSIBM|SYSCAT|SYSSTAT|SYSFUN|SYSIBMADM|SYSPROC|SYSTOOLS|NULLID|SQLJ|db_owner|db_accessadmin|db_securityadmin|db_ddladmin|db_backupoperator|db_datareader|db_datawriter|db_denydatareader|db_denydatawriter|guest)$/;

export function startPane(kalem, t, app) {
	let state = { connections: [], sessions: {}, types: [], favorites: [] };
	const expanded = new Set();
	const cache = new Map();
	const progress = new Map();
	const asking = new Set();
	let editing = null;
	let testStatus = null;
	let encrypts = false;
	void kalem.call("encryptsSecrets").then((answer) => (encrypts = answer === true)).catch(() => {});
	let notice = "";
	let showSystem = false;

	const button = (text, onclick, kind = "", iconName = null, extra = {}) =>
		el("button", { class: `k-button ${kind}`.trim(), type: "button", onclick, ...extra }, [
			iconName ? icon(iconName) : null,
			text ? el("span", { text }) : null,
		]);
	const iconButton = (iconName, title, onclick, extra = {}) =>
		el("button", { class: "k-button small ghost icon", type: "button", title, "aria-label": title, onclick, ...extra }, [icon(iconName)]);

	async function call(name, input) {
		try {
			return await kalem.call(name, input);
		} catch (error) {
			notice = error.message;
			render();
			throw error;
		}
	}
	const quiet = (promise) => promise.catch(() => null);

	kalem.onMessage((message) => {
		if (message.type === "state") {
			state = { ...state, ...message };
			for (const id of [...expanded]) {
				const connection = id.split(":")[1];
				if (!state.sessions[connection]) {
					expanded.delete(id);
					for (const key of [...cache.keys()]) if (key.split(":")[1] === connection) cache.delete(key);
				}
			}
			progress.clear();
			render();
		} else if (message.type === "progress") {
			progress.set(message.connection, message.text);
			render();
		}
	});

	async function load(key, input) {
		cache.set(key, { loading: true });
		render();
		try {
			cache.set(key, { items: await kalem.call("meta", input) });
		} catch (error) {
			cache.set(key, { error: error.message });
		}
		render();
	}

	async function toggleConnection(connection) {
		const key = `c:${connection.id}`;
		if (expanded.has(key)) {
			expanded.delete(key);
			render();
			return;
		}
		if (!state.sessions[connection.id]) {
			if (!connection.hasPassword) {
				asking.add(connection.id);
				render();
				app.querySelector(`[data-connection="${connection.id}"] .db-password`)?.focus();
				return;
			}
			await connect(connection);
			if (!state.sessions[connection.id]) return;
		}
		expanded.add(key);
		await openSchemas(connection);
	}

	async function connect(connection, password) {
		notice = "";
		progress.set(connection.id, "…");
		render();
		const info = await quiet(call("connect", { id: connection.id, password }));
		progress.delete(connection.id);
		if (info) {
			asking.delete(connection.id);
			state.sessions[connection.id] = { info, autoCommit: connection.autoCommit };
		}
		render();
		return info;
	}

	async function openSchemas(connection) {
		const key = `c:${connection.id}`;
		await load(key, { id: connection.id, kind: "schemas" });
		const info = state.sessions[connection.id]?.info ?? {};
		const items = cache.get(key)?.items ?? [];
		const own = items.find((each) => each.name === info.schema) ?? items.find((each) => each.name === info.catalog) ?? (items.length === 1 ? items[0] : null);
		if (own) await toggleSchema(connection, own);
		if (items.length === 0) await toggleSchema(connection, { name: null });
	}

	const schemaKey = (connection, schema) => `s:${connection.id}:${schema.name ?? ""}`;

	async function toggleSchema(connection, schema) {
		const key = schemaKey(connection, schema);
		if (expanded.has(key)) {
			expanded.delete(key);
			render();
			return;
		}
		expanded.add(key);
		if (!cache.get(key)?.items) await load(key, metaInput(connection, schema, { kind: "tables" }));
		else render();
	}

	const metaInput = (connection, schema, extra) => ({
		id: connection.id,
		...(schema.isCatalog ? { catalog: schema.name, schema: null } : { catalog: schema.catalog ?? null, schema: schema.name }),
		...extra,
	});

	async function toggleTable(connection, schema, table) {
		const key = `t:${connection.id}:${schema.name ?? ""}:${table.name}`;
		if (expanded.has(key)) {
			expanded.delete(key);
			render();
			return;
		}
		expanded.add(key);
		if (!cache.get(key)?.items) await load(key, metaInput(connection, schema, { kind: "columns", table: table.name }));
		else render();
	}

	const qualified = (connection, schema, table) => {
		const quote = state.sessions[connection.id]?.info?.quote ?? '"';
		const info = state.sessions[connection.id]?.info ?? {};
		const own = schema.name === null || schema.name === info.schema || (schema.isCatalog && schema.name === info.catalog);
		return own ? quoteName(table.name, quote) : `${quoteName(schema.name, quote)}.${quoteName(table.name, quote)}`;
	};

	const favoriteOf = (connection, schema, table) => ({
		connection: connection.id,
		catalog: schema.isCatalog ? null : (schema.catalog ?? null),
		schema: schema.name ?? null,
		isCatalog: Boolean(schema.isCatalog),
		table: table.name,
		view: /view/i.test(table.type ?? ""),
	});
	const sameFavorite = (a, b) => a.connection === b.connection && a.catalog === b.catalog && a.schema === b.schema && a.table === b.table;
	const isFavorite = (connection, schema, table) => state.favorites.some((each) => sameFavorite(each, favoriteOf(connection, schema, table)));
	const favoriteSchema = (favorite) => ({ name: favorite.schema, catalog: favorite.catalog, isCatalog: favorite.isCatalog });
	const favoriteKey = (favorite) => `f:${favorite.connection}:${favorite.catalog ?? ""}:${favorite.schema ?? ""}:${favorite.table}`;

	async function toggleFavorite(favorite) {
		const next = await quiet(call("toggleFavorite", favorite));
		if (next) state.favorites = next;
		render();
	}

	async function ready(connection) {
		if (state.sessions[connection.id]) return true;
		if (!connection.hasPassword) {
			asking.add(connection.id);
			render();
			app.querySelector(`[data-connection="${connection.id}"] .db-password`)?.focus();
			return false;
		}
		return Boolean(await connect(connection));
	}

	async function toggleFavoriteColumns(connection, favorite) {
		const key = favoriteKey(favorite);
		if (expanded.has(key)) {
			expanded.delete(key);
			render();
			return;
		}
		if (!(await ready(connection))) return;
		expanded.add(key);
		const schema = favoriteSchema(favorite);
		const columns = `t:${connection.id}:${schema.name ?? ""}:${favorite.table}`;
		if (!cache.get(columns)?.items) await load(columns, metaInput(connection, schema, { kind: "columns", table: favorite.table }));
		else render();
	}

	async function openFavorite(connection, favorite) {
		if (await ready(connection)) await openData(connection, favoriteSchema(favorite), { name: favorite.table });
	}

	/** A button that asks once more in its place before it runs. */
	function twice(text, question, run) {
		let armed = null;
		const label = el("span", { text });
		const arm = (on) => {
			clearTimeout(armed);
			armed = on ? setTimeout(() => arm(false), 4000) : null;
			label.textContent = on ? question : text;
			element.classList.toggle("ghost", !on);
			element.classList.toggle("armed", on);
		};
		const element = el("button", {
			class: "k-button small ghost db-danger",
			type: "button",
			onclick: () => {
				const asked = armed !== null;
				arm(!asked);
				if (asked) void run();
			},
		}, [icon("trash"), label]);
		return element;
	}

	const star = (on, onclick) =>
		el("button", {
			class: `k-button small ghost icon db-star${on ? " on" : ""}`,
			type: "button",
			title: on ? t("Remove from favorites") : t("Add to favorites"),
			"aria-label": on ? t("Remove from favorites") : t("Add to favorites"),
			"aria-pressed": String(on),
			onclick: (event) => {
				event.stopPropagation();
				onclick();
			},
		}, [icon("star")]);

	const openData = (connection, schema, table) =>
		quiet(call("openConsole", { id: connection.id, sql: `SELECT * FROM ${qualified(connection, schema, table)}`, run: true }));

	// --- The tree -----------------------------------------------------------------------

	const row = (depth, props, children) =>
		el("div", { class: "db-row", style: `--depth: ${depth}`, ...props }, children);

	const twisty = (open) => el("span", { class: `db-twisty${open ? " open" : ""}`, "aria-hidden": "true" }, [icon("chevron")]);

	function loadingOr(key, depth, draw) {
		const entry = cache.get(key);
		if (!entry || entry.loading) return [row(depth, { class: "db-row db-muted" }, [el("span", { class: "k-spinner" })])];
		if (entry.error) return [row(depth, { class: "db-row db-error", title: entry.error }, [el("span", { text: entry.error })])];
		if (entry.items.length === 0) return [row(depth, { class: "db-row db-muted" }, [el("span", { text: t("Empty") })])];
		return draw(entry.items);
	}

	function columnRows(connection, schema, table, depth) {
		const key = `t:${connection.id}:${schema.name ?? ""}:${table.name}`;
		return loadingOr(key, depth, (columns) =>
			columns.map((column) =>
				row(depth, { class: "db-row db-column", title: [column.type + (column.size ? `(${column.size})` : ""), column.nullable === false ? "NOT NULL" : "", column.default ? `DEFAULT ${column.default}` : "", column.remarks ?? ""].filter(Boolean).join(" · ") }, [
					el("span", { class: "db-twisty-space" }),
					icon(column.key ? "key" : "column"),
					el("span", { class: "db-name", text: column.name }),
					el("span", { class: "db-type", text: `${column.type ?? ""}${column.nullable === false ? "" : "?"}` }),
				]),
			),
		);
	}

	function tableRows(connection, schema, depth) {
		const key = schemaKey(connection, schema);
		return loadingOr(key, depth, (tables) =>
			[...tables].sort((a, b) => Number(isFavorite(connection, schema, b)) - Number(isFavorite(connection, schema, a))).flatMap((table) => {
				const open = expanded.has(`t:${connection.id}:${schema.name ?? ""}:${table.name}`);
				const isView = /view/i.test(table.type ?? "");
				const favorite = isFavorite(connection, schema, table);
				return [
					row(depth, {
						class: "db-row db-table",
						role: "treeitem",
						"aria-expanded": String(open),
						"data-table": table.name,
						title: table.remarks || `${table.type ?? ""} ${table.name}`,
						onclick: () => void toggleTable(connection, schema, table),
						ondblclick: () => void openData(connection, schema, table),
					}, [
						twisty(open),
						icon(isView ? "view" : "table"),
						el("span", { class: "db-name", text: table.name }),
						favorite ? star(true, () => void toggleFavorite(favoriteOf(connection, schema, table))) : null,
						el("span", { class: "db-actions" }, [
							favorite ? null : star(false, () => void toggleFavorite(favoriteOf(connection, schema, table))),
							iconButton("play", t("Show the data"), (event) => {
								event.stopPropagation();
								void openData(connection, schema, table);
							}),
						]),
					]),
					...(open ? columnRows(connection, schema, table, depth + 1) : []),
				];
			}),
		);
	}

	function schemaRows(connection, depth) {
		const key = `c:${connection.id}`;
		return loadingOr(key, depth, (schemas) => {
			if (schemas.length === 0) return tableRows(connection, { name: null }, depth);
			const info = state.sessions[connection.id]?.info ?? {};
			const own = (schema) => schema.name === info.schema || schema.name === info.catalog;
			const visible = schemas.filter((schema) => showSystem || own(schema) || !SYSTEM_SCHEMAS.test(schema.name ?? ""));
			const hidden = schemas.length - visible.length;
			const sorted = [...visible].sort((a, b) => Number(own(b)) - Number(own(a)));
			return [
				...sorted.flatMap((schema) => {
					const open = expanded.has(schemaKey(connection, schema));
					return [
						row(depth, {
							class: "db-row db-schema",
							role: "treeitem",
							"aria-expanded": String(open),
							"data-schema": schema.name,
							onclick: () => void toggleSchema(connection, schema),
						}, [
							twisty(open),
							icon("schema"),
							el("span", { class: "db-name", text: schema.name }),
							own(schema) ? el("span", { class: "k-badge info db-own", text: t("default") }) : null,
						]),
						...(open ? tableRows(connection, schema, depth + 1) : []),
					];
				}),
				hidden > 0 || showSystem
					? row(depth, { class: "db-row db-muted" }, [
							el("button", {
								class: "k-button small ghost",
								type: "button",
								text: showSystem ? t("Hide system schemas") : t("{0} system schemas", hidden),
								onclick: () => {
									showSystem = !showSystem;
									render();
								},
							}),
						])
					: null,
			].filter(Boolean);
		});
	}

	function connectionRows(connection) {
		const session = state.sessions[connection.id];
		const open = expanded.has(`c:${connection.id}`);
		const busy = progress.get(connection.id);
		const type = state.types.find((each) => each.id === connection.type);
		return [
			row(0, {
				class: "db-row db-connection",
				role: "treeitem",
				"aria-expanded": String(open),
				"data-connection": connection.id,
				"data-connected": String(Boolean(session)),
				title: `${connection.effectiveUrl}${session ? `\n${session.info.product} ${session.info.version}` : ""}`,
				onclick: () => void toggleConnection(connection),
				ondblclick: () => void call("openConsole", { id: connection.id }),
			}, [
				twisty(open),
				el("span", { class: `k-dot ${session ? "ok" : ""}` }),
				icon("database"),
				el("span", { class: "db-name db-connection-name", text: connection.name }),
				connection.readOnly ? el("span", { class: "db-lock", title: t("Read-only") }, [icon("lock")]) : null,
				el("span", { class: "db-type", text: type?.name ?? "" }),
				busy ? el("span", { class: "k-spinner", title: busy }) : null,
				el("span", { class: "db-actions" }, [
					iconButton("terminal", t("Open a console"), (event) => {
						event.stopPropagation();
						void call("openConsole", { id: connection.id });
					}),
					iconButton("edit", t("Edit the connection"), (event) => {
						event.stopPropagation();
						editing = structuredClone(connection);
						testStatus = null;
						render();
					}),
					session
						? iconButton("unplug", t("Disconnect"), (event) => {
								event.stopPropagation();
								void call("disconnect", connection.id);
							})
						: null,
				]),
			]),
			asking.has(connection.id) ? passwordRow(connection) : null,
			busy && busy !== "…" ? row(1, { class: "db-row db-muted" }, [el("span", { text: busy })]) : null,
			...(open && session ? schemaRows(connection, 1) : []),
		].filter(Boolean);
	}

	function favoriteRows() {
		const known = state.favorites.filter((favorite) => state.connections.some((each) => each.id === favorite.connection));
		if (known.length === 0) return [];
		const several = new Set(known.map((each) => each.connection)).size > 1 || state.connections.length > 1;
		return [
			row(0, { class: "db-row db-section", role: "presentation" }, [icon("star"), el("span", { text: t("Favorites") })]),
			...known.flatMap((favorite) => {
				const connection = state.connections.find((each) => each.id === favorite.connection);
				const open = expanded.has(favoriteKey(favorite));
				const where = [several ? connection.name : null, favorite.schema].filter(Boolean).join(" · ");
				return [
					row(0, {
						class: "db-row db-table db-favorite",
						role: "treeitem",
						"aria-expanded": String(open),
						"data-favorite": favorite.table,
						title: `${connection.name} · ${[favorite.schema, favorite.table].filter(Boolean).join(".")}`,
						onclick: () => void toggleFavoriteColumns(connection, favorite),
						ondblclick: () => void openFavorite(connection, favorite),
					}, [
						twisty(open),
						icon(favorite.view ? "view" : "table"),
						el("span", { class: "db-name", text: favorite.table }),
						where ? el("span", { class: "db-type", text: where }) : null,
						el("span", { class: "db-actions" }, [
							iconButton("play", t("Show the data"), (event) => {
								event.stopPropagation();
								void openFavorite(connection, favorite);
							}),
							star(true, () => void toggleFavorite(favorite)),
						]),
					]),
					...(open && state.sessions[connection.id] ? columnRows(connection, favoriteSchema(favorite), { name: favorite.table }, 1) : []),
				];
			}),
			row(0, { class: "db-row db-section", role: "presentation" }, [icon("database"), el("span", { text: t("Connections") })]),
		];
	}

	function passwordRow(connection) {
		const input = el("input", {
			class: "k-input db-password",
			type: "password",
			placeholder: t("Password of {0}", connection.user),
			"aria-label": t("Password"),
			onkeydown: (event) => {
				if (event.key === "Enter") submit();
				if (event.key === "Escape") {
					asking.delete(connection.id);
					render();
				}
			},
		});
		const submit = async () => {
			if (await connect(connection, input.value)) {
				expanded.add(`c:${connection.id}`);
				await openSchemas(connection);
			}
		};
		return el("form", { class: "db-ask", onsubmit: (event) => { event.preventDefault(); void submit(); } }, [
			input,
			button(t("Connect"), null, "small primary", null, { type: "submit" }),
		]);
	}

	// --- The connection form ----------------------------------------------------------------

	function form() {
		const draft = editing;
		const type = state.types.find((each) => each.id === draft.type) ?? state.types.at(-1);
		const field = (label, control, hint) =>
			el("label", { class: "db-field" }, [el("span", { class: "db-label", text: label }), control, hint ? el("span", { class: "k-muted k-small", text: hint }) : null]);
		const input = (key, props = {}) =>
			el("input", {
				class: "k-input",
				value: draft[key] ?? "",
				oninput: (event) => {
					draft[key] = props.type === "number" ? Number(event.target.value) : event.target.value;
					if (key !== "password" && key !== "name") preview.textContent = previewUrl();
				},
				...props,
			});
		const previewUrl = () => {
			if (type.custom || draft.url) return draft.url;
			return type.url
				.replace("{host}", draft.host || "localhost")
				.replace("{port}", String(draft.port || type.port || ""))
				.replace("{database}", draft.database ?? "")
				.replace("{file}", draft.file ?? "")
				.replace(/\/$/, "");
		};
		const preview = el("code", { class: "db-url-preview", text: previewUrl() });
		const result = el("div", { class: "db-test-result", role: "status" }, testStatus === null
			? []
			: testStatus.busy
				? [el("span", { class: "k-spinner" }), el("span", { text: t("Connecting…") })]
				: testStatus.error
					? [el("div", { class: "k-notice error", text: testStatus.error })]
					: [el("span", { class: "k-badge ok", text: t("Connected") }), el("span", { text: testStatus.text })]);
		const test = async () => {
			testStatus = { busy: true };
			render();
			try {
				const info = await kalem.call("test", draft);
				testStatus = { text: `${info.product} ${info.version}` };
			} catch (error) {
				testStatus = { error: error.message };
			}
			if (editing === draft) render();
		};
		const save = async () => {
			const saved = await quiet(call("saveConnection", draft));
			if (saved) {
				editing = null;
				notice = "";
				render();
			}
			return saved;
		};
		const jars = el("div", { class: "db-jars" }, draft.jars.map((jar, index) =>
			el("div", { class: "db-jar" }, [
				el("code", { class: "k-grow", text: jar }),
				iconButton("close", t("Remove"), () => {
					draft.jars.splice(index, 1);
					render();
				}),
			]),
		));
		return el("form", {
			class: "db-form k-scroll",
			onsubmit: async (event) => {
				event.preventDefault();
				const saved = await save();
				if (!saved) return;
				expanded.delete(`c:${saved.id}`);
				await toggleConnection(state.connections.find((each) => each.id === saved.id));
			},
		}, [
			el("h3", { class: "k-section-title", text: draft.isNew ? t("New connection") : t("Edit the connection") }),
			field(t("Database"), el("select", {
				class: "k-select",
				"aria-label": t("Database type"),
				onchange: (event) => {
					const next = state.types.find((each) => each.id === event.target.value);
					const oldType = type;
					draft.type = next.id;
					if (!draft.maven || draft.maven === oldType.maven) draft.maven = next.maven;
					if (!draft.port || draft.port === oldType.port) draft.port = next.port ?? null;
					if (!draft.database || draft.database === oldType.database) draft.database = next.database ?? "";
					if (!draft.name || draft.name === oldType.name) draft.name = next.name;
					render();
				},
			}, state.types.map((each) => el("option", { value: each.id, selected: each.id === draft.type, text: each.name })))),
			field(t("Name"), input("name", { "aria-label": t("Connection name") })),
			type.custom
				? field(t("JDBC URL"), input("url", { class: "k-input k-mono", "aria-label": t("JDBC URL"), placeholder: "jdbc:…" }))
				: type.file
					? el("div", { class: "db-file-line" }, [
							field(t("File"), input("file", { class: "k-input k-mono", "aria-label": t("Database file"), placeholder: type.filePlaceholder ?? "" })),
							iconButton("folder", t("Choose the database file"), async () => {
								const path = await quiet(call("pickFile"));
								if (path) {
									draft.file = String(path).replace(/\.mv\.db$/, "");
									render();
								}
							}),
						])
					: el("div", { class: "db-grid" }, [
							field(t("Host"), input("host", { "aria-label": t("Host"), placeholder: "localhost" })),
							field(t("Port"), input("port", { type: "number", "aria-label": t("Port"), class: "k-input db-port" })),
							field(t(type.databaseLabel ?? "Database name"), input("database", { "aria-label": t("Database name") })),
						]),
			el("div", { class: "db-grid" }, [
				field(t("User"), input("user", { "aria-label": t("User"), autocomplete: "off" })),
				field(t("Password"), input("password", { type: "password", "aria-label": t("Password"), autocomplete: "new-password", placeholder: draft.savePassword ? "" : t("Asked when connecting") })),
			]),
			el("label", { class: "db-check" }, [
				el("input", { type: "checkbox", class: "k-check", checked: draft.savePassword, onchange: (event) => { draft.savePassword = event.target.checked; } }),
				el("span", { text: t("Save the password") }),
				el("span", { class: "k-small k-muted", text: encrypts ? t("Kept encrypted on this computer") : t("Kept with Kalem's data, not encrypted") }),
			]),
			el("label", { class: "db-check" }, [
				el("input", { type: "checkbox", class: "k-check", checked: draft.readOnly, onchange: (event) => { draft.readOnly = event.target.checked; } }),
				el("span", { text: t("Read-only: only statements that read run (for production)") }),
			]),
			el("label", { class: "db-check" }, [
				el("input", { type: "checkbox", class: "k-check", checked: draft.autoCommit, onchange: (event) => { draft.autoCommit = event.target.checked; } }),
				el("span", { text: t("Auto-commit") }),
			]),
			type.custom ? null : el("div", { class: "db-url" }, [el("span", { class: "db-label", text: t("URL") }), preview]),
			el("details", { class: "db-advanced", open: type.custom || draft.jars.length > 0 ? true : null }, [
				el("summary", { text: t("Driver and advanced") }),
				type.custom ? null : field(t("Own JDBC URL (instead of the one above)"), input("url", { class: "k-input k-mono", "aria-label": t("Own JDBC URL"), placeholder: "jdbc:…" })),
				field(t("Driver from Maven (group:artifact:version)"), input("maven", { class: "k-input k-mono", "aria-label": t("Driver from Maven") }), t("Downloaded once, into the folder the settings name. Leave it empty to use jar files.")),
				el("div", { class: "db-label", text: t("Or the driver's jar files") }),
				jars,
				button(t("Add a jar file…"), async () => {
					const path = await quiet(call("pickJar"));
					if (path) {
						draft.jars = [...draft.jars, String(path)];
						render();
					}
				}, "small", "plus"),
				field(t("Driver class (optional)"), input("driverClass", { class: "k-input k-mono", "aria-label": t("Driver class"), placeholder: "org.example.Driver" })),
				field(t("Properties (one key=value a line)"), el("textarea", {
					class: "k-textarea k-mono db-properties",
					"aria-label": t("Properties"),
					value: draft.properties,
					oninput: (event) => { draft.properties = event.target.value; },
				})),
			]),
			result,
			el("div", { class: "db-form-buttons" }, [
				button(t("Save and connect"), null, "primary small", "plug", { type: "submit" }),
				button(t("Save"), () => void save(), "small", "check"),
				button(t("Test"), () => void test(), "small"),
				button(t("Cancel"), () => {
					editing = null;
					render();
				}, "small ghost"),
				el("span", { class: "k-spacer" }),
				draft.isNew
					? null
					: twice(t("Delete"), t("Delete it with its consoles?"), async () => {
							await quiet(call("deleteConnection", draft.id));
							editing = null;
							render();
						}),
			]),
		]);
	}

	function newConnection() {
		testStatus = null;
		const type = state.types[0];
		editing = { isNew: true, type: type.id, name: "", host: "localhost", port: type.port, database: type.database ?? "", file: "", url: "", user: "", password: "", savePassword: false, readOnly: false, autoCommit: true, maven: type.maven, jars: [], driverClass: "", properties: "" };
		render();
	}

	function render() {
		if (held(render)) return;
		const scroll = app.querySelector(".db-tree")?.scrollTop ?? 0;
		const parts = [
			el("div", { class: "k-toolbar db-toolbar" }, [
				el("strong", { class: "k-grow", text: t("Databases") }),
				iconButton("plus", t("New connection"), newConnection),
				iconButton("refresh", t("Refresh"), async () => {
					cache.clear();
					const open = [...expanded];
					expanded.clear();
					render();
					for (const key of open.filter((each) => each.startsWith("c:"))) {
						const connection = state.connections.find((each) => each.id === key.slice(2));
						if (connection && state.sessions[connection.id]) {
							expanded.add(key);
							await openSchemas(connection);
						}
					}
				}),
			]),
			notice
				? el("div", { class: "k-notice error db-notice", role: "alert" }, [
						el("span", { class: "k-grow", text: notice }),
						iconButton("close", t("Close"), () => {
							notice = "";
							render();
						}),
					])
				: null,
			editing
				? form()
				: state.connections.length === 0
					? el("div", { class: "k-empty" }, [
							el("div", { class: "k-empty-icon" }, [icon("database")]),
							el("strong", { text: t("Connect to a database") }),
							el("span", { text: t("PostgreSQL, Oracle, SQL Server, MySQL, MariaDB, Db2, H2, SQLite or any JDBC driver. The driver is downloaded for you.") }),
							button(t("New connection"), newConnection, "primary", "plus"),
						])
					: el("div", { class: "db-tree k-scroll k-grow", role: "tree" }, [...favoriteRows(), ...state.connections.flatMap(connectionRows)]),
		];
		mount(app, ...parts);
		const tree = app.querySelector(".db-tree");
		if (tree) tree.scrollTop = scroll;
	}

	app.classList.add("db");
	render();
	void kalem.call("state").then((next) => {
		state = next;
		render();
	});
}
