import { expect } from "@playwright/test";
import { fakeApi } from "./api-fakes.js";
import { installSample } from "./install.js";
import { launch } from "./launch.js";
import { expectFitsSidePanel } from "./narrow.js";
import { expectReadable } from "./readable.js";
import { cleanup, test } from "./test.js";

test("the REST client sends requests with an environment's variables and auth, shows the response, and keeps them", async () => {
	const api = await fakeApi();
	cleanup.push(api.close);
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1400, height: 900 });
	const rest = await installSample(app, page, "rest-client", "client", "REST");

	await expect(rest.locator(".k-empty")).toContainText("Send a request");
	await rest.getByRole("button", { name: "Environments" }).click();
	const dialog = rest.locator(".rest-dialog");
	await dialog.getByRole("button", { name: "Add environment" }).click();
	await dialog.locator('input[data-col="name"]').fill("Local");
	await dialog.locator('.k-kv input[data-col="key"]').first().fill("baseUrl");
	await dialog.locator('.k-kv input[data-col="value"]').first().fill(api.url);
	await dialog.getByRole("button", { name: "Done" }).click();
	await expect(rest.locator(".rest-env")).toHaveValue(/.+/);

	await rest.getByLabel("URL").fill("{{baseUrl}}/users?page=2");
	await expect(rest.locator('.k-tab[data-tab="params"] .k-tab-count')).toHaveText("1");
	await expect(rest.locator('.k-kv input[data-col="key"]').first()).toHaveValue("page");
	await rest.getByRole("tab", { name: /Auth/ }).click();
	await rest.getByRole("button", { name: "Bearer" }).click();
	await rest.locator(".rest-auth input").fill("s3cret");
	await rest.getByRole("button", { name: "Send" }).click();

	await expect(rest.locator(".rest-status")).toHaveText("200 OK");
	await expectReadable(app, rest, ".rest-method");
	await expect(rest.locator(".rest-response")).toContainText('"name": "Ayşe Yılmaz"');
	await expect(rest.locator(".rest-response .tok-key").first()).toHaveText('"page"');
	await expect(rest.locator(".rest-response .tok-literal").first()).toHaveText("true");
	expect(api.seen.at(-1)).toMatchObject({ method: "GET", url: "/users?page=2" });
	expect(api.seen.at(-1)?.headers.authorization).toBe("Bearer s3cret");
	await rest
		.getByRole("tab", { name: /Headers/ })
		.last()
		.click();
	await expect(rest.locator(".rest-headers")).toContainText("x-request-id");
	await expectFitsSidePanel(rest, "REST headers");

	await rest.locator(".rest-name").fill("Kullanıcılar");
	await rest.getByRole("button", { name: "Save" }).click();
	await expect(rest.locator('.rest-list [data-request="Kullanıcılar"]')).toBeVisible();
	await expectFitsSidePanel(rest, "REST saved");

	await rest.getByRole("button", { name: "New request" }).click();
	await rest.getByLabel("Method").selectOption("POST");
	await rest.getByLabel("URL").fill("{{baseUrl}}/users");
	await rest.getByRole("tab", { name: /Body/ }).click();
	await rest.getByRole("button", { name: "JSON" }).click();
	await rest.locator(".rest-body").fill('{"name":"Zeynep","role":"admin"}');
	await rest.getByRole("button", { name: "Send" }).click();
	await expect(rest.locator(".rest-status")).toHaveText("201 Created");
	await expect(rest.locator(".rest-response")).toContainText('"id": 42');
	await expectFitsSidePanel(rest, "REST body");
	expect(api.seen.at(-1)?.headers["content-type"]).toBe("application/json");
	expect(JSON.parse(api.seen.at(-1)?.body ?? "{}")).toEqual({ name: "Zeynep", role: "admin" });

	await rest.getByRole("button", { name: "History" }).click();
	await expect(rest.locator(".rest-history")).toHaveCount(2);
	await expectFitsSidePanel(rest, "REST history");
	await rest.getByRole("button", { name: "Collection" }).click();
	const saved = rest.locator('.rest-list [data-request="Kullanıcılar"]');
	await saved.click();
	await expect(rest.getByLabel("URL")).toHaveValue("{{baseUrl}}/users?page=2");
	// Changes not saved wait while another request is open; a request never saved stays in the list.
	await rest.getByLabel("URL").fill("{{baseUrl}}/users?page=3");
	const unsaved = rest.locator('.rest-list [data-request=""]');
	await unsaved.click();
	await expect(rest.getByLabel("URL")).toHaveValue("{{baseUrl}}/users");
	await expect(rest.locator(".rest-status")).toHaveText("201 Created");
	await saved.click();
	await expect(rest.getByLabel("URL")).toHaveValue("{{baseUrl}}/users?page=3");

	// Large requests fill the storage of the history: their answers are shown all the same.
	await unsaved.click();
	const sent = api.seen.length;
	const large = JSON.stringify({ name: "x".repeat(450_000) });
	await rest.locator(".rest-body").evaluate((area: HTMLTextAreaElement, text) => {
		area.value = text;
		area.dispatchEvent(new InputEvent("input", { bubbles: true }));
	}, large);
	for (let count = 1; count <= 13; count++) {
		await rest.getByRole("button", { name: "Send" }).click();
		await expect.poll(() => api.seen.length).toBe(sent + count);
		await expect(rest.getByRole("button", { name: "Send" })).toBeEnabled();
	}
	await expect(rest.locator(".rest-status")).toHaveText("201 Created");
	await saved.click();

	await saved.hover();
	await saved.getByRole("button", { name: "Delete", exact: true }).click();
	await expect(saved).toBeVisible();
	await saved.getByRole("button", { name: "Delete?" }).click();
	await expect(saved).toHaveCount(0);
	expect(errors).toEqual([]);
});
