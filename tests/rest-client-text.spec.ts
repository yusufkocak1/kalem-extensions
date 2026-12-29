import { expect } from "@playwright/test";
import { fakeApi } from "./api-fakes.js";
import { installSample } from "./install.js";
import { launch } from "./launch.js";
import { expectFitsSidePanel } from "./narrow.js";
import { cleanup, test } from "./test.js";

test("the REST client searches and beautifies a request's body, and searches its response", async () => {
	const api = await fakeApi();
	cleanup.push(api.close);
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	const rest = await installSample(app, page, "rest-client", "client", "REST");
	const request = rest.locator(".rest-pane").first();
	const answer = rest.locator(".rest-response-pane");

	await rest.getByLabel("Method").selectOption("POST");
	await rest.getByLabel("URL").fill(`${api.url}/users`);
	await rest.getByRole("tab", { name: /Body/ }).click();
	await expect(request.getByRole("button", { name: "Beautify" })).toBeHidden();
	await rest.getByRole("button", { name: "JSON" }).click();
	const body = rest.locator(".rest-body");
	await body.fill('{"id":{{id}},"name":"Işık","big":9007199254740993}');
	await request.getByRole("button", { name: "Beautify" }).click();
	await expect(body).toHaveValue('{\n  "id": {{id}},\n  "name": "Işık",\n  "big": 9007199254740993\n}');
	await expect(rest.locator(".rt-editor-shade .tok-key").first()).toHaveText('"id"');

	await body.click();
	await page.keyboard.press("ControlOrMeta+f");
	const find = request.getByRole("searchbox", { name: "Search in the text" });
	await expect(find).toBeFocused();
	await find.fill("IŞIK");
	await expect(request.locator(".find-count")).toHaveText("1/1");
	await body.fill('{"name":"ışık", "other":"ışık"}');
	await expect(request.locator(".find-count")).toHaveText("1/2");
	await find.press("Escape");

	await body.fill('{"name":\n"Zeynep",}');
	await request.getByRole("button", { name: "Beautify" }).click();
	await expect(rest.locator(".rest-notice")).toContainText("This is not valid JSON: look at line 2.");
	await rest.getByRole("button", { name: "XML" }).click();
	await body.fill("<a><b>1</b></a>");
	await request.getByRole("button", { name: "Beautify" }).click();
	await expect(body).toHaveValue("<a>\n  <b>1</b>\n</a>");

	await rest.getByRole("tab", { name: /Auth/ }).click();
	await expect(request.getByRole("button", { name: "Beautify" })).toBeHidden();
	await rest.getByRole("button", { name: "Bearer" }).click();
	await rest.locator(".rest-auth input").fill("s3cret");
	await rest.getByLabel("Method").selectOption("GET");
	await rest.getByRole("button", { name: "Send" }).click();
	await expect(rest.locator(".rest-response")).toContainText('"name": "Ayşe Yılmaz"');
	await answer.getByRole("tab", { name: /Headers/ }).click();
	await answer.getByRole("button", { name: /^Search in the text/ }).click();
	await answer.getByRole("searchbox").fill("yilmaz");
	await expect(answer.locator(".find-count")).toHaveText(/^1\/\d+$/);
	await expectFitsSidePanel(rest, "REST search");

	await rest.locator(".rest-name").fill("Users");
	await rest.getByRole("button", { name: "More" }).click();
	await rest.getByRole("menuitem", { name: "Add to test" }).click();
	await rest.locator(".rt-add-dialog").getByRole("button", { name: "Add", exact: true }).click();
	const step = rest.locator(".rt-pane").first();
	await step.getByRole("tab", { name: /Body/ }).click();
	await step.locator(".rt-editor-input").fill("<a><b>1</b><b>2</b></a>");
	await step.getByRole("button", { name: "Beautify" }).click();
	await expect(step.locator(".rt-editor-input")).toHaveValue("<a>\n  <b>1</b>\n  <b>2</b>\n</a>");
	await step.getByRole("button", { name: /^Search in the text/ }).click();
	await step.getByRole("searchbox").fill("<b>");
	await expect(step.locator(".find-count")).toHaveText("1/2");
	await rest.getByRole("button", { name: "Run step" }).click();
	const result = rest.locator(".rt-response-pane");
	await result.getByRole("button", { name: /^Search in the text/ }).click();
	await result.getByRole("searchbox").fill("yılmaz");
	await expect(result.locator(".find-count")).toHaveText(/^1\/\d+$/);
	await expectFitsSidePanel(rest, "REST step search");
	expect(errors).toEqual([]);
});
