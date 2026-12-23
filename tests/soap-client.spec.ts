import { expect } from "@playwright/test";
import { fakeSoap } from "./api-fakes.js";
import { installSample } from "./install.js";
import { launch } from "./launch.js";
import { cleanup, test } from "./test.js";

test("the SOAP client reads a WSDL, makes sample requests from its schema, and calls it over SOAP 1.1 and 1.2", async () => {
	const soap = await fakeSoap();
	cleanup.push(soap.close);
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1400, height: 900 });
	const client = await installSample(app, page, "soap-client", "client", "SOAP");

	await expect(client.locator(".soap-main")).toContainText("Load a WSDL");
	await client.getByLabel("WSDL address").fill(soap.wsdl);
	await client.getByRole("button", { name: "Load", exact: true }).click();
	await expect(client.locator(".soap-wsdl-head")).toContainText("Calculator");
	await expect(client.locator(".soap-port-head")).toHaveCount(2);
	await expect(client.locator(".soap-port-head").nth(1)).toContainText("SOAP 1.2");

	await client.locator('.soap-ops [data-operation="CreateOrder"]').first().click();
	const editor = client.locator(".soap-editor-input");
	await expect(editor).toHaveValue(/<ns1:CreateOrder>/);
	const sample = await editor.inputValue();
	expect(sample).toContain('xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"');
	expect(sample).toContain('xmlns:ns1="http://acme.example/calc"');
	expect(sample).toContain("<ns1:customer>");
	expect(sample).toContain("<!--Optional:-->");
	expect(sample).toContain("<!--Zero or more repetitions:-->");
	expect(sample).toContain("<ns1:quantity>0</ns1:quantity>");
	expect(sample).toContain("<ns1:priority>low</ns1:priority>");
	expect(sample).toContain("<ns1:dueDate>2026-01-01</ns1:dueDate>");
	await expect(client.locator(".soap-editor-shade .tok-tag").first()).toBeVisible();

	await client.locator('.soap-ops [data-operation="Add"]').first().click();
	const add = (await editor.inputValue())
		.replace("<ns1:intA>0</ns1:intA>", "<ns1:intA>2</ns1:intA>")
		.replace("<ns1:intB>0</ns1:intB>", "<ns1:intB>3</ns1:intB>");
	await editor.fill(add);
	await client.getByRole("button", { name: "Send" }).click();
	await expect(client.locator(".soap-status")).toHaveText("200 OK");
	await expect(client.locator(".soap-response")).toContainText("<AddResult>5</AddResult>");
	expect(soap.seen.at(-1)?.headers.soapaction).toBe('"http://acme.example/calc/Add"');
	expect(soap.seen.at(-1)?.headers["content-type"]).toBe("text/xml; charset=utf-8");

	await client.locator(".soap-ops").nth(1).locator('[data-operation="Divide"]').click();
	await expect(client.locator(".soap-version")).toHaveValue("1.2");
	await expect(editor).toHaveValue(/www\.w3\.org\/2003\/05\/soap-envelope/);
	await client.getByRole("button", { name: "Send" }).click();
	await expect(client.locator(".soap-status")).toHaveText("500 Internal Server Error");
	await expect(client.locator(".soap-fault")).toContainText("Division by zero");
	expect(soap.seen.at(-1)?.headers["content-type"]).toBe(
		'application/soap+xml; charset=utf-8; action="http://acme.example/calc/Divide"',
	);
	expect(errors).toEqual([]);
});
