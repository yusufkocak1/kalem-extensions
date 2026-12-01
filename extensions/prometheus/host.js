import { connectionStore, newId } from "./connections.js";
import { authorization, baseUrl, request } from "./http.js";
import { translator } from "./i18n.js";
import { seriesName, stepFor } from "./promql.js";

const TOOL_TEXT = 30_000;
const RANGES = { "5m": 300, "15m": 900, "30m": 1800, "1h": 3600, "3h": 10_800, "6h": 21_600, "12h": 43_200, "24h": 86_400, "1d": 86_400, "2d": 172_800, "7d": 604_800 };

function normalize(raw = {}) {
	return {
		id: typeof raw.id === "string" && raw.id !== "" ? raw.id : newId(),
		name: String(raw.name ?? "").trim() || baseUrl(raw.url).replace(/^https?:\/\//, "") || "Prometheus",
		kind: raw.kind === "grafana" ? "grafana" : "prometheus",
		url: baseUrl(raw.url),
		auth: ["none", "basic", "bearer"].includes(raw.auth) ? raw.auth : "none",
		user: String(raw.user ?? "").trim(),
		savePassword: raw.savePassword === true,
		password: String(raw.password ?? ""),
		token: String(raw.token ?? ""),
	};
}

export async function activate(kalem) {
	const t = translator(kalem.language);
	const store = await connectionStore(kalem, t, { normalize, secrets: ["password", "token"], needsSecret: (connection) => connection.auth !== "none" });
	/** id → { version, datasources } */
	const sessions = new Map();

	const snapshot = () => ({ type: "state", connections: store.view(), sessions: Object.fromEntries(sessions) });
	const push = () => kalem.ui.post(snapshot());

	function headersOf(connection, given) {
		const used = store.resolved(connection, given);
		const secret = connection.auth === "basic" ? used.password : used.token;
		if (connection.auth !== "none" && !secret) throw new Error(t("Type the password or token of {0}: it is not saved.", connection.name));
		return authorization(connection.auth, used.user, secret);
	}

	async function get(connection, path, given) {
		const response = await request(kalem, `${connection.url}${path}`, { headers: headersOf(connection, given) });
		if (response.status === 401) throw new Error(t("401: the user, password or token was not accepted."));
		if (response.status === 403) throw new Error(t("403: this user may not see that."));
		if (response.json?.status === "error") throw new Error(`${response.json.errorType ?? "error"}: ${response.json.error}`);
		if (response.status >= 300) throw new Error(`${response.status}: ${response.json?.message ?? response.text.slice(0, 300)}`);
		if (response.json === null) throw new Error(t("{0} did not answer with JSON: is it the right address?", connection.url));
		return response.json;
	}

	/** The Prometheus API of a connection: itself, or a Grafana data source through Grafana's proxy. */
	const apiBase = (connection, datasource) => (connection.kind === "grafana" ? `/api/datasources/proxy/uid/${encodeURIComponent(datasource ?? "")}` : "");
	const prom = async (connection, datasource, path, params = {}) => {
		if (connection.kind === "grafana" && !datasource) throw new Error(t("Choose a Prometheus data source of {0}.", connection.name));
		const query = new URLSearchParams(params).toString();
		const result = await get(connection, `${apiBase(connection, datasource)}${path}${query ? `?${query}` : ""}`);
		return result.data;
	};

	async function connect(id, given) {
		const connection = store.get(id);
		try {
			if (connection.kind === "grafana") {
				const health = await get(connection, "/api/health", given);
				// A viewer's token may not list data sources; it may still search dashboards.
				const sources = await get(connection, "/api/datasources", given).catch(async () => (await get(connection, "/api/search?limit=1", given), []));
				sessions.set(id, {
					version: health.version ?? "?",
					datasources: sources.filter((each) => ["prometheus", "loki"].includes(each.type) || /prometheus|mimir|thanos|victoria/i.test(each.type)).map((each) => ({ uid: each.uid, name: each.name, type: each.type, default: each.isDefault === true })),
				});
			} else {
				const info = await get(connection, "/api/v1/status/buildinfo", given).catch(async (error) => {
					if (/^40[13]/.test(error.message)) throw error;
					await get(connection, "/api/v1/query?query=1", given);
					return { data: { version: "?" } };
				});
				sessions.set(id, { version: info.data?.version ?? "?", datasources: [] });
			}
			return sessions.get(id);
		} finally {
			await push();
		}
	}

	async function ensure(connection) {
		if (!sessions.has(connection.id)) await connect(connection.id);
	}

	async function query(connection, datasource, expr, range, end) {
		await ensure(connection);
		const now = end ? Math.floor(Date.parse(end) / 1000) : Math.floor(Date.now() / 1000);
		if (!range) {
			const data = await prom(connection, datasource, "/api/v1/query", { query: expr, time: String(now) });
			return { kind: data.resultType, result: data.result };
		}
		const step = stepFor(range);
		const data = await prom(connection, datasource, "/api/v1/query_range", { query: expr, start: String(now - range), end: String(now), step: String(step) });
		return { kind: data.resultType, result: data.result, start: now - range, end: now, step };
	}

	async function alerts(connection, datasource) {
		await ensure(connection);
		if (connection.kind === "grafana" && !datasource) {
			const result = await get(connection, "/api/prometheus/grafana/api/v1/alerts");
			return result.data?.alerts ?? [];
		}
		return (await prom(connection, datasource, "/api/v1/alerts")).alerts ?? [];
	}

	async function rules(connection, datasource) {
		await ensure(connection);
		if (connection.kind === "grafana" && !datasource) return (await get(connection, "/api/prometheus/grafana/api/v1/rules")).data?.groups ?? [];
		return (await prom(connection, datasource, "/api/v1/rules")).groups ?? [];
	}

	async function targets(connection, datasource) {
		await ensure(connection);
		return (await prom(connection, datasource, "/api/v1/targets", { state: "active" })).activeTargets ?? [];
	}

	async function dashboards(connection, text) {
		await ensure(connection);
		const found = await get(connection, `/api/search?type=dash-db&limit=200${text ? `&query=${encodeURIComponent(text)}` : ""}`);
		return found.map((each) => ({ uid: each.uid, title: each.title, folder: each.folderTitle ?? "", url: each.url, tags: each.tags ?? [] }));
	}

	const ui = (name, handler) => kalem.ui.handle(name, handler);
	ui("state", async () => snapshot());
	ui("save", async (input) => {
		const saved = await store.save(input);
		sessions.delete(saved.id);
		await push();
		return saved.id;
	});
	ui("removeConnection", async ({ id }) => {
		sessions.delete(id);
		await store.remove(id);
		await push();
	});
	ui("test", async (input) => {
		const connection = normalize(input);
		const headers = authorization(connection.auth, connection.user, connection.auth === "basic" ? String(input.password ?? "") : String(input.token ?? ""));
		const path = connection.kind === "grafana" ? "/api/search?limit=1" : "/api/v1/status/buildinfo";
		const response = await request(kalem, `${connection.url}${path}`, { headers });
		if (response.status === 401 || response.status === 403) throw new Error(t("{0}: the user, password or token was not accepted.", response.status));
		if (response.status >= 300 || response.json === null) throw new Error(`${response.status}: ${response.json?.message ?? response.json?.error ?? response.text.slice(0, 200)}`);
		if (connection.kind === "grafana") {
			const health = await request(kalem, `${connection.url}/api/health`, { headers });
			return `Grafana ${health.json?.version ?? "?"}`;
		}
		return `Prometheus ${response.json.data?.version ?? "?"}`;
	});
	ui("connect", async ({ id, secret }) => {
		const connection = store.get(id);
		return connect(id, secret ? (connection.auth === "basic" ? { password: secret } : { token: secret }) : undefined);
	});
	ui("query", async ({ id, datasource, expr, range, end }) => {
		const connection = store.get(id);
		const result = await query(connection, datasource, expr, range, end);
		const history = ((await kalem.storage.get(`history:${id}`)) ?? []).filter((each) => each !== expr);
		await kalem.storage.set(`history:${id}`, [expr, ...history].slice(0, 30));
		return result;
	});
	ui("history", async ({ id }) => (await kalem.storage.get(`history:${id}`)) ?? []);
	ui("metrics", async ({ id, datasource }) => {
		const connection = store.get(id);
		await ensure(connection);
		return prom(connection, datasource, "/api/v1/label/__name__/values");
	});
	ui("alerts", async ({ id, datasource }) => alerts(store.get(id), datasource));
	ui("rules", async ({ id, datasource }) => rules(store.get(id), datasource));
	ui("targets", async ({ id, datasource }) => targets(store.get(id), datasource));
	ui("dashboards", async ({ id, text }) => dashboards(store.get(id), text));
	ui("summary", async ({ id }) => {
		const connection = store.get(id);
		await ensure(connection);
		const out = { firing: null, pending: null, down: null };
		try {
			const list = await alerts(connection);
			out.firing = list.filter((each) => String(each.state).toLowerCase() === "firing" || String(each.state).toLowerCase() === "alerting").length;
			out.pending = list.filter((each) => String(each.state).toLowerCase() === "pending").length;
		} catch {
			// Alerts may be closed to this user.
		}
		if (connection.kind === "prometheus") {
			try {
				out.down = (await targets(connection)).filter((each) => each.health !== "up").length;
			} catch {
				// Same for targets.
			}
		}
		return out;
	});
	ui("openQuery", async ({ id, datasource, expr }) => {
		const connection = store.get(id);
		const source = sessions.get(id)?.datasources.find((each) => each.uid === datasource);
		const title = source ? `${source.name} — PromQL` : `${connection.name} — PromQL`;
		await kalem.ui.openEditor("query", { key: `query:${id}:${datasource ?? ""}`, title, tooltip: connection.url, data: { id, datasource: datasource ?? null, expr: expr ?? "" } });
	});
	ui("openStatus", async ({ id, tab }) => {
		const connection = store.get(id);
		await kalem.ui.openEditor("status", { key: `status:${id}`, title: `${connection.name} — ${t("Alerts")}`, tooltip: connection.url, data: { id, tab, kind: connection.kind } });
	});
	ui("openDashboard", async ({ id, url }) => kalem.ui.openExternal(`${store.get(id).url}${url}`));
	ui("openBrowser", async ({ id }) => kalem.ui.openExternal(store.get(id).url));

	await kalem.commands.register("open", () => kalem.ui.showPane("sources"));

	const connectionParam = { type: "string", description: "The connection's name (may be left out when there is only one)" };
	const datasourceParam = { type: "string", description: "For a Grafana connection: the Prometheus data source's name or uid (the default one when left out)" };
	const sourceOf = async (connection, name) => {
		if (connection.kind !== "grafana") return null;
		await ensure(connection);
		const list = sessions.get(connection.id).datasources;
		const found = name ? list.find((each) => each.uid === name || each.name.toLowerCase() === String(name).toLowerCase()) : (list.find((each) => each.default && each.type === "prometheus") ?? list.find((each) => each.type === "prometheus"));
		if (!found) throw new Error(`No Prometheus data source${name ? ` called ${name}` : ""} in ${connection.name}: ${list.map((each) => each.name).join(", ") || "none"}.`);
		return found.uid;
	};
	const clip = (text) => (text.length > TOOL_TEXT ? `${text.slice(0, TOOL_TEXT)}\n…` : text);
	const number = (value) => {
		const n = Number(value);
		return Number.isFinite(n) ? Number(n.toPrecision(6)) : value;
	};

	await kalem.assistant.registerTool(
		{
			name: "prom_query",
			description:
				"Runs a PromQL query on Prometheus (or a Prometheus data source in Grafana). Without range, the values now; with range (5m, 1h, 24h, 7d…), each series' min, max, average and last value over that time, plus a few points.",
			parameters: { type: "object", properties: { connection: connectionParam, datasource: datasourceParam, query: { type: "string" }, range: { type: "string" } }, required: ["query"] },
		},
		async (input) => {
			if (store.all().length === 0) return "No Prometheus or Grafana connection is set up.";
			const connection = store.find(input?.connection);
			const datasource = await sourceOf(connection, input?.datasource);
			const range = input.range ? (RANGES[input.range] ?? Number.parseInt(input.range, 10) * 60) : 0;
			const result = await query(connection, datasource, String(input.query), range || 0);
			if (result.kind === "scalar" || result.kind === "string") return `${result.result[1]}`;
			if (result.result.length === 0) return "No series.";
			if (result.kind === "vector") return clip(result.result.map((series) => `${seriesName(series.metric)} ${number(series.value[1])}`).join("\n"));
			return clip(
				result.result
					.map((series) => {
						const values = series.values.map(([, value]) => Number(value)).filter(Number.isFinite);
						const avg = values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
						const every = Math.max(1, Math.floor(series.values.length / 6));
						const sample = series.values.filter((_, index) => index % every === 0).map(([time, value]) => `${new Date(time * 1000).toISOString().slice(11, 16)}=${number(value)}`);
						return `${seriesName(series.metric)}: min ${number(Math.min(...values))}, max ${number(Math.max(...values))}, avg ${number(avg)}, last ${number(values.at(-1))}\n  ${sample.join(" ")}`;
					})
					.join("\n"),
			);
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "prom_alerts",
			description: "The alerts that are firing or pending in Prometheus (or Grafana's own alerting), with their labels and since when.",
			parameters: { type: "object", properties: { connection: connectionParam, datasource: datasourceParam }, required: [] },
		},
		async (input) => {
			const connection = store.find(input?.connection);
			const datasource = input?.datasource ? await sourceOf(connection, input.datasource) : undefined;
			const list = await alerts(connection, datasource);
			if (list.length === 0) return "No alert is firing or pending.";
			return clip(
				list
					.map((each) => {
						const { alertname = "", ...labels } = each.labels ?? {};
						return `${String(each.state).toUpperCase()} ${alertname} ${seriesName(labels)}${each.activeAt ? ` since ${each.activeAt}` : ""}${each.annotations?.summary ? `: ${each.annotations.summary}` : ""}`;
					})
					.join("\n"),
			);
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "prom_targets",
			description: "Prometheus's scrape targets: which are up or down, and the last error of those that are down.",
			parameters: { type: "object", properties: { connection: connectionParam, datasource: datasourceParam, onlyDown: { type: "boolean" } }, required: [] },
		},
		async (input) => {
			const connection = store.find(input?.connection);
			const list = (await targets(connection, await sourceOf(connection, input?.datasource))).filter((each) => !input?.onlyDown || each.health !== "up");
			if (list.length === 0) return input?.onlyDown ? "Every target is up." : "No targets.";
			return clip(list.map((each) => `${each.health} ${each.labels?.job ?? ""} ${each.scrapeUrl}${each.lastError ? `: ${each.lastError}` : ""}`).join("\n"));
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "grafana_dashboards",
			description: "Finds Grafana dashboards by title, with their folder, tags and address.",
			parameters: { type: "object", properties: { connection: connectionParam, query: { type: "string" } }, required: [] },
		},
		async (input) => {
			const connection = store.find(input?.connection);
			if (connection.kind !== "grafana") throw new Error(`${connection.name} is Prometheus, not Grafana.`);
			const list = await dashboards(connection, input?.query ?? "");
			if (list.length === 0) return "No dashboard matches.";
			return clip(list.map((each) => `${each.folder ? `${each.folder} / ` : ""}${each.title}${each.tags.length ? ` [${each.tags.join(", ")}]` : ""}: ${connection.url}${each.url}`).join("\n"));
		},
	);
}
