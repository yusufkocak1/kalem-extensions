import { type FrameLocator, expect } from "@playwright/test";
import { fakeClaude } from "./fake-claude.js";
import { fakeElasticsearch } from "./fake-elasticsearch.js";
import { editorFrame, installExtension, openPane, showAssistant } from "./install.js";
import { launch, tempDir } from "./launch.js";
import { PANE, expectFitsSidePanel } from "./narrow.js";
import { cleanup, test } from "./test.js";

async function newConnection(pane: FrameLocator, url: string, { name, password, kibana = false, readOnly = false, save = false }: { name: string; password: string; kibana?: boolean; readOnly?: boolean; save?: boolean }) {
	await pane.getByRole("button", { name: "New connection" }).last().click();
	await pane.getByLabel("Connection name").fill(name);
	if (kibana) await pane.getByLabel("Connect to").selectOption("kibana");
	await pane.getByLabel(kibana ? "Kibana address" : "Address").fill(url);
	await pane.getByLabel("Authentication").selectOption("basic");
	await pane.getByLabel("User", { exact: true }).fill("elastic");
	await pane.getByLabel("Password", { exact: true }).fill(password);
	if (save) await pane.getByText("Save the password or token").click();
	if (readOnly) await pane.getByText("Read-only: only requests").click();
}

test("the Elasticsearch extension browses indices, searches documents, edits and deletes them, and sends requests from a console", async () => {
	const es = await fakeElasticsearch();
	cleanup.push(es.close);
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	await installExtension(app, page, "elasticsearch", { permissions: ["any address"] });
	const pane = await openPane(page, "elasticsearch", "clusters", "Elasticsearch");
	await expect(pane.locator(".k-empty")).toContainText("Connect to Elasticsearch or OpenSearch");

	await newConnection(pane, es.url, { name: "Logs", password: "wrong" });
	await expectFitsSidePanel(pane, "Elasticsearch form", PANE);
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result")).toContainText("security_exception: unable to authenticate");
	await pane.getByLabel("Password", { exact: true }).fill("secret");
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result")).toContainText("Connected: Elasticsearch 8.15.0, logs");
	await pane.getByRole("button", { name: "Save", exact: true }).click();

	const connection = pane.locator(".es-connection");
	await connection.click();
	await expect(connection.locator(".es-health")).toHaveAttribute("data-health", "green");
	await expect(connection).toContainText("Elasticsearch 8.15.0");
	await expect(pane.locator(".es-index")).toHaveText(["current-logslogs-2026.11", "logs-2026.113 · 2.9 KB", "orders1 · 1000 B"]);
	await pane.getByLabel("Filter indices").fill("ord");
	await expect(pane.locator(".es-index")).toHaveCount(1);
	await pane.getByLabel("Filter indices").fill("");
	await pane.getByText("hidden", { exact: true }).click();
	await expect(pane.locator('.es-index[data-index=".kibana_1"]')).toHaveCount(1);
	await expectFitsSidePanel(pane, "Elasticsearch indices");

	await pane.locator('.es-index[data-index="logs-2026.11"]').click();
	const logs = editorFrame(page, "logs-2026.11");
	await expect(logs.locator(".es-hit")).toHaveCount(3);
	await expect(logs.locator("thead th")).toHaveText(["_id", "@timestamp", "level", "service", "message"]);
	await expect(logs.locator(".es-hit").first()).toContainText("disk full");
	// An answer that comes after a newer search is not shown.
	const release = es.hold("level:WARN");
	await logs.getByLabel("Query").fill("level:WARN");
	await logs.getByLabel("Query").press("Enter");
	await expect.poll(() => es.requests.some((each) => each.body.includes("level:WARN"))).toBe(true);
	await logs.getByLabel("Query").fill("level:ERROR");
	await logs.getByLabel("Query").press("Enter");
	await expect(logs.locator(".es-hit")).toHaveCount(1);
	await expect(logs.locator(".x-status")).toContainText("1 document");
	release();
	await page.waitForTimeout(500);
	await expect(logs.locator(".es-hit")).toContainText("disk full");
	await logs.locator(".es-hit").click();
	await expect(logs.locator(".es-detail .es-json")).toContainText('"message": "disk full"');
	await expectFitsSidePanel(logs, "Elasticsearch documents");
	await logs.getByRole("button", { name: "Edit", exact: true }).click();
	await logs.getByLabel("Document", { exact: true }).fill('{"@timestamp":"2026-11-20T10:05:00Z","level":"ERROR","service":"api","message":"disk full, cleaned"}');
	await logs.getByRole("button", { name: "Save", exact: true }).click();
	await expect(logs.locator(".k-badge.ok")).toHaveText("Saved");
	expect(es.doc("logs-2026.11", "a2")?.message).toBe("disk full, cleaned");
	expect(es.requests.some((each) => each.method === "PUT" && each.path === "/logs-2026.11/_doc/a2?refresh=wait_for")).toBe(true);

	await logs.getByLabel("Query").fill("");
	await logs.getByLabel("Query").press("Enter");
	await logs.locator(".es-hit", { hasText: "slow request" }).click();
	await logs.getByRole("button", { name: "Delete", exact: true }).click();
	await logs.getByRole("button", { name: "Delete?" }).click();
	await expect(logs.locator(".es-hit")).toHaveCount(2);
	expect(es.doc("logs-2026.11", "a3")).toBeUndefined();

	await logs.getByRole("tab", { name: "Mapping" }).click();
	await expect(logs.locator(".es-fields tbody tr")).toHaveText(["@timestampdate", "levelkeyword", "servicekeyword", "messagetext"]);
	await expectFitsSidePanel(logs, "Elasticsearch mapping");

	await connection.getByRole("button", { name: "Open the console" }).click();
	const console = editorFrame(page, "Logs — Console");
	await console.getByLabel("Requests").fill("GET /_cluster/health\n\nGET /orders/_doc/1\n");
	await console.getByLabel("Requests").press("Control+Enter");
	await expect(console.locator(".es-console-status")).toContainText("GET /orders/_doc/1 → 200");
	await expect(console.locator(".es-console-output")).toContainText('"customer": "Ada"');
	await expectFitsSidePanel(console, "Elasticsearch console");
	expect(errors).toEqual([]);
});

