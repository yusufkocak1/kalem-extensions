import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { fakeApi } from "./api-fakes.js";
import { installSample } from "./install.js";
import { launch, tempDir } from "./launch.js";
import { cleanup, test } from "./test.js";

const pasteInto = async (
	frame: import("@playwright/test").FrameLocator,
	selector: string,
	text: string,
) =>
	frame.locator(selector).evaluate((input, value) => {
		const data = new DataTransfer();
		data.setData("text/plain", value);
		input.dispatchEvent(
			new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
		);
	}, text);

test("the REST client imports a request copied from the browser as cURL, fetch or a Postman collection", async () => {
	const api = await fakeApi();
	cleanup.push(api.close);
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1400, height: 900 });
	const rest = await installSample(app, page, "rest-client", "client", "REST");

	await rest.getByRole("button", { name: "Import" }).click();
	const dialog = rest.locator(".rest-dialog");
	await dialog.getByLabel("Text to import").fill(`curl '${api.url}/users' \\
  -H 'accept: application/json' \\
  -H 'authorization: Bearer abc' \\
  -H 'content-type: application/json' \\
  -H 'sec-ch-ua: "Chromium";v="130"' \\
  -H 'user-agent: Mozilla/5.0' \\
  --data-raw $'{"name":"Ay\\u015fe","note":"it\\'s"}'`);
	await expect(dialog.locator(".rest-import-found")).toContainText("cURL");
	await expect(dialog.locator(".rest-import-list .k-list-item")).toHaveCount(1);
	await dialog.getByRole("button", { name: "Open", exact: true }).click();

	await expect(rest.getByLabel("Method")).toHaveValue("POST");
	await expect(rest.getByLabel("URL")).toHaveValue(`${api.url}/users`);
	await rest.getByRole("tab", { name: /Body/ }).click();
	await expect(rest.locator(".rest-body")).toHaveValue(
		'{\n  "name": "Ayşe",\n  "note": "it\'s"\n}',
	);
	await rest.getByRole("tab", { name: /Auth/ }).click();
	await expect(rest.locator(".rest-auth input")).toHaveValue("abc");
	await rest
		.getByRole("tab", { name: /Headers/ })
		.first()
		.click();
	await expect(rest.locator('.k-kv input[data-col="key"]')).toHaveCount(2);
	await expect(rest.locator('.k-kv input[data-col="key"]').first()).toHaveValue("accept");
	await rest.getByRole("button", { name: "Send" }).click();
	await expect(rest.locator(".rest-status")).toHaveText("201 Created");
	expect(api.seen.at(-1)?.headers.authorization).toBe("Bearer abc");
	expect(JSON.parse(api.seen.at(-1)?.body ?? "{}")).toEqual({ name: "Ayşe", note: "it's" });

	await rest.getByRole("button", { name: "New request" }).click();
	await pasteInto(
		rest,
		".rest-url",
		`fetch("${api.url}/users?page=3", {\n  "headers": { "authorization": "Bearer s3cret" },\n  "body": null,\n  "method": "GET"\n});`,
	);
	await expect(rest.getByLabel("URL")).toHaveValue(`${api.url}/users?page=3`);
	await rest.getByRole("button", { name: "Send" }).click();
	await expect(rest.locator(".rest-status")).toHaveText("200 OK");
	expect(api.seen.at(-1)?.url).toBe("/users?page=3");

	const collection = {
		info: {
			name: "Acme",
			schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
		},
		variable: [{ key: "baseUrl", value: api.url }],
		item: [
			{
				name: "Users",
				item: [
					{
						name: "List",
						request: {
							method: "GET",
							url: { raw: "{{baseUrl}}/users" },
							auth: { type: "bearer", bearer: [{ key: "token", value: "s3cret" }] },
						},
					},
					{
						name: "Create",
						request: {
							method: "POST",
							url: "{{baseUrl}}/users",
							body: { mode: "raw", raw: '{"name":"Can"}', options: { raw: { language: "json" } } },
						},
					},
				],
			},
		],
	};
	const file = join(await tempDir("postman"), "acme.postman_collection.json");
	await writeFile(file, JSON.stringify(collection));
	await rest.getByRole("button", { name: "Import" }).click();
	await dialog.getByLabel("Choose a file").setInputFiles(file);
	await expect(dialog.locator(".rest-import-found")).toContainText("Postman");
	await expect(dialog.locator(".rest-import-found")).toContainText("1 variables");
	await dialog.getByRole("button", { name: "Add 2 to the collection" }).click();
	await expect(rest.locator('.rest-list [data-request="Users / List"]')).toBeVisible();
	await expect(rest.locator('.rest-list [data-request="Users / Create"]')).toBeVisible();
	await expect(rest.locator(".rest-env option:checked")).toHaveText("Acme");
	await rest.locator('.rest-list [data-request="Users / List"]').click();
	await rest.getByRole("button", { name: "Send" }).click();
	await expect(rest.locator(".rest-status")).toHaveText("200 OK");
	expect(api.seen.at(-1)?.headers.authorization).toBe("Bearer s3cret");
	expect(errors).toEqual([]);
});
