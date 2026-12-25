import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import type { FrameLocator } from "@playwright/test";
import { expect } from "@playwright/test";
import { fakeApi } from "./api-fakes.js";
import { installSample } from "./install.js";
import { fakeClaude } from "./fake-claude.js";
import { launch, stubOpenDialog, tempDir } from "./launch.js";
import { test } from "./test.js";

function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const server = createServer();
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			server.close(() => resolve(port));
		});
	});
}

async function launchIn(folder: string, extra: { settings?: Record<string, unknown>; env?: Record<string, string> } = {}) {
	const userData = await tempDir("profile");
	await writeFile(
		join(userData, "settings.json"),
		JSON.stringify({
			settings: { language: "en", theme: "light", restoreSession: false, kalemCatalog: false, ...extra.settings },
			welcomed: true,
			workspaces: [folder],
		}),
	);
	return launch({ userData, ...(extra.env ? { env: extra.env } : {}) });
}

async function setPort(mocks: FrameLocator, port: number): Promise<void> {
	await mocks.getByRole("button", { name: "Server settings" }).click();
	await mocks.getByLabel("Port").fill(String(port));
	await mocks.getByLabel("Port").press("Tab");
	await expect(mocks.locator(".mk-server-select")).toContainText(`:${port}`);
}

test("the Mock Server answers from its routes with templates, logs each request, proxies the rest and saves a proxied answer as a mock", async () => {
	const folder = await tempDir("mocks");
	const api = await fakeApi();
	const port = await freePort();
	const { app, page, errors } = await launchIn(folder);
	await page.setViewportSize({ width: 1400, height: 900 });
	const mocks = await installSample(app, page, "mock-server", "mocks", "Mock Server");

	await mocks.getByRole("button", { name: "Create a mock server" }).click();
	await setPort(mocks, port);
	await mocks.getByLabel("Proxy target").fill(api.url);
	await mocks.getByLabel("Proxy target").press("Tab");
	await mocks.getByRole("button", { name: "Done" }).click();

	await mocks.locator(".mk-routes").getByRole("button", { name: "New route" }).first().click();
	await mocks.getByLabel("Path").fill("/api/orders/{id}");
	await mocks.getByLabel("Path").press("Tab");
	await mocks.getByLabel("Response body").fill('{"id": "{{path.id}}", "customer": "{{body.customer.name}}", "page": "{{query.page}}"}');
	await mocks.getByLabel("Method").selectOption("POST");
	await mocks.locator(".mk-status").fill("201");
	await mocks.locator(".mk-status").press("Tab");
	await expect(mocks.locator(".mk-route-item")).toHaveCount(1);
	await expect(mocks.locator(".mk-route-item")).toContainText("POST");
	await expect(mocks.locator(".mk-route-item")).toContainText("/api/orders/{id}");
	await expect(mocks.locator(".mk-route-item .k-badge")).toHaveText("201");

	const stored = JSON.parse(await readFile(join(folder, ".kalem", "mocks.json"), "utf8"));
	expect(stored.servers[0]).toMatchObject({ port, proxyTo: api.url });
	expect(stored.servers[0].routes[0]).toMatchObject({ method: "POST", path: "/api/orders/{id}" });

	await mocks.getByRole("button", { name: "Start" }).click();
	await expect(mocks.locator(".mk-url")).toHaveText(`http://127.0.0.1:${port}`, { timeout: 30_000 });
	await expect(page.locator('.ext-status-item[data-extension="kalem.mock-server"]')).toContainText(`Mock :${port}`);

	const base = `http://127.0.0.1:${port}`;
	const created = await fetch(`${base}/api/orders/7731?page=2`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: "http://localhost:5173" },
		body: JSON.stringify({ customer: { name: "Ayşe" } }),
	});
	expect(created.status).toBe(201);
	expect(created.headers.get("content-type")).toContain("application/json");
	expect(created.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
	expect(await created.json()).toEqual({ id: "7731", customer: "Ayşe", page: "2" });

	const preflight = await fetch(`${base}/api/orders/1`, {
		method: "OPTIONS",
		headers: { Origin: "http://localhost:5173", "Access-Control-Request-Method": "POST" },
	});
	expect(preflight.status).toBe(204);

	const proxied = await fetch(`${base}/users?page=3`, { headers: { Authorization: "Bearer s3cret" } });
	expect(proxied.status).toBe(200);
	expect((await proxied.json()).page).toBe(3);
	expect(api.seen.at(-1)).toMatchObject({ method: "GET", url: "/users?page=3" });

	await mocks.getByRole("button", { name: /Requests/ }).click();
	const rows = mocks.locator(".mk-entry");
	await expect(rows).toHaveCount(3);
	await expect(rows.nth(0)).toHaveAttribute("data-kind", "proxy");
	await expect(rows.nth(0)).toContainText("/users?page=3");
	await expect(rows.nth(0).locator(".k-badge")).toHaveText("200");
	await expect(rows.nth(2)).toHaveAttribute("data-kind", "mock");
	await expect(rows.nth(2)).toContainText("POST /api/orders/{id}");

	await rows.nth(2).click();
	await expect(mocks.locator(".mk-detail")).toContainText('"Ayşe"');
	await expect(mocks.locator(".mk-detail")).toContainText('"7731"');

	await rows.nth(0).click();
	await expect(mocks.locator(".mk-detail")).toContainText("Mehmet Kaya");
	await mocks.getByRole("button", { name: "Save as mock" }).click();
	await expect(mocks.locator(".mk-route-item")).toHaveCount(2);
	await expect(mocks.locator(".mk-route-item").first()).toContainText("GET");
	await expect(mocks.locator(".mk-route-item").first()).toContainText("/users");
	await expect(mocks.getByLabel("Response body")).toHaveValue(/Mehmet Kaya/);

	api.seen.length = 0;
	const replayed = await fetch(`${base}/users`);
	expect(replayed.status).toBe(200);
	expect((await replayed.json()).users[1].name).toBe("Mehmet Kaya");
	expect(api.seen).toHaveLength(0);

	await mocks.getByRole("button", { name: "Server settings" }).click();
	await mocks.getByLabel("Proxy target").fill("");
	await mocks.getByLabel("Proxy target").press("Tab");
	await mocks.getByRole("button", { name: "Done" }).click();
	const missing = await fetch(`${base}/nothing/here`);
	expect(missing.status).toBe(404);
	expect((await missing.json()).routes).toEqual(["GET /users", "POST /api/orders/{id}"]);

	await mocks.getByRole("button", { name: "Stop" }).click();
	await expect(mocks.locator(".mk-state")).toHaveAttribute("data-status", "stopped");
	await expect(fetch(`${base}/users`)).rejects.toThrow();
	await api.close();
	expect(errors).toEqual([]);
});

