import { button, confirmButton, el, held, icon, iconButton, mount } from "./dom.js";
import { connectionForm } from "./form.js";

export const TYPES = ["string", "hash", "list", "set", "zset", "stream"];
const AUTH = /NOAUTH|WRONGPASS|AUTH|invalid password|invalid username/i;

export function ttlText(ms) {
	if (ms === -1 || ms === undefined) return "";
	if (ms < 0) return "";
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.round(minutes / 60);
	return hours < 24 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

export const typeBadge = (type) => el("span", { class: "rd-type", "data-type": type, text: type === "ReJSON-RL" ? "json" : type });

export function startPane(kalem, t, app) {
	let state = { connections: [], sessions: {} };
	let editing = null;
	let notice = "";
	const open = new Set();
	/** id → { pattern, type, keys, cursor, total, loading, error, databases, folders:Set, creating } */
	const views = new Map();
	const asking = new Map();

	const view = (id) => {
		if (!views.has(id)) views.set(id, { pattern: "", type: "", keys: [], cursor: "0", total: null, loading: false, error: "", databases: null, folders: new Set(), creating: null, db: undefined, latest: 0 });
		return views.get(id);
	};

	/** Keys as they are now: one that is gone leaves the tree, a new one joins it unless a filter is on. */
	function patch(message) {
		const v = views.get(message.id);
		if (!open.has(message.id) || !v || v.db !== message.db) return;
		for (const each of message.keys) {
			const at = v.keys.findIndex((known) => known.key === each.key);
			if (each.type === "none") {
				if (at === -1) continue;
				v.keys = v.keys.filter((known) => known.key !== each.key);
				if (v.total !== null) v.total--;
			} else if (at !== -1) v.keys = v.keys.with(at, each);
			else if (v.pattern.trim() === "" && (v.type === "" || v.type === each.type)) {
				v.keys = [...v.keys, each].sort((a, b) => a.key.localeCompare(b.key));
				if (v.total !== null) v.total = Math.max(v.keys.length, v.cursor === "0" ? v.keys.length : v.total);
			}
		}
		render();
	}

	kalem.onMessage((message) => {
		if (message.type === "keys") patch(message);
		if (message.type === "changed" && open.has(message.id)) void load(message.id, true);
		if (message.type !== "state") return;
		state = message;
		for (const id of [...open]) if (!state.sessions[id]) open.delete(id);
		render();
		for (const id of open) if (view(id).db !== undefined && view(id).db !== state.sessions[id].db) void load(id, true);
	});

	async function call(name, input) {
		try {
			return await kalem.call(name, input);
		} catch (error) {
			notice = error.message;
			render();
			throw error;
		}
	}

	async function toggle(connection) {
		if (open.has(connection.id)) {
			open.delete(connection.id);
			render();
			return;
		}
		await connect(connection);
	}

	async function connect(connection, password) {
		const v = view(connection.id);
		v.loading = true;
		v.error = "";
		notice = "";
		render();
		try {
			await kalem.call("connect", { id: connection.id, password });
			asking.delete(connection.id);
			open.add(connection.id);
			v.databases = await kalem.call("databases", { id: connection.id }).catch(() => null);
			await load(connection.id, true);
		} catch (error) {
			v.loading = false;
			if (AUTH.test(error.message)) asking.set(connection.id, error.message);
			else v.error = error.message;
			render();
			if (asking.has(connection.id)) app.querySelector(`[data-connection="${connection.id}"] .x-ask input`)?.focus();
		}
	}

	async function load(id, fresh) {
		const v = view(id);
		const mine = ++v.latest;
		v.loading = true;
		v.error = "";
		if (fresh) {
			v.db = state.sessions[id]?.db ?? v.db;
			v.keys = [];
			v.cursor = "0";
		}
		render();
		try {
			const pattern = v.pattern.trim() === "" ? "*" : /[*?[]/.test(v.pattern) ? v.pattern.trim() : `*${v.pattern.trim()}*`;
			const result = await kalem.call("scan", { id, db: v.db, pattern, cursor: v.cursor, type: v.type });
			if (mine !== v.latest) return;
			const seen = new Set(v.keys.map((each) => each.key));
			v.keys = [...v.keys, ...result.keys.filter((each) => !seen.has(each.key))].sort((a, b) => a.key.localeCompare(b.key));
			v.cursor = result.cursor;
			v.total = result.total;
		} catch (error) {
			if (mine !== v.latest) return;
			v.error = error.message;
		}
		v.loading = false;
		render();
	}

	const fields = () => [
		{ key: "name", label: t("Connection name"), placeholder: "cache-prod" },
		{ key: "host", label: t("Host"), placeholder: "localhost" },
		{ key: "port", label: t("Port"), type: "number", wide: false },
		{ key: "db", label: t("Database"), type: "number", wide: false },
		{ key: "user", label: t("User (Redis 6 ACL, optional)") },
		{ key: "password", label: t("Password"), type: "password" },
		{ key: "savePassword", label: t("Save the password"), type: "check" },
		{ key: "tls", label: t("TLS"), type: "check" },
		{ key: "trustAll", label: t("Trust any certificate (self-signed)"), type: "check", show: (values) => values.tls },
		{ key: "readOnly", label: t("Read-only: commands that change data are refused"), type: "check" },
		{ key: "separator", label: t("Group keys by"), placeholder: ":", wide: false },
	];

	function form() {
		const values = editing.id ? { ...state.connections.find((each) => each.id === editing.id) } : { host: "localhost", port: 6379, db: 0, separator: ":" };
		return connectionForm({
			t,
			title: editing.id ? t("Edit connection") : t("New Redis connection"),
			fields: fields(),
			values,
			onTest: async (input) => {
				const info = await kalem.call("test", input);
				return t("Connected: {0}", `Redis ${info.redis_version ?? info.valkey_version ?? "?"}${info.redis_mode ? ` (${info.redis_mode})` : ""}`);
			},
			onSave: async (input) => {
				const id = await kalem.call("save", { ...input, id: editing.id });
				editing = null;
				render();
				return id;
			},
			onConnect: (id) => {
				void connect(state.connections.find((each) => each.id === id));
			},
			onCancel: () => {
				editing = null;
				render();
			},
		});
	}

	function groups(keys, separator) {
		const root = { folders: new Map(), keys: [], count: 0 };
		for (const each of keys) {
			const parts = separator ? each.key.split(separator) : [each.key];
			let node = root;
			node.count++;
			for (let i = 0; i < parts.length - 1; i++) {
				const name = parts.slice(0, i + 1).join(separator);
				if (!node.folders.has(name)) node.folders.set(name, { label: parts[i], folders: new Map(), keys: [], count: 0 });
				node = node.folders.get(name);
				node.count++;
			}
			node.keys.push({ ...each, label: parts.at(-1) || each.key });
		}
		return root;
	}

	function keyRows(connection, node, depth, out) {
		const v = view(connection.id);
		for (const [path, folder] of node.folders) {
			const isOpen = v.folders.has(path) || v.pattern.trim() !== "";
			out.push(
				el(
					"div",
					{
						class: "x-row rd-folder",
						role: "treeitem",
						"aria-expanded": String(isOpen),
						style: `--depth:${depth}`,
						onclick: () => {
							if (v.folders.has(path)) v.folders.delete(path);
							else v.folders.add(path);
							render();
						},
					},
					[el("span", { class: `x-twisty${isOpen ? " open" : ""}` }, [icon("chevron")]), icon("folder"), el("span", { class: "x-name", text: folder.label }), el("span", { class: "x-meta", text: String(folder.count) })],
				),
			);
			if (isOpen) keyRows(connection, folder, depth + 1, out);
		}
		for (const each of node.keys)
			out.push(
				el(
					"div",
					{
						class: "x-row rd-key",
						role: "treeitem",
						tabindex: "0",
						"data-key": each.key,
						title: each.key,
						style: `--depth:${depth}`,
						onclick: () => kalem.call("openKey", { id: connection.id, db: v.db, key: each.key }),
						onkeydown: (event) => {
							if (event.key === "Enter") kalem.call("openKey", { id: connection.id, db: v.db, key: each.key });
						},
					},
					[el("span", { class: "x-twisty" }), typeBadge(each.type), el("span", { class: "x-name", text: each.label }), each.ttl >= 0 ? el("span", { class: "x-meta", title: t("Time to live"), text: ttlText(each.ttl) }) : null],
				),
			);
		return out;
	}

	function creator(connection) {
		const v = view(connection.id);
		const values = { key: "", type: "string", value: "", field: "", score: "0", ttl: "" };
		const input = (key, label, extra = {}) => el("input", { class: "k-input k-mono", "aria-label": label, placeholder: label, oninput: (event) => (values[key] = event.target.value), ...extra });
		const body = el("div", { class: "rd-create-fields" });
		const drawFields = () => {
			const type = values.type;
			mount(body,
				type === "hash" || type === "stream" ? input("field", t("Field")) : null,
				type === "zset" ? input("score", t("Score"), { value: "0" }) : null,
				input("value", type === "set" || type === "zset" ? t("Member") : t("Value")),
			);
		};
		drawFields();
		const taken = el("div", { class: "k-notice error x-notice", role: "alert", hidden: true });
		const create = async () => {
			const key = values.key.trim();
			if (key === "") return;
			const [exists] = await call("write", { id: connection.id, db: v.db, commands: [["EXISTS", key]] });
			taken.hidden = Number(exists) === 0;
			taken.textContent = t("There is already a key named {0}.", key);
			if (!taken.hidden) return;
			const commands = {
				string: [["SET", key, values.value, "NX"]],
				hash: [["HSET", key, values.field, values.value]],
				list: [["RPUSH", key, values.value]],
				set: [["SADD", key, values.value]],
				zset: [["ZADD", key, values.score || "0", values.value]],
				stream: [["XADD", key, "*", values.field || "value", values.value]],
			}[values.type];
			if (Number(values.ttl) > 0) commands.push(["EXPIRE", key, String(Math.round(Number(values.ttl)))]);
			await call("write", { id: connection.id, db: v.db, commands });
			v.creating = null;
			await load(connection.id, true);
			await kalem.call("openKey", { id: connection.id, db: v.db, key });
		};
		return el("div", { class: "rd-create", style: "--depth:1" }, [
			input("key", t("Key name")),
			el("select", { class: "k-select", "aria-label": t("Type"), onchange: (event) => ((values.type = event.target.value), drawFields()) }, TYPES.map((type) => el("option", { value: type, text: type }))),
			body,
			input("ttl", t("TTL in seconds (optional)"), { type: "number", min: "0" }),
			taken,
			el("div", { class: "x-inline" }, [button(t("Create"), create, "primary small"), button(t("Cancel"), () => ((v.creating = null), render()), "ghost small")]),
		]);
	}

	function connectionRows(connection) {
		const session = state.sessions[connection.id];
		const isOpen = open.has(connection.id) && session;
		const v = view(connection.id);
		const rows = [
			el(
				"div",
				{
					class: "x-row rd-connection",
					role: "treeitem",
					"aria-expanded": String(Boolean(isOpen)),
					"data-connection": connection.id,
					"data-connected": String(Boolean(session)),
					tabindex: "0",
					onclick: (event) => {
						if (!event.target.closest(".x-actions")) toggle(connection);
					},
				},
				[
					el("span", { class: `x-twisty${isOpen ? " open" : ""}` }, [icon("chevron")]),
					el("span", { class: "x-color", "data-on": String(Boolean(session)) }),
					el("span", { class: "x-name", text: connection.name }),
					connection.readOnly ? el("span", { class: "k-badge warn", text: t("read-only") }) : null,
					el("span", { class: "x-meta", text: session ? `db${session.db}` : `${connection.host}:${connection.port}` }),
					el("span", { class: "x-actions" }, [
						iconButton("terminal", t("Open a console"), () => kalem.call("openConsole", { id: connection.id })),
						session ? iconButton("unplug", t("Disconnect"), () => call("disconnect", { id: connection.id })) : null,
						iconButton("edit", t("Edit"), () => {
							editing = { id: connection.id };
							render();
						}),
						confirmButton("trash", t("Remove"), t("Remove?"), () => call("remove", { id: connection.id })),
					]),
				],
			),
		];
		const ask = asking.get(connection.id);
		if (ask !== undefined) {
			const password = el("input", { class: "k-input", type: "password", placeholder: t("Password"), "aria-label": t("Password"), onkeydown: (event) => event.key === "Enter" && connect(connection, password.value) });
			rows.push(el("div", { class: "x-error-row", text: ask }), el("div", { class: "x-ask" }, [password, button(t("Connect"), () => connect(connection, password.value), "primary small")]));
		}
		if (v.error && !isOpen) rows.push(el("div", { class: "x-error-row", text: v.error }));
		if (v.loading && !isOpen) rows.push(el("div", { class: "x-progress" }, [el("span", { class: "k-spinner" }), el("span", { text: t("Connecting…") })]));
		if (!isOpen) return rows;

		const count = v.databases?.count ?? 16;
		const filter = el("input", {
			class: "k-input rd-filter",
			type: "search",
			placeholder: t("Filter keys (user:* or text)"),
			"aria-label": t("Filter keys"),
			value: v.pattern,
			oninput: (event) => (v.pattern = event.target.value),
			onkeydown: (event) => {
				if (event.key === "Enter") load(connection.id, true);
			},
		});
		rows.push(
			el("div", { class: "rd-controls" }, [
				el(
					"select",
					{
						class: "k-select rd-db",
						"aria-label": t("Database"),
						onchange: async (event) => {
							await call("select", { id: connection.id, db: Number(event.target.value) });
						},
					},
					Array.from({ length: count }, (_, index) =>
						el("option", { value: String(index), selected: index === session.db, text: `db${index}${v.databases?.sizes?.[index] ? ` (${v.databases.sizes[index]})` : ""}` }),
					),
				),
				filter,
				el(
					"select",
					{ class: "k-select rd-type-filter", "aria-label": t("Type"), onchange: (event) => ((v.type = event.target.value), load(connection.id, true)) },
					[el("option", { value: "", text: t("All types") }), ...TYPES.map((type) => el("option", { value: type, selected: v.type === type, text: type }))],
				),
				iconButton("search", t("Search"), () => load(connection.id, true)),
				connection.readOnly ? null : iconButton("plus", t("New key"), () => ((v.creating = v.creating ? null : {}), render())),
			]),
		);
		if (v.creating) rows.push((v.creating.form ??= creator(connection)));
		if (v.error) rows.push(el("div", { class: "x-error-row", text: v.error }));
		const keys = keyRows(connection, groups(v.keys, connection.separator), 1, []);
		rows.push(...keys);
		if (!v.loading && v.keys.length === 0 && !v.error) rows.push(el("div", { class: "x-empty-small rd-indent", text: t("No keys") }));
		rows.push(
			el("div", { class: "rd-footer" }, [
				v.loading ? el("span", { class: "k-spinner" }) : null,
				el("span", { class: "k-muted k-small", text: v.total === null ? t("{0} keys", v.keys.length) : t("{0} of {1} keys", v.keys.length, v.total) }),
				v.cursor !== "0" && !v.loading ? button(t("Load more"), () => load(connection.id, false), "ghost small") : null,
			]),
		);
		return rows;
	}

	function render() {
		if (held(render)) return;
		const focused = document.activeElement;
		const focusKey = focused?.classList?.contains("rd-filter") ? focused.closest("[data-for]")?.dataset.for : null;
		const body = editing
			? (editing.form ??= form())
			: state.connections.length === 0
				? el("div", { class: "k-empty" }, [
						el("div", { class: "k-empty-icon" }, [icon("database")]),
						el("strong", { text: t("Connect to Redis") }),
						el("p", { text: t("Browse keys by their prefix, see and change values of any type, and type commands in a console beside your documents.") }),
						button(t("New connection"), () => ((editing = {}), render()), "primary", "plus"),
					])
				: el(
						"div",
						{ class: "x-tree", role: "tree", "aria-label": t("Redis connections") },
						state.connections.map((connection) => el("div", { class: "rd-connection-block", "data-for": connection.id }, connectionRows(connection))),
					);
		mount(app,
			el("div", { class: "k-toolbar x-toolbar" }, [
				button(t("New connection"), () => ((editing = {}), render()), "small ghost", "plus"),
			]),
			notice ? el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("span", { text: notice }), iconButton("close", t("Close"), () => ((notice = ""), render()))]) : null,
			el("div", { class: "x-scroll" }, [body]),
		);
		if (focusKey) {
			const input = app.querySelector(`[data-for="${focusKey}"] .rd-filter`);
			input?.focus();
			input?.setSelectionRange(input.value.length, input.value.length);
		}
	}

	kalem.call("state").then((first) => {
		state = first;
		render();
	});
	render();
}
