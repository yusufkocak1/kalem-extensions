import { translator } from "./i18n.js";
import { javaCommand, javaMajor, javaProperties, ownFile, startHelper } from "./java.js";
import {
	answer,
	METHODS,
	normalizeRoute,
	normalizeServer,
	parseStore,
	routeFromEntry,
	routesFromOpenApi,
	STORE_VERSION,
} from "./mock-core.js";

const MAX_LOG = 500;
const TOOL_BODY = 4000;

export async function activate(kalem) {
	const t = translator(kalem.language);
	const sep = kalem.platform === "win32" ? "\\" : "/";
	const join = (...parts) => parts.map((part, index) => (index === 0 ? part.replace(/[\\/]+$/, "") : part)).join(sep);

	let folder = null;
	let servers = [];
	/** The path of a mocks.json that cannot be read, or null. */
	let broken = null;
	/** id → { status: "starting" | "running" | "failed", port, error } */
	const running = new Map();
	const log = [];
	let nextEntry = 0;
	let helper = null;
	let starting = null;

	const storeFile = () => (folder === null ? null : join(folder, ".kalem", "mocks.json"));

	async function readStore() {
		const file = storeFile();
		if (file === null) return parseStore(JSON.stringify((await kalem.storage.get("store")) ?? {})).servers;
		if (!(await kalem.fs.exists(file))) return [];
		const text = await kalem.fs.readText(file);
		try {
			return parseStore(text).servers;
		} catch {
			throw new Error(t("{0} is not valid JSON, perhaps after a merge. Nothing is written to it until it is put right.", file));
		}
	}

	async function load() {
		const folders = await kalem.workspace.folders();
		const before = folder;
		folder = folders[0] ?? null;
		broken = null;
		try {
			servers = await readStore();
		} catch {
			broken = storeFile();
			if (folder !== before) servers = [];
		}
	}

	async function save() {
		const store = { version: STORE_VERSION, servers };
		const file = storeFile();
		await readStore();
		broken = null;
		if (file === null) await kalem.storage.set("store", store);
		else await kalem.fs.writeText(file, `${JSON.stringify(store, null, "\t")}\n`);
		await push();
	}

	const serverOf = (key) => {
		const wanted = String(key ?? "");
		const found =
			wanted === ""
				? servers[0]
				: servers.find((each) => each.id === wanted || each.name.toLowerCase() === wanted.toLowerCase());
		if (found === undefined) throw new Error(wanted === "" ? t("There is no mock server yet.") : t("No mock server is called {0}.", wanted));
		return found;
	};

	const urlOf = (server) => {
		const state = running.get(server.id);
		const port = state?.status === "running" ? state.port : server.port;
		return `http://${server.host === "0.0.0.0" ? "localhost" : "127.0.0.1"}:${port}`;
	};

	const snapshot = () => ({
		folder,
		servers,
		broken,
		running: Object.fromEntries(running),
		methods: METHODS,
	});

	async function push() {
		await kalem.ui.post({ type: "state", ...snapshot() });
		await refreshStatus();
	}

	async function refreshStatus() {
		const up = servers.filter((each) => running.get(each.id)?.status === "running");
		await kalem.ui.setStatusItem(
			"mock",
			up.length === 0
				? null
				: {
						text: `◉ Mock ${up.map((each) => `:${running.get(each.id).port}`).join(" ")}`,
						tooltip: up.map((each) => `${each.name}: ${urlOf(each)}`).join("\n"),
						command: "open",
					},
		);
	}

	async function ensureHelper() {
		if (helper !== null) return helper;
		if (starting !== null) return starting;
		starting = (async () => {
			const java = javaCommand(await kalem.settings.get("java"), kalem.platform);
			let properties;
			try {
				properties = await javaProperties(kalem, java);
			} catch (error) {
				throw new Error(t("Java was not found ({0}). The Mock Server needs Java 17 or later: set it in the extension's settings, or put java on the PATH.", error.message.split("\n")[0]));
			}
			if (javaMajor(properties) < 17)
				throw new Error(t("The Mock Server needs Java 17 or later; {0} is {1}.", java, properties["java.version"] ?? "?"));
			const dir = join(properties["user.home"], ".kalem", "mock-server");
			await kalem.fs.mkdir(dir);
			const file = join(dir, "MockServer.java");
			const text = await ownFile("MockServer.java");
			await kalem.fs.writeText(file, text);
			const started = await startHelper(kalem, {
				java,
				source: file,
				text,
				onMessage: (message) => void onHelper(message),
				onLog: (text) => kalem.log(text),
				onExit: (message) => {
					helper = null;
					for (const [id, state] of running) {
						if (state.status !== "failed") running.set(id, { status: "failed", error: t("The Java helper stopped: {0}", message) });
					}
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

	const waiters = new Map();

	async function onHelper(message) {
		if (message.event === "started" || message.event === "failed" || message.event === "stopped") {
			if (message.event === "started") running.set(message.id, { status: "running", port: message.port });
			else if (message.event === "failed")
				running.set(message.id, { status: "failed", error: portProblem(message.message) });
			else running.delete(message.id);
			waiters.get(message.id)?.();
			waiters.delete(message.id);
			await push();
		} else if (message.event === "request") {
			await onRequest(message);
		} else if (message.event === "proxied") {
			const entry = log.find((each) => each.rid === message.rid);
			if (entry === undefined) return;
			entry.pending = false;
			entry.ms = Date.now() - entry.started + 0;
			entry.target = message.url;
			entry.error = message.error ?? null;
			entry.response = {
				status: message.status,
				headers: message.headers ?? {},
				body: message.body ?? "",
				base64: message.base64 === true,
				truncated: message.truncated ?? null,
			};
			await kalem.ui.post({ type: "entry", entry });
		} else if (message.event === "log") {
			kalem.log(message.message);
		}
	}

	const portProblem = (text) =>
		/already in use|BindException|Address in use/i.test(text) ? t("The port is in use: {0}", text) : text;

	async function onRequest(request) {
		const server = servers.find((each) => each.id === request.server);
		const reply =
			server === undefined
				? { op: "respond", status: 503, headers: {}, body: "", delayMs: 0, kind: "unmatched", route: null }
				: answer(server, request);
		const route = server?.routes.find((each) => each.id === reply.route);
		helper?.send(
			reply.op === "proxy"
				? { op: "proxy", rid: request.rid, target: reply.target, delayMs: reply.delayMs }
				: {
						op: "respond",
						rid: request.rid,
						status: reply.status,
						headers: reply.headers,
						body: reply.body,
						delayMs: reply.delayMs,
					},
		);
		const entry = {
			id: `e${++nextEntry}`,
			rid: request.rid,
			server: request.server,
			serverName: server?.name ?? "",
			time: new Date().toISOString(),
			started: Date.now(),
			method: request.method,
			path: request.path,
			query: request.query,
			headers: request.headers,
			body: request.body,
			base64: request.base64 === true,
			remote: request.remote,
			kind: reply.kind,
			route: reply.route,
			routeName: route ? route.name || `${route.method} ${route.path}` : "",
			pending: reply.op === "proxy",
			ms: reply.op === "proxy" ? null : reply.delayMs,
			response:
				reply.op === "proxy"
					? null
					: { status: reply.status, headers: reply.headers, body: reply.body, base64: false },
		};
		log.push(entry);
		if (log.length > MAX_LOG) log.splice(0, log.length - MAX_LOG);
		await kalem.ui.post({ type: "entry", entry });
	}

	async function start(id) {
		const server = serverOf(id);
		running.set(server.id, { status: "starting" });
		await push();
		let bridge;
		try {
			bridge = await ensureHelper();
		} catch (error) {
			running.set(server.id, { status: "failed", error: error.message });
			await push();
			throw error;
		}
		const done = new Promise((resolve) => waiters.set(server.id, resolve));
		await bridge.send({ op: "start", id: server.id, host: server.host, port: server.port });
		await done;
		const state = running.get(server.id);
		if (state?.status === "failed") throw new Error(state.error);
		return state;
	}

	async function stop(id) {
		const server = serverOf(id);
		if (helper === null || !running.has(server.id)) {
			running.delete(server.id);
			await push();
			return;
		}
		const done = new Promise((resolve) => waiters.set(server.id, resolve));
		await helper.send({ op: "stop", id: server.id });
		await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 3000))]);
		running.delete(server.id);
		await push();
	}

	async function restartIfRunning(server) {
		if (running.get(server.id)?.status === "running") {
			await stop(server.id);
			await start(server.id);
		}
	}

	async function saveServer(raw) {
		const server = normalizeServer(raw);
		const index = servers.findIndex((each) => each.id === server.id);
		const before = index === -1 ? null : servers[index];
		if (servers.some((each) => each.id !== server.id && each.port === server.port && server.port !== 0))
			throw new Error(t("Another mock server uses port {0}.", server.port));
		if (index === -1) servers = [...servers, server];
		else servers = servers.map((each) => (each.id === server.id ? { ...server, routes: each.routes } : each));
		await save();
		if (before !== null && (before.port !== server.port || before.host !== server.host))
			await restartIfRunning(server);
		return server;
	}

	async function saveRoute({ server: key, route: raw }) {
		const server = serverOf(key);
		const route = normalizeRoute(raw);
		const exists = server.routes.some((each) => each.id === route.id);
		server.routes = exists
			? server.routes.map((each) => (each.id === route.id ? route : each))
			: [...server.routes, route];
		await save();
		return route;
	}

	const ui = (name, handler) => kalem.ui.handle(name, handler);
	/** One that changes the mocks: refused before anything changes when their file cannot be read. */
	const change = (name, handler) =>
		ui(name, async (input) => {
			await readStore();
			return handler(input);
		});
	await ui("state", async () => {
		await load();
		return { ...snapshot(), log };
	});
	await change("saveServer", saveServer);
	await change("newServer", async () => {
		const used = new Set(servers.map((each) => each.port));
		let port = 8089;
		while (used.has(port)) port++;
		return saveServer({ name: servers.length === 0 ? "Mock" : `Mock ${servers.length + 1}`, port });
	});
	await change("deleteServer", async (id) => {
		await stop(id).catch(() => {});
		servers = servers.filter((each) => each.id !== id);
		await save();
	});
	await change("saveRoute", saveRoute);
	await change("deleteRoute", async ({ server: key, route }) => {
		const server = serverOf(key);
		server.routes = server.routes.filter((each) => each.id !== route);
		await save();
	});
	await change("moveRoute", async ({ server: key, route, by }) => {
		const server = serverOf(key);
		const from = server.routes.findIndex((each) => each.id === route);
		const to = Math.max(0, Math.min(server.routes.length - 1, from + Number(by)));
		if (from === -1 || from === to) return;
		const list = [...server.routes];
		const [moved] = list.splice(from, 1);
		list.splice(to, 0, moved);
		server.routes = list;
		await save();
	});
	await ui("start", start);
	await ui("stop", stop);
	await ui("clearLog", async () => {
		log.length = 0;
	});
	await change("entryToRoute", async ({ entry: id, server: key }) => {
		const entry = log.find((each) => each.id === id);
		if (entry === undefined || entry.response === null) throw new Error(t("That request has no response yet."));
		const route = routeFromEntry(entry);
		const server = serverOf(key ?? entry.server);
		server.routes = [route, ...server.routes];
		await save();
		return route;
	});
	await change("importOpenApi", async ({ server: key, text }) => {
		let source = text;
		if (source === undefined || source === null) {
			const path = await kalem.ui.pickPath({ title: t("Import OpenAPI…") });
			if (path === null) return null;
			source = await kalem.fs.readText(path);
		}
		let routes;
		try {
			routes = routesFromOpenApi(source);
		} catch (error) {
			throw new Error(
				/^\s*[a-z]+:/m.test(source) && !source.trimStart().startsWith("{")
					? t("Only OpenAPI documents in JSON can be imported; this looks like YAML.")
					: error.message,
			);
		}
		const server = serverOf(key);
		server.routes = [...server.routes, ...routes];
		await save();
		return routes.length;
	});
	await ui("openUrl", async (url) => kalem.ui.openExternal(String(url)));

	await kalem.commands.register("open", () => kalem.ui.showPane("mocks"));
	await kalem.commands.register("startAll", async () => {
		await load();
		for (const server of servers) await start(server.id).catch((error) => kalem.ui.showMessage(error.message));
		await kalem.ui.showPane("mocks");
	});
	await kalem.commands.register("stopAll", async () => {
		for (const id of [...running.keys()]) await stop(id).catch(() => {});
	});

	// --- The assistant's tools ------------------------------------------------------------

	const clip = (value) =>
		typeof value === "string" && value.length > TOOL_BODY ? `${value.slice(0, TOOL_BODY)}\n… (${value.length} characters)` : value;

	await kalem.assistant.registerTool(
		{
			name: "mock_servers",
			description:
				"The Mock Server's servers: their address, whether they run, where unmatched requests are proxied, and their routes (method, path, status) in the order they are matched.",
			parameters: { type: "object", properties: {}, required: [] },
		},
		async () => {
			await load();
			if (broken !== null) return `${broken} is not valid JSON (a merge conflict?): the mocks cannot be read until it is put right.`;
			if (servers.length === 0) return "There is no mock server yet.";
			return servers
				.map((server) => {
					const state = running.get(server.id);
					return [
						`${server.name} (${urlOf(server)}): ${state?.status ?? "stopped"}${state?.error ? ` (${state.error})` : ""}${server.proxyTo ? `, unmatched requests go to ${server.proxyTo}` : ""}`,
						...server.routes.map(
							(route) =>
								`  ${route.enabled ? "" : "[off] "}${route.method} ${route.path} → ${route.response.status}${route.name ? ` (${route.name})` : ""}${route.response.delayMs ? `, ${route.response.delayMs} ms` : ""}`,
						),
					].join("\n");
				})
				.join("\n\n");
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "mock_requests",
			description:
				"The latest requests the mock servers received, newest last: what was asked, which route answered (or that it was proxied, or matched nothing) and the response.",
			parameters: {
				type: "object",
				properties: {
					count: { type: "number", description: "How many, at most 50 (default 10)" },
					path: { type: "string", description: "Only requests whose path contains this" },
					unmatched: { type: "boolean", description: "Only the requests no route matched" },
				},
				required: [],
			},
		},
		async (input) => {
			const count = Math.max(1, Math.min(50, Number(input?.count) || 10));
			const chosen = log
				.filter((each) => !input?.path || each.path.includes(String(input.path)))
				.filter((each) => !input?.unmatched || each.kind === "unmatched")
				.slice(-count);
			if (chosen.length === 0) return "No requests.";
			return chosen
				.map((entry) =>
					[
						`${entry.time} ${entry.method} ${entry.path}${entry.query ? `?${entry.query}` : ""} → ${entry.response?.status ?? "…"} (${entry.kind}${entry.routeName ? `: ${entry.routeName}` : ""})`,
						entry.body ? `Request body:\n${clip(entry.base64 ? "(binary)" : entry.body)}` : "",
						entry.response?.body ? `Response body:\n${clip(entry.response.base64 ? "(binary)" : entry.response.body)}` : "",
					]
						.filter(Boolean)
						.join("\n"),
				)
				.join("\n\n");
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "mock_add_route",
			description:
				"Adds a route to a mock server (the first one when none is named; one is made when there is none). The response body may use templates: {{path.id}}, {{query.page}}, {{header.Authorization}}, {{body.user.name}}, {{uuid}}, {{now}}, {{randomInt 1 100}}. Path parameters are written {id}, * is one segment, ** the rest.",
			parameters: {
				type: "object",
				properties: {
					server: { type: "string", description: "The server's name" },
					method: { type: "string", enum: METHODS },
					path: { type: "string", description: "e.g. /api/users/{id}" },
					status: { type: "number" },
					body: { type: "string" },
					headers: { type: "object", description: "Response headers, name → value" },
					delayMs: { type: "number" },
					name: { type: "string" },
				},
				required: ["method", "path"],
			},
			writes: true,
		},
		async (input) => {
			await load();
			if (servers.length === 0) await saveServer({ name: input?.server || "Mock", port: 8089 });
			const server = serverOf(input?.server ?? "");
			const route = await saveRoute({
				server: server.id,
				route: {
					name: input?.name ?? "",
					method: input?.method,
					path: input?.path,
					response: {
						status: input?.status ?? 200,
						body: input?.body ?? "",
						delayMs: input?.delayMs ?? 0,
						headers: Object.entries(input?.headers ?? {}).map(([name, value]) => ({ name, value: String(value) })),
					},
				},
			});
			return `Added ${route.method} ${route.path} → ${route.response.status} to ${server.name} (${urlOf(server)}${running.get(server.id)?.status === "running" ? "" : ", not running"}).`;
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "mock_control",
			description: "Starts or stops a mock server (the first one when none is named).",
			parameters: {
				type: "object",
				properties: {
					server: { type: "string" },
					action: { type: "string", enum: ["start", "stop"] },
				},
				required: ["action"],
			},
			writes: true,
		},
		async (input) => {
			await load();
			const server = serverOf(input?.server ?? "");
			if (input?.action === "stop") {
				await stop(server.id);
				return `${server.name} stopped.`;
			}
			await start(server.id);
			return `${server.name} runs at ${urlOf(server)}.`;
		},
	);

	const autoStart = () => {
		for (const server of servers.filter((each) => each.autoStart && !running.has(each.id))) {
			start(server.id).catch((error) => kalem.log(`${server.name}: ${error.message}`));
		}
	};

	kalem.workspace.onDidChange?.(async () => {
		const before = folder;
		await load();
		if (folder === before) return;
		// The servers of the folder left behind could no longer be seen or stopped here.
		for (const id of [...running.keys()]) {
			if (!servers.some((each) => each.id === id)) await stop(id).catch(() => {});
		}
		await push();
		autoStart();
	});

	await load();
	autoStart();
}
