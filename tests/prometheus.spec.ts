import { expect } from "@playwright/test";
import { fakeClaude } from "./fake-claude.js";
import { fakePrometheus } from "./fake-prometheus.js";
import { editorFrame, installExtension, openPane, showAssistant } from "./install.js";
import { launch, tempDir } from "./launch.js";
import { PANE, expectFitsSidePanel } from "./narrow.js";
import { cleanup, test } from "./test.js";

test("the Prometheus extension charts PromQL over time, shows values now, and lists alerts, rules and targets", async () => {
	const prom = await fakePrometheus();
	cleanup.push(prom.close);
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	await installExtension(app, page, "prometheus", { permissions: ["any address"] });
	const pane = await openPane(page, "prometheus", "sources", "Prometheus & Grafana");
	await expect(pane.locator(".k-empty")).toContainText("Connect to Prometheus or Grafana");
	await pane.getByRole("button", { name: "New connection" }).last().click();
	await pane.getByLabel("Connection name").fill("Monitoring");
	await pane.getByLabel("Address").fill(prom.url);
	await expectFitsSidePanel(pane, "Prometheus form", PANE);
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result")).toContainText("Connected: Prometheus 2.55.0");
	await pane.getByRole("button", { name: "Save", exact: true }).click();

	const connection = pane.locator(".pm-connection");
	await connection.click();
	await expect(connection).toContainText("Prometheus 2.55.0");
	await expect(pane.locator('[data-item="alerts"] .k-badge')).toHaveText("1 firing");
	await expect(pane.locator('[data-item="targets"] .k-badge')).toHaveText("1 down");
	await expectFitsSidePanel(pane, "Prometheus pane");

	await pane.locator('[data-item="query"]').click();
	const query = editorFrame(page, "Monitoring — PromQL");
	const expr = query.getByLabel("PromQL");
	await expect(query.locator("#pm-metrics option")).toHaveCount(3);
	await expr.fill("rate(http_requests_total[5m])");
	await expr.press("Enter");
	await expect(query.locator(".pm-line")).toHaveCount(2);
	await expect(query.locator(".pm-toggle td:first-child")).toHaveText(['{code="200", job="api"}', '{code="500", job="api"}']);
	await expect(query.locator(".x-status")).toContainText("2 series");
	await expect(query.locator(".x-status")).toContainText("step 14s");
	const plot = query.locator(".pm-plot svg");
	const box = await plot.boundingBox();
	await page.mouse.move((box?.x ?? 0) + (box?.width ?? 0) / 2, (box?.y ?? 0) + 100);
	await expect(query.locator(".pm-tooltip")).toBeVisible();
	await expect(query.locator(".pm-tooltip-row")).toHaveCount(2);
	await query.locator(".pm-toggle").last().click();
	await expect(query.locator(".pm-line")).toHaveCount(1);
	await expectFitsSidePanel(query, "Prometheus query");

	// A refresh runs the query asked for, not the one being typed.
	const asked = () => prom.requests.filter((each) => each.includes("query_range")).length;
	const before = asked();
	await expr.fill("rate(up");
	await query.locator(".pm-refresh").selectOption("10");
	await expect.poll(asked).toBe(before + 1);
	expect(prom.requests.at(-1)).toContain("http_requests_total");
	await expect(query.locator(".k-spinner")).toHaveCount(0);
	await expect(query.locator(".pm-line")).toHaveCount(1);
	await expect(expr).toHaveValue("rate(up");
	await query.locator(".pm-refresh").selectOption("0");

	await query.getByLabel("Time range").selectOption("0");
	await expr.fill("up");
	await expr.press("Enter");
	await expect(query.locator(".pm-series tbody tr")).toHaveText(['up{job="api", instance="api:8080"}1', 'up{job="db", instance="db:9187"}0']);
	await expect(query.locator(".pm-plot")).toHaveCount(0);
	await expr.fill("rate(up");
	await expr.press("Enter");
	await expect(query.locator(".k-notice.error")).toContainText("bad_data: invalid parameter");

	await pane.locator('[data-item="targets"]').click();
	const status = editorFrame(page, "Monitoring — Alerts");
	await expect(status.getByRole("tab", { name: "Targets" })).toHaveAttribute("aria-selected", "true");
	await expect(status.locator(".pm-target").first()).toContainText("connection refused");
	await expect(status.locator(".pm-target").first().locator(".k-badge")).toHaveText("down");
	await expectFitsSidePanel(status, "Prometheus targets");
	await status.getByRole("tab", { name: "Alerts" }).click();
	await expect(status.locator(".pm-alert")).toHaveCount(2);
	await expect(status.locator(".pm-alert").first()).toContainText("HighErrorRate");
	await expectFitsSidePanel(status, "Prometheus alerts");
	await status.getByRole("tab", { name: "Rules" }).click();
	await expect(status.locator("tbody tr")).toHaveText([/HighErrorRate/, /job:requests:rate5m/]);
	await expectFitsSidePanel(status, "Prometheus rules");
	await status.getByText("Only problems").click();
	await expect(status.locator("tbody tr")).toHaveCount(1);
	expect(errors).toEqual([]);
});