test("through Kibana, a read-only connection sends only requests that read, and the assistant searches", async () => {
	test.skip(process.platform === "win32", "The stand-in CLI is a Unix script.");
	const es = await fakeElasticsearch();
	cleanup.push(es.close);
	const claude = await fakeClaude(await tempDir("es-agent"), "Loglar arandı.", [
		{ name: "es_indices", input: {} },
		{ name: "es_search", input: { index: "logs-*", query: "service:api", sort: "@timestamp", size: 5 } },
		{ name: "es_mapping", input: { index: "orders" } },
		{ name: "es_request", input: { method: "DELETE", path: "/orders" } },
		{ name: "es_write", input: { method: "DELETE", path: "/orders" } },
	]);
	const { app, page } = await launch({ settings: { assistant: true }, env: { KALEM_CLAUDE: claude.path } });
	await page.setViewportSize({ width: 1500, height: 950 });
	await installExtension(app, page, "elasticsearch");
	const pane = await openPane(page, "elasticsearch", "clusters", "Elasticsearch");
	await newConnection(pane, es.url, { name: "Kibana", password: "secret", kibana: true, readOnly: true, save: true });
	await pane.getByRole("button", { name: "Save", exact: true }).click();
	await pane.locator(".es-connection").click();
	await expect(pane.locator(".es-index")).toHaveCount(3);
	expect(es.requests.every((each) => each.via === "kibana")).toBe(true);
	await pane.locator('.es-index[data-index="orders"]').click();
	const orders = editorFrame(page, "orders");
	await expect(orders.locator(".es-hit")).toHaveCount(1);
	await expect(orders.getByRole("button", { name: "New document" })).toHaveCount(0);
	await expect(orders.getByRole("button", { name: "Delete the index" })).toHaveCount(0);

	await pane.locator(".es-connection").getByRole("button", { name: "Open the console" }).click();
	const console = editorFrame(page, "Kibana — Console");
	await console.getByLabel("Requests").fill("DELETE /orders");
	await console.getByLabel("Requests").press("Control+Enter");
	await expect(console.locator(".es-console-status")).toHaveText("Kibana is read-only: DELETE /orders changes data.");

	const assistant = await showAssistant(page);
	await assistant.locator(".assistant-input").fill("api loglarına bak");
	await assistant.locator(".assistant-input").press("Enter");
	const card = assistant.locator(".assistant-approval").last();
	await expect(card).toContainText("Elasticsearch: run es_write?");
	await card.getByRole("button", { name: "Allow" }).click();
	await expect(assistant.locator(".assistant-assistant").last().locator(".assistant-markdown")).toContainText("Loglar arandı.", { timeout: 40_000 });
	const [call] = await claude.calls();
	const [list, search, mapping, refused, write] = call?.tools ?? [];
	expect(list?.text).toBe(["Kibana: Elasticsearch 8.15.0, green, read-only", "logs-2026.11: green, 3 docs, 3000 bytes", "orders: yellow, 1 docs, 1000 bytes", "alias current-logs → logs-2026.11"].join("\n"));
	expect(search?.text).toBe(
		[
			"2 hits (3 ms)",
			'[logs-2026.11/a2] {"@timestamp":"2026-11-20T10:05:00Z","level":"ERROR","service":"api","message":"disk full"}',
			'[logs-2026.11/a1] {"@timestamp":"2026-11-20T10:00:00Z","level":"INFO","service":"api","message":"started"}',
		].join("\n"),
	);
	expect(mapping?.text).toBe("customer: keyword\ntotal: long");
	expect(refused?.text).toContain("DELETE /orders changes data: use es_write");
	expect(write?.text).toContain("Kibana is read-only: DELETE /orders changes data.");
	expect(es.doc("orders", "1")).toBeDefined();
});