test("the Mock Server imports routes from an OpenAPI document with their examples, and the assistant adds a route and reads the requests", async () => {
	test.skip(process.platform === "win32", "The stand-in CLI is a Unix script.");
	const folder = await tempDir("mocks-openapi");
	const port = await freePort();
	const spec = join(folder, "petstore.json");
	await writeFile(
		spec,
		JSON.stringify({
			openapi: "3.0.3",
			servers: [{ url: "https://pets.example.com/v1" }],
			paths: {
				"/pets": {
					get: {
						summary: "List pets",
						responses: {
							"200": { content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Pet" } } } } },
						},
					},
				},
				"/pets/{petId}": {
					get: {
						operationId: "showPet",
						responses: { "200": { content: { "application/json": { example: { id: 1, name: "Rex" } } } } },
					},
					delete: { responses: { "204": { description: "Deleted" } } },
				},
			},
			components: {
				schemas: { Pet: { type: "object", properties: { id: { type: "integer" }, name: { type: "string", example: "Tom" } } } },
			},
		}),
	);
	const claude = await fakeClaude(folder, "Mock hazır.", [
		{
			name: "mock_add_route",
			input: { method: "GET", path: "/v1/health", status: 200, body: '{"status":"UP","at":"{{now}}"}' },
		},
		{ name: "mock_control", input: { action: "start" } },
		{ name: "mock_servers", input: {} },
	]);
	const { app, page, errors } = await launchIn(folder, {
		settings: { assistant: true },
		env: { KALEM_CLAUDE: claude.path },
	});
	await page.setViewportSize({ width: 1400, height: 900 });
	const mocks = await installSample(app, page, "mock-server", "mocks", "Mock Server");
	await mocks.getByRole("button", { name: "Create a mock server" }).click();
	await setPort(mocks, port);
	await mocks.getByRole("button", { name: "Done" }).click();

	await stubOpenDialog(app, [spec]);
	await mocks.getByRole("button", { name: "Import OpenAPI…" }).click();
	const items = mocks.locator(".mk-route-item");
	await expect(items).toHaveCount(3);
	await expect(items.nth(0)).toContainText("/v1/pets");
	await expect(items.nth(0)).toContainText("List pets");
	await expect(items.nth(2)).toContainText("DELETE");
	await expect(items.nth(2).locator(".k-badge")).toHaveText("204");

	const assistant = page.locator(".assistant");
	await assistant.locator(".assistant-input").fill("Health için bir mock ekle ve başlat");
	await assistant.locator(".assistant-input").press("Enter");
	for (const tool of ["mock_add_route", "mock_control"]) {
		const card = assistant.locator(".assistant-approval").filter({ hasText: tool }).last();
		await expect(card).toContainText(`Mock Server: run ${tool}?`);
		await card.getByRole("button", { name: "Allow" }).click();
	}
	await expect(assistant.locator(".assistant-assistant").last().locator(".assistant-markdown")).toContainText("Mock hazır.", { timeout: 40_000 });
	const [call] = await claude.calls();
	expect(call?.tools?.[0]?.text).toContain(`Added GET /v1/health → 200 to Mock (http://127.0.0.1:${port}`);
	expect(call?.tools?.[1]?.text).toBe(`Mock runs at http://127.0.0.1:${port}.`);
	expect(call?.tools?.[2]?.text).toContain("GET /v1/pets/{petId} → 200 (showPet)");
	expect(call?.tools?.[2]?.text).toContain("GET /v1/health → 200");

	const base = `http://127.0.0.1:${port}`;
	const pets = await fetch(`${base}/v1/pets`);
	expect(await pets.json()).toEqual([{ id: 0, name: "Tom" }]);
	const pet = await fetch(`${base}/v1/pets/9`);
	expect(await pet.json()).toEqual({ id: 1, name: "Rex" });
	const health = await fetch(`${base}/v1/health`);
	expect((await health.json()).status).toBe("UP");
	await expect(items).toHaveCount(4);
	await expect(mocks.locator(".mk-url")).toHaveText(base);
	await mocks.getByRole("button", { name: "Delete the route", exact: true }).click();
	await expect(items).toHaveCount(4);
	await mocks.getByRole("button", { name: "Delete the route?" }).click();
	await expect(items).toHaveCount(3);
	expect(errors).toEqual([]);
});

test("a mocks.json left in conflict is not written over, and the filter keeps what is typed while requests arrive", async () => {
	const folder = await tempDir("mocks");
	const file = join(folder, ".kalem", "mocks.json");
	const port = await freePort();
	const store = JSON.stringify({ version: 1, servers: [{ id: "a", name: "Team mock", port, routes: [] }] }, null, "\t");
	const conflict = `<<<<<<< HEAD\n${store}\n=======\n${store}\n>>>>>>> feature\n`;
	await mkdir(join(folder, ".kalem"));
	await writeFile(file, conflict);
	const { app, page, errors } = await launchIn(folder);
	await page.setViewportSize({ width: 1400, height: 900 });
	const mocks = await installSample(app, page, "mock-server", "mocks", "Mock Server");
	await expect(mocks.locator(".k-empty")).toContainText("mocks.json is not valid JSON");
	await expect(mocks.getByRole("button", { name: "Create a mock server" })).toHaveCount(0);
	expect(await readFile(file, "utf8")).toBe(conflict);
	await writeFile(file, store);
	await mocks.getByRole("button", { name: "Read again" }).click();
	await expect(mocks.locator(".mk-server-select")).toContainText("Team mock");

	await writeFile(file, conflict);
	await mocks.getByRole("button", { name: "New mock server" }).click();
	await expect(mocks.locator(".mk-notice")).toContainText("mocks.json is not valid JSON");
	expect(await readFile(file, "utf8")).toBe(conflict);
	await writeFile(file, store);

	await mocks.getByRole("button", { name: "Start" }).click();
	await expect(mocks.locator(".mk-url")).toBeVisible({ timeout: 60_000 });
	await mocks.locator('[data-view="requests"]').click();
	const filter = mocks.locator(".mk-filter");
	await filter.click();
	for (const [at, letter] of [..."orders/1"].entries()) {
		await page.keyboard.type(letter);
		await fetch(`http://127.0.0.1:${port}/orders/1${at}`);
		await expect(mocks.locator(".mk-entry")).toHaveCount(at + 1);
	}
	await expect(filter).toHaveValue("orders/1");
	expect(errors).toEqual([]);
});