test("through Grafana, the extension queries its Prometheus data source and finds dashboards, and the assistant uses the same", async () => {
	test.skip(process.platform === "win32", "The stand-in CLI is a Unix script.");
	const prom = await fakePrometheus();
	cleanup.push(prom.close);
	const claude = await fakeClaude(await tempDir("prom-agent"), "Metrikler okundu.", [
		{ name: "prom_query", input: { query: "up" } },
		{ name: "prom_query", input: { query: "rate(http_requests_total[5m])", range: "1h" } },
		{ name: "prom_alerts", input: {} },
		{ name: "prom_targets", input: { onlyDown: true } },
		{ name: "grafana_dashboards", input: { query: "api" } },
	]);
	const { app, page } = await launch({ settings: { assistant: true }, env: { KALEM_CLAUDE: claude.path } });
	await page.setViewportSize({ width: 1500, height: 950 });
	await installExtension(app, page, "prometheus");
	const pane = await openPane(page, "prometheus", "sources", "Prometheus & Grafana");
	await pane.getByRole("button", { name: "New connection" }).last().click();
	await pane.getByLabel("Connection name").fill("Grafana");
	await pane.getByLabel("Kind").selectOption("grafana");
	await pane.getByLabel("Address").fill(prom.grafana);
	await pane.getByLabel("Authentication").selectOption("bearer");
	await pane.getByLabel("Service account token").fill("wrong");
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result")).toContainText("401: the user, password or token was not accepted.");
	await pane.getByLabel("Service account token").fill("glsa_test");
	await pane.getByText("Save the password or token").click();
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result")).toContainText("Connected: Grafana 11.3.0");
	await pane.getByRole("button", { name: "Save", exact: true }).click();
	await pane.locator(".pm-connection").click();
	await expect(pane.locator("[data-datasource]")).toHaveText(["Prometheus (prod)prometheus"]);
	await expect(pane.locator("[data-dashboard]")).toHaveText(["API overviewServices", "PostgresDatabases"]);
	await expect(pane.locator('[data-item="alerts"] .k-badge')).toHaveText("1 firing");
	await pane.getByLabel("Find dashboards").fill("post");
	await pane.getByLabel("Find dashboards").press("Enter");
	await expect(pane.locator("[data-dashboard]")).toHaveCount(1);

	await pane.locator('[data-datasource="prom1"]').click();
	const query = editorFrame(page, "Prometheus (prod) — PromQL");
	await query.getByLabel("PromQL").fill("up");
	await query.getByLabel("PromQL").press("Enter");
	await expect(query.locator(".pm-line")).toHaveCount(2);
	expect(prom.requests.some((each) => each.startsWith("/grafana/api/datasources/proxy/uid/prom1/api/v1/query_range"))).toBe(true);

	const assistant = await showAssistant(page);
	await assistant.locator(".assistant-input").fill("Sistem nasıl?");
	await assistant.locator(".assistant-input").press("Enter");
	await expect(assistant.locator(".assistant-assistant").last().locator(".assistant-markdown")).toContainText("Metrikler okundu.", { timeout: 40_000 });
	const [call] = await claude.calls();
	const [now, range, alerts, targets, dashboards] = call?.tools ?? [];
	expect(now?.text).toBe('up{job="api", instance="api:8080"} 1\nup{job="db", instance="db:9187"} 0');
	expect(range?.text).toMatch(/^\{code="200", job="api"\}: min 110, max 130, avg [\d.]+, last \d+\n {2}\d\d:\d\d=\d+/);
	expect(alerts?.text).toBe('ALERTING Latency {team="web"} since 2026-12-01T08:00:00Z');
	expect(targets?.text).toBe('down db http://db:9187/metrics: Get "http://db:9187/metrics": dial tcp: connection refused');
	expect(dashboards?.text).toBe(`Services / API overview [api]: ${prom.grafana}/grafana/d/d1/api-overview`);
});
