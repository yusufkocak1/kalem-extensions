import { expect } from "@playwright/test";
import { fakeSoap } from "./api-fakes.js";
import { installSample } from "./install.js";
import { launch } from "./launch.js";
import { expectFitsSidePanel } from "./narrow.js";
import { cleanup, test } from "./test.js";

test("the SOAP client searches and beautifies a request's text, and searches its response", async () => {
	const soap = await fakeSoap();
	cleanup.push(soap.close);
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	const client = await installSample(app, page, "soap-client", "client", "SOAP");
	await client.getByLabel("WSDL address").fill(soap.wsdl);
	await client.getByRole("button", { name: "Load", exact: true }).click();
	await client.locator('.soap-ops [data-operation="Add"]').first().click();

	const editor = client.locator(".soap-editor-input");
	const request = client.locator(".soap-pane").first();
	const answer = client.locator(".soap-response-pane");
	const find = request.getByRole("searchbox", { name: "Search in the text" });
	const count = request.locator(".find-count");
	await editor.click();
	await page.keyboard.press("ControlOrMeta+f");
	await expect(find).toBeFocused();
	await find.fill("NS1:INT");
	await expect(count).toHaveText("1/4");
	await find.press("Enter");
	await find.press("Enter");
	await expect(count).toHaveText("3/4");
	await find.press("Shift+Enter");
	await expect(count).toHaveText("2/4");
	await find.press("Escape");
	await expect(find).toBeHidden();
	await expect(editor).toBeFocused();
	expect(await editor.evaluate((area: HTMLTextAreaElement) => area.value.slice(area.selectionStart, area.selectionEnd))).toBe("ns1:int");

	const oneLine = (await editor.inputValue())
		.replace(/\s*\n\s*/g, "")
		.replace("<ns1:intA>0</ns1:intA>", "<ns1:intA>2</ns1:intA><ns1:note><![CDATA[a <b> c]]></ns1:note>")
		.replace("<ns1:intB>0</ns1:intB>", "<ns1:intB>3</ns1:intB>");
	await editor.fill(oneLine);
	await request.getByRole("button", { name: "Beautify" }).click();
	await expect(editor).toHaveValue(/\n {6}<ns1:Add>\n {9}<ns1:intA>2<\/ns1:intA>\n {9}<ns1:note><!\[CDATA\[a <b> c\]\]><\/ns1:note>\n/);
	await page.keyboard.press("ControlOrMeta+z");
	await expect(editor).toHaveValue(oneLine);
	await page.keyboard.press("ControlOrMeta+Shift+z");
	await expect(editor).toHaveValue(/\n {6}<ns1:Add>\n/);

	const good = await editor.inputValue();
	await editor.fill(good.replace("</ns1:intB>", "</ns1:intC>"));
	await request.getByRole("button", { name: "Beautify" }).click();
	await expect(client.locator(".soap-toast")).toContainText(/not valid XML: look at line \d+/);
	await editor.fill(good);

	await client.getByRole("button", { name: "Send" }).click();
	await expect(client.locator(".soap-response")).toContainText("<AddResult>5</AddResult>");
	await client.getByRole("button", { name: "Tree", exact: true }).click();
	await answer.getByRole("button", { name: /^Search in the text/ }).click();
	await answer.getByRole("searchbox").fill("addresult");
	await expect(answer.locator(".find-count")).toHaveText("1/2");
	await client.getByRole("button", { name: "Raw", exact: true }).click();
	await expect(answer.locator(".find-count")).toHaveText("1/2");
	await answer.getByRole("searchbox").fill("nowhere");
	await expect(answer.locator(".find-count")).toHaveText("No results");
	await expectFitsSidePanel(client, "SOAP search");

	await client.getByRole("button", { name: "Add to test case" }).click();
	await client.locator(".soap-add-dialog").getByRole("button", { name: "Add", exact: true }).click();
	await client.getByRole("button", { name: "Run step" }).click();
	const step = client.locator(".soap-tests-main");
	const stepRequest = step.locator(".soap-pane").first();
	await stepRequest.getByRole("tab", { name: "Envelope" }).click();
	await stepRequest.getByRole("button", { name: /^Search in the text/ }).click();
	await stepRequest.getByRole("searchbox").fill("ns1:intA");
	await expect(stepRequest.locator(".find-count")).toHaveText("1/2");
	const stepEditor = step.locator(".soap-editor-input");
	await stepEditor.fill(oneLine);
	await stepRequest.getByRole("button", { name: "Beautify" }).click();
	await expect(stepEditor).toHaveValue(good);
	const result = step.locator(".soap-response-pane");
	await result.getByRole("button", { name: /^Search in the text/ }).click();
	await result.getByRole("searchbox").fill("AddResult");
	await expect(result.locator(".find-count")).toHaveText("1/2");
	await expectFitsSidePanel(client, "SOAP step search");
	expect(errors).toEqual([]);
});
