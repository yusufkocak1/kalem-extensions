import { mavenJar, normalizeConnection, parseProperties, TYPES, typeOf, urlOf } from "./drivers.js";
import { translator } from "./i18n.js";
import { javaCommand, javaMajor, javaProperties, ownFile, startHelper } from "./java.js";
import { isReadOnly, splitStatements } from "./sql.js";

const HISTORY = 200;
const TOOL_ROWS = 200;
const TOOL_CELL = 300;
const LOST =
	/closed|broken pipe|connection reset|I\/O error|Communications link failure|No more data to read from socket|connection (?:is |was )?(?:lost|aborted|dropped|terminated)|terminating connection|ORA-(?:03113|03114|03135|02396|01012)|Not connected\./i;

const isLost = (error) => String(error?.sqlState ?? "").startsWith("08") || LOST.test(String(error?.message ?? ""));

export async function activate(kalem) {
	const t = translator(kalem.language);
	const sep = kalem.platform === "win32" ? "\\" : "/";
	const join = (...parts) => parts.map((part, index) => (index === 0 ? part.replace(/[\\/]+$/, "") : part)).join(sep);

	let connections = ((await kalem.storage.get("connections")) ?? []).map(normalizeConnection);
	let favorites = (await kalem.storage.get("favorites")) ?? [];
	/** id → { info, autoCommit, busy } */
	const sessions = new Map();
	/** Passwords typed in this session, not saved. */
	const typed = new Map();
	let helper = null;
	let starting = null;
	let home = null;
	let nextCommand = 0;
	let nextQuery = 0;
	const waiting = new Map();
	const running = new Map();

	const push = () => kalem.ui.post({ type: "state", ...snapshot() });
	const snapshot = () => ({
		connections: connections.map((each) => ({
			...each,
			password: each.savePassword ? each.password : "",
			effectiveUrl: urlOf(each),
			hasPassword: each.savePassword || each.user === "" || typed.has(each.id),
		})),
		sessions: Object.fromEntries(sessions),
		types: TYPES,
		favorites,
	});

	async function saveAll() {
		await kalem.storage.set("connections", connections);
		await push();
	}

	const connectionOf = (key) => {
		const wanted = String(key ?? "").trim();
		const found =
			wanted === ""
				? connections.length === 1
					? connections[0]
					: undefined
				: connections.find((each) => each.id === wanted || each.name.toLowerCase() === wanted.toLowerCase());
		if (found === undefined)
			throw new Error(
				wanted === ""
					? t("Name the connection: {0}.", connections.map((each) => each.name).join(", ") || t("there is none yet"))
					: t("No connection is called {0}.", wanted),
			);
		return found;
	};

	async function ensureHelper() {
		if (helper !== null) return helper;
		if (starting !== null) return starting;
		starting = (async () => {
			const java = javaCommand(await kalem.settings.get("java"), kalem.platform);
			let properties;
			try {
				properties = await javaProperties(kalem, java);
			} catch (error) {
				throw new Error(t("Java was not found ({0}). The Database extension needs Java 17 or later: set it in the extension's settings, or put java on the PATH.", error.message.split("\n")[0]));
			}
			if (javaMajor(properties) < 17)
				throw new Error(t("The Database extension needs Java 17 or later; {0} is {1}.", java, properties["java.version"] ?? "?"));
			home = join(properties["user.home"], ".kalem");
			const dir = join(home, "database");
			await kalem.fs.mkdir(dir);
			const file = join(dir, "JdbcBridge.java");
			const text = await ownFile("JdbcBridge.java");
			await kalem.fs.writeText(file, text);
			const started = await startHelper(kalem, {
				java,
				source: file,
				text,
				onMessage: (message) => {
					if (message.event === "log") {
						kalem.log(message.message);
						return;
					}
					const wait = waiting.get(message.id);
					if (wait === undefined) return;
					waiting.delete(message.id);
					if (message.ok) wait.resolve(message.result);
					else wait.reject(Object.assign(new Error(message.error), { sqlState: message.sqlState }));
				},
				onLog: (text) => kalem.log(text),
				onExit: (message) => {
					helper = null;
					for (const wait of waiting.values()) wait.reject(new Error(t("The Java helper stopped: {0}", message)));
					waiting.clear();
					sessions.clear();
					void push();
				},
			});
			helper = started;
			return started;
		})();
		try {
			return await starting;
		} finally {
			starting = null;
		}
	}

	async function command(op, input) {
		const bridge = await ensureHelper();
		const id = ++nextCommand;
		const result = new Promise((resolve, reject) => waiting.set(id, { resolve, reject }));
		await bridge.send({ id, op, ...input });
		return result;
	}

	async function driverJars(connection) {
		if (connection.jars.length > 0) return connection.jars;
		if (connection.maven === "") throw new Error(t("Choose the driver: its Maven coordinates or its jar files."));
		await ensureHelper();
		const repository = String((await kalem.settings.get("mavenRepository")) || "https://repo1.maven.org/maven2");
		const jar = mavenJar(connection.maven, repository);
		const setting = String((await kalem.settings.get("driversFolder")) ?? "").trim();
		const folder =
			setting === "" || setting === "~/.kalem/jdbc-drivers"
				? join(home, "jdbc-drivers")
				: setting.replace(/^~(?=[\\/])/, home.replace(/[\\/]\.kalem$/, ""));
		const file = join(folder, jar.file);
		if (!(await kalem.fs.exists(file))) {
			await kalem.ui.post({ type: "progress", connection: connection.id, text: t("Downloading the driver {0}…", jar.file) });
			try {
				await command("download", { url: jar.url, sha1: jar.sha1, file });
			} catch (error) {
				throw new Error(t("The driver could not be downloaded from {0}: {1}. Set a Maven repository you can reach in the extension's settings, or choose its jar file.", jar.url, error.message));
			}
		}
		return [file];
	}

	async function open(connection, password, cid = connection.id) {
		const jars = await driverJars(connection);
		const url = urlOf(connection);
		if (url === "") throw new Error(t("Give the connection's JDBC URL."));
		await kalem.ui.post({ type: "progress", connection: connection.id, text: t("Connecting…") });
		return command("connect", {
			cid,
			url,
			user: connection.user,
			password: password ?? (connection.savePassword ? connection.password : (typed.get(connection.id) ?? "")),
			jars,
			driverClass: connection.driverClass,
			readOnly: connection.readOnly,
			autoCommit: connection.autoCommit,
			properties: parseProperties(connection.properties),
		});
	}

	async function connect(id, password) {
		const connection = connectionOf(id);
		if (typeof password === "string") typed.set(connection.id, password);
		try {
			const info = await open(connection, typeof password === "string" ? password : undefined);
			sessions.set(connection.id, { info, autoCommit: connection.autoCommit });
			return info;
		} finally {
			await push();
		}
	}

	async function ensureConnected(connection) {
		if (sessions.has(connection.id)) return;
		if (!connection.savePassword && connection.user !== "" && !typed.has(connection.id))
			throw Object.assign(new Error(t("Connect to {0} first: its password is not saved.", connection.name)), { needsPassword: true });
		await connect(connection.id);
	}

	/** Runs `work` on the connection; when the server dropped it, connects again and, if `retry`, runs it once more. */
	async function onConnection(connection, work, retry) {
		await ensureConnected(connection);
		try {
			return await work();
		} catch (error) {
			if (!isLost(error)) throw error;
			const pending = sessions.get(connection.id)?.pending === true;
			await command("close", { cid: connection.id }).catch(() => {});
			sessions.delete(connection.id);
			await push();
			if (!retry || pending || error.sqlState === "08007") throw error;
			kalem.log(`${connection.name}: the connection was dropped, connecting again`);
			await ensureConnected(connection);
			return work();
		}
	}

	async function runSql(connection, sql, { maxRows = 500, timeout = 0, origin = "console" } = {}) {
		if (connection.readOnly && !isReadOnly(sql))
			throw new Error(t("{0} is read-only: only statements that read can run on it.", connection.name));
		const qid = `q${++nextQuery}`;
		running.set(connection.id, qid);
		const started = Date.now();
		try {
			const result = await onConnection(
				connection,
				() => command("query", { cid: connection.id, qid, sql, maxRows, timeout }),
				isReadOnly(sql),
			);
			const session = sessions.get(connection.id);
			if (session) session.autoCommit = result.autoCommit;
			if (!result.autoCommit && !isReadOnly(sql) && session) session.pending = true;
			await remember(connection, sql, true, Date.now() - started, origin);
			return result;
		} catch (error) {
			await remember(connection, sql, false, Date.now() - started, origin);
			throw error;
		} finally {
			if (running.get(connection.id) === qid) running.delete(connection.id);
		}
	}

	async function remember(connection, sql, ok, ms, origin) {
		const history = (await kalem.storage.get("history")) ?? [];
		history.push({ connection: connection.id, sql: sql.slice(0, 4000), ok, ms, at: new Date().toISOString(), origin });
		await kalem.storage.set("history", history.slice(-HISTORY));
	}

	const ui = (name, handler) => kalem.ui.handle(name, handler);
	await ui("state", () => snapshot());
	await ui("saveConnection", async (raw) => {
		const before = connections.find((each) => each.id === raw?.id);
		const connection = normalizeConnection({ ...raw, password: raw?.savePassword ? (raw.password ?? before?.password ?? "") : "" });
		if (!raw?.savePassword && raw?.password) typed.set(connection.id, raw.password);
		connections = before ? connections.map((each) => (each.id === connection.id ? connection : each)) : [...connections, connection];
		if (before && sessions.has(connection.id)) {
			await command("close", { cid: connection.id }).catch(() => {});
			sessions.delete(connection.id);
		}
		await saveAll();
		return connection;
	});
	await ui("deleteConnection", async (id) => {
		if (sessions.has(id)) await command("close", { cid: id }).catch(() => {});
		sessions.delete(id);
		typed.delete(id);
		connections = connections.filter((each) => each.id !== id);
		favorites = favorites.filter((each) => each.connection !== id);
		await kalem.storage.set("favorites", favorites);
		await kalem.storage.remove(`console:${id}`);
		await kalem.ui.closeEditor(id).catch(() => {});
		await saveAll();
	});
	await ui("test", async (raw) => {
		const connection = normalizeConnection({ ...raw, savePassword: true, password: raw?.password ?? (connections.find((each) => each.id === raw?.id)?.password ?? typed.get(raw?.id) ?? "") });
		const cid = `test-${Date.now()}`;
		try {
			return await open(connection, connection.password, cid);
		} finally {
			await command("close", { cid }).catch(() => {});
		}
	});
	await ui("connect", ({ id, password }) => connect(id, password));
	await ui("disconnect", async (id) => {
		if (sessions.has(id)) await command("close", { cid: id }).catch(() => {});
		sessions.delete(id);
		await push();
	});
	await ui("meta", async ({ id, kind, catalog, schema, table }) => {
		const connection = connectionOf(id);
		return onConnection(
			connection,
			() => command("meta", { cid: connection.id, kind, catalog: catalog ?? null, schema: schema ?? null, table: table ?? null }),
			true,
		);
	});
	await ui("query", ({ id, sql, maxRows }) => runSql(connectionOf(id), String(sql ?? ""), { maxRows: Number(maxRows) || 500 }));
	await ui("cancel", async (id) => {
		const qid = running.get(id);
		if (qid) await command("cancel", { qid });
	});
	await ui("transaction", async ({ id, action }) => {
		const connection = connectionOf(id);
		await ensureConnected(connection);
		const session = sessions.get(connection.id);
		if (action === "autoCommit" || action === "manual") {
			await command("autoCommit", { cid: connection.id, value: action === "autoCommit" });
			session.autoCommit = action === "autoCommit";
			session.pending = false;
		} else {
			await command(action === "commit" ? "commit" : "rollback", { cid: connection.id });
			session.pending = false;
		}
		await push();
		return session;
	});
	await ui("openConsole", async ({ id, sql, run }) => {
		const connection = connectionOf(id);
		await kalem.ui.openEditor("console", {
			key: connection.id,
			title: connection.name,
			tooltip: `${typeOf(connection.type).name} · ${urlOf(connection)}`,
			data: { connection: connection.id, sql: sql ?? null, run: run === true, at: Date.now() },
		});
	});
	await ui("loadConsole", async (id) => (await kalem.storage.get(`console:${id}`)) ?? "");
	await ui("saveConsole", async ({ id, text }) => kalem.storage.set(`console:${id}`, String(text ?? "").slice(0, 1_000_000)));
	await ui("history", async (id) => ((await kalem.storage.get("history")) ?? []).filter((each) => !id || each.connection === id).reverse());
	await ui("toggleFavorite", async (raw) => {
		const favorite = {
			connection: String(raw?.connection ?? ""),
			catalog: raw?.catalog ?? null,
			schema: raw?.schema ?? null,
			isCatalog: Boolean(raw?.isCatalog),
			table: String(raw?.table ?? ""),
			view: Boolean(raw?.view),
		};
		if (favorite.connection === "" || favorite.table === "") throw new Error("A favorite needs its connection and table.");
		const same = (each) =>
			each.connection === favorite.connection && each.catalog === favorite.catalog && each.schema === favorite.schema && each.table === favorite.table;
		favorites = favorites.some(same) ? favorites.filter((each) => !same(each)) : [...favorites, favorite];
		await kalem.storage.set("favorites", favorites);
		await push();
		return favorites;
	});
	await ui("pickJar", () => kalem.ui.pickPath({ title: t("Choose a JDBC driver (.jar)") }));
	await ui("pickFile", () => kalem.ui.pickPath({ title: t("Choose the database file") }));

	await kalem.commands.register("open", () => kalem.ui.showPane("databases"));
	await kalem.commands.register("console", async () => {
		await kalem.ui.showPane("databases");
		const first = connections[0];
		if (first)
			await kalem.ui.openEditor("console", {
				key: first.id,
				title: first.name,
				data: { connection: first.id, sql: null, run: false, at: Date.now() },
			});
	});

	// --- The assistant's tools ------------------------------------------------------------

	const cellText = (value) => {
		if (value === null || value === undefined) return "NULL";
		if (typeof value === "object" && "n" in value) return value.n;
		if (typeof value === "object" && "hex" in value) return `0x${value.hex}${value.bytes > 64 ? "…" : ""}`;
		const text = String(value).replace(/\s+/g, " ");
		return text.length > TOOL_CELL ? `${text.slice(0, TOOL_CELL)}…` : text;
	};
	const describeResults = (result) =>
		result.results
			.map((each) => {
				if ("updateCount" in each) return `${each.updateCount} rows affected.`;
				const head = each.columns.map((column) => column.name);
				const lines = [head.join(" | "), head.map(() => "---").join(" | "), ...each.rows.map((row) => row.map(cellText).join(" | "))];
				return `${each.rows.length}${each.truncated ? "+" : ""} rows${each.truncated ? " (more not shown)" : ""}:\n${lines.join("\n")}`;
			})
			.join("\n\n") + (result.warnings?.length ? `\nWarnings: ${result.warnings.join("; ")}` : "");

	await kalem.assistant.registerTool(
		{
			name: "db_connections",
			description: "The database connections set up in Kalem's Database pane: their type, JDBC URL, user, whether they are read-only and connected.",
			parameters: { type: "object", properties: {}, required: [] },
		},
		async () => {
			if (connections.length === 0) return "No database connection is set up.";
			return connections
				.map((each) => {
					const session = sessions.get(each.id);
					return `- ${each.name} (${typeOf(each.type).name}): ${urlOf(each)}${each.user ? `, user ${each.user}` : ""}${each.readOnly ? ", read-only" : ""}, ${session ? `connected to ${session.info.product} ${session.info.version}` : "not connected"}`;
				})
				.join("\n");
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "db_schema",
			description:
				"A database's structure: without a table, its schemas and the tables and views of one schema (the connection's own by default); with a table, its columns (type, nullable, primary key, default, comment).",
			parameters: {
				type: "object",
				properties: {
					connection: { type: "string", description: "The connection's name (may be left out when there is only one)" },
					schema: { type: "string" },
					table: { type: "string" },
				},
				required: [],
			},
		},
		async (input) => {
			const connection = connectionOf(input?.connection);
			await ensureConnected(connection);
			const info = sessions.get(connection.id)?.info ?? {};
			const schema = input?.schema ?? info.schema ?? null;
			const catalog = info.catalog ?? null;
			if (input?.table) {
				const columns = await command("meta", { cid: connection.id, kind: "columns", catalog, schema, table: input.table });
				if (columns.length === 0) return `No table ${input.table} in ${schema ?? "the default schema"} (names may be case sensitive).`;
				return columns
					.map(
						(column) =>
							`${column.name} ${column.type}${column.size ? `(${column.size})` : ""}${column.key ? " PRIMARY KEY" : ""}${column.nullable === false ? " NOT NULL" : ""}${column.default ? ` DEFAULT ${column.default}` : ""}${column.remarks ? ` -- ${column.remarks}` : ""}`,
					)
					.join("\n");
			}
			const schemas = await command("meta", { cid: connection.id, kind: "schemas" });
			const tables = await command("meta", { cid: connection.id, kind: "tables", catalog, schema });
			return [
				`${info.product ?? ""} ${info.version ?? ""}`.trim(),
				`Schemas: ${schemas.map((each) => each.name).join(", ") || "(none)"}`,
				`Tables and views in ${schema ?? "the default schema"}:`,
				...tables.map((each) => `- ${each.name} (${String(each.type ?? "").toLowerCase()})${each.remarks ? `: ${each.remarks}` : ""}`),
			].join("\n");
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "db_query",
			description: `Runs statements that only read (SELECT, WITH … SELECT, SHOW, DESCRIBE, EXPLAIN) on a database connection and returns the rows, at most ${TOOL_ROWS}. Statements that change anything are refused here.`,
			parameters: {
				type: "object",
				properties: {
					connection: { type: "string", description: "The connection's name (may be left out when there is only one)" },
					sql: { type: "string" },
					maxRows: { type: "number" },
				},
				required: ["sql"],
			},
		},
		async (input) => {
			const connection = connectionOf(input?.connection);
			const statements = splitStatements(String(input?.sql ?? ""));
			if (statements.length === 0) throw new Error("Give a statement.");
			const writing = statements.find((each) => !isReadOnly(each.text));
			if (writing) throw new Error(`Only statements that read run with db_query; this one changes data: ${writing.text.slice(0, 200)}. Use db_execute, which the user approves.`);
			const out = [];
			for (const statement of statements) {
				const result = await runSql(connection, statement.text, { maxRows: Math.min(TOOL_ROWS, Number(input?.maxRows) || 50), timeout: 60, origin: "assistant" });
				out.push(describeResults(result));
			}
			return out.join("\n\n");
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "db_execute",
			description:
				"Runs a statement that changes a database (INSERT, UPDATE, DELETE, DDL…) on a connection that is not read-only. The user approves each call. Without auto-commit the change waits for a commit in the console.",
			parameters: {
				type: "object",
				properties: {
					connection: { type: "string" },
					sql: { type: "string" },
				},
				required: ["sql"],
			},
			writes: true,
		},
		async (input) => {
			const connection = connectionOf(input?.connection);
			const statements = splitStatements(String(input?.sql ?? ""));
			if (statements.length === 0) throw new Error("Give a statement.");
			const out = [];
			for (const statement of statements) {
				const result = await runSql(connection, statement.text, { maxRows: 50, timeout: 300, origin: "assistant" });
				out.push(describeResults(result));
			}
			const session = sessions.get(connection.id);
			if (session && !session.autoCommit) out.push("Not committed yet: the user commits or rolls back in the console.");
			await push();
			return out.join("\n\n");
		},
	);
}
