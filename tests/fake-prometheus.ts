import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A stand-in Prometheus at `/`, and a Grafana at `/grafana` (service account token `glsa_test`)
 * whose one Prometheus data source is the same Prometheus, through its proxy.
 */
export async function fakePrometheus() {
	const requests: string[] = [];
	const json = (response: ServerResponse, status: number, value: unknown) => {
		response.writeHead(status, { "Content-Type": "application/json" });
		response.end(JSON.stringify(value));
	};
	const ok = (data: unknown) => ({ status: "success", data });

	function prometheus(url: URL): [number, unknown] {
		const query = url.searchParams.get("query") ?? "";
		switch (url.pathname) {
			case "/api/v1/status/buildinfo":
				return [200, ok({ version: "2.55.0" })];
			case "/api/v1/label/__name__/values":
				return [200, ok(["http_requests_total", "process_cpu_seconds_total", "up"])];
			case "/api/v1/query":
				if (query.includes("(") && !query.includes(")")) return [400, { status: "error", errorType: "bad_data", error: 'invalid parameter "query": 1:6: parse error: unclosed left parenthesis' }];
				if (query === "1") return [200, ok({ resultType: "scalar", result: [Number(url.searchParams.get("time")), "1"] })];
				return [
					200,
					ok({
						resultType: "vector",
						result: [
							{ metric: { __name__: "up", job: "api", instance: "api:8080" }, value: [1764590400, "1"] },
							{ metric: { __name__: "up", job: "db", instance: "db:9187" }, value: [1764590400, "0"] },
						],
					}),
				];
			case "/api/v1/query_range": {
				const start = Number(url.searchParams.get("start"));
				const end = Number(url.searchParams.get("end"));
				const step = Number(url.searchParams.get("step"));
				const series = (code: string, base: number) => {
					const values: [number, string][] = [];
					for (let time = start; time <= end; time += step) values.push([time, String(base + Math.round(10 * Math.sin((time - start) / 600)))]);
					return { metric: { code, job: "api" }, values };
				};
				return [200, ok({ resultType: "matrix", result: [series("200", 120), series("500", 12)] })];
			}
			case "/api/v1/alerts":
				return [
					200,
					ok({
						alerts: [
							{ labels: { alertname: "HighErrorRate", severity: "page", job: "api" }, annotations: { summary: "5xx above 5%" }, state: "firing", activeAt: "2026-12-01T09:00:00Z", value: "0.07" },
							{ labels: { alertname: "DiskFilling", severity: "warn", instance: "db:9187" }, annotations: { summary: "Disk 85% full" }, state: "pending", activeAt: "2026-12-01T09:30:00Z", value: "85" },
						],
					}),
				];
			case "/api/v1/rules":
				return [200, ok({ groups: [{ name: "api", rules: [{ name: "HighErrorRate", query: 'rate(http_requests_total{code="500"}[5m]) > 0.05', state: "firing", health: "ok", type: "alerting" }, { name: "job:requests:rate5m", query: "sum by (job) (rate(http_requests_total[5m]))", health: "ok", type: "recording" }] }] })];
			case "/api/v1/targets":
				return [
					200,
					ok({
						activeTargets: [
							{ labels: { job: "api", instance: "api:8080" }, scrapePool: "api", scrapeUrl: "http://api:8080/metrics", health: "up", lastError: "", lastScrape: "2026-12-01T10:00:00Z" },
							{ labels: { job: "db", instance: "db:9187" }, scrapePool: "db", scrapeUrl: "http://db:9187/metrics", health: "down", lastError: 'Get "http://db:9187/metrics": dial tcp: connection refused', lastScrape: "2026-12-01T10:00:00Z" },
						],
					}),
				];
			default:
				return [404, { status: "error", errorType: "not_found", error: `no route ${url.pathname}` }];
		}
	}

	const server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://localhost");
		requests.push(url.pathname + url.search);
		if (!url.pathname.startsWith("/grafana")) {
			const [status, value] = prometheus(url);
			return json(response, status, value);
		}
		const path = url.pathname.slice("/grafana".length);
		if (path === "/api/health") return json(response, 200, { database: "ok", version: "11.3.0" });
		if (request.headers.authorization !== "Bearer glsa_test") return json(response, 401, { message: "Invalid API key" });
		if (path === "/api/datasources") return json(response, 200, [{ uid: "prom1", name: "Prometheus (prod)", type: "prometheus", isDefault: true }, { uid: "pg", name: "Orders DB", type: "postgres" }]);
		if (path === "/api/search")
			return json(
				response,
				200,
				[
					{ uid: "d1", title: "API overview", folderTitle: "Services", url: "/grafana/d/d1/api-overview", tags: ["api"] },
					{ uid: "d2", title: "Postgres", folderTitle: "Databases", url: "/grafana/d/d2/postgres", tags: [] },
				].filter((each) => each.title.toLowerCase().includes((url.searchParams.get("query") ?? "").toLowerCase())),
			);
		if (path === "/api/prometheus/grafana/api/v1/alerts") return json(response, 200, { status: "success", data: { alerts: [{ labels: { alertname: "Latency", team: "web" }, annotations: {}, state: "Alerting", activeAt: "2026-12-01T08:00:00Z" }] } });
		const proxy = /^\/api\/datasources\/proxy\/uid\/prom1(\/.*)$/.exec(path);
		if (proxy) {
			const [status, value] = prometheus(new URL(`${proxy[1]}${url.search}`, "http://localhost"));
			return json(response, status, value);
		}
		json(response, 404, { message: "Not found" });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return { url, grafana: `${url}/grafana`, requests, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
