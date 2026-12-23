import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { calculatorWsdl, fakeSoap } from "./api-fakes.js";
import { installSample } from "./install.js";
import { launch, tempDir } from "./launch.js";
import { cleanup, test } from "./test.js";

test("the SOAP client imports a call copied as cURL, into the loaded WSDL's operation or on its own, and a WSDL as text", async () => {
	const soap = await fakeSoap();
	cleanup.push(soap.close);
	const endpoint = soap.wsdl.replace("?wsdl", "");
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1400, height: 900 });
	const client = await installSample(app, page, "soap-client", "client", "SOAP");
	const envelope = (a: number, b: number) =>
		`<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ns1="http://acme.example/calc"><soapenv:Body><ns1:Add><ns1:intA>${a}</ns1:intA><ns1:intB>${b}</ns1:intB></ns1:Add></soapenv:Body></soapenv:Envelope>`;
	const curl = (a: number, b: number) =>
		`curl '${endpoint}' -H 'Content-Type: text/xml; charset=utf-8' -H 'SOAPAction: "http://acme.example/calc/Add"' -H 'Authorization: Basic YWRtaW46cHc=' -H 'X-Correlation-Id: 7' --data-raw '${envelope(a, b)}'`;

	await client.getByRole("button", { name: "Import", exact: true }).click();
	const dialog = client.locator(".soap-dialog");
	await dialog.getByLabel("Text to import").fill(curl(4, 5));
	await expect(dialog.locator(".soap-import-found")).toContainText("Kept under Imported requests");
	await dialog.getByRole("button", { name: "Open", exact: true }).click();
	await expect(client.locator(".soap-wsdl-head")).toContainText("Imported requests");
	await expect(client.getByLabel("Endpoint")).toHaveValue(endpoint);
	await expect(client.locator(".soap-editor-input")).toHaveValue(/<ns1:intA>4<\/ns1:intA>/);
	await client.getByRole("button", { name: "Send" }).click();
	await expect(client.locator(".soap-response")).toContainText("<AddResult>9</AddResult>");
	expect(soap.seen.at(-1)?.headers.soapaction).toBe('"http://acme.example/calc/Add"');
	expect(soap.seen.at(-1)?.headers.authorization).toBe("Basic YWRtaW46cHc=");
	expect(soap.seen.at(-1)?.headers["x-correlation-id"]).toBe("7");

	await client.getByRole("button", { name: "Add a service" }).click();
	await client.getByLabel("WSDL address").fill(soap.wsdl);
	await client.getByRole("button", { name: "Load", exact: true }).click();
	await expect(client.locator(".soap-wsdl-head")).toContainText("Calculator");
	await client.getByRole("button", { name: "Import", exact: true }).click();
	await dialog.getByLabel("Text to import").fill(curl(10, 20));
	await expect(dialog.locator(".soap-import-found")).toContainText(
		"Opens in the loaded WSDL's Add operation",
	);
	await dialog.getByRole("button", { name: "Open in Add" }).click();
	await expect(
		client.locator('.soap-ops [data-operation="Add"][aria-selected="true"]'),
	).toHaveCount(1);
	await expect(client.locator(".soap-editor-input")).toHaveValue(/<ns1:intA>10<\/ns1:intA>/);
	await client.getByRole("button", { name: "Send" }).click();
	await expect(client.locator(".soap-response")).toContainText("<AddResult>30</AddResult>");

	const file = join(await tempDir("wsdl"), "Calculator.wsdl");
	await writeFile(file, calculatorWsdl(endpoint));
	await client.getByRole("button", { name: "Import", exact: true }).click();
	await dialog.getByLabel("Choose a file").setInputFiles(file);
	await expect(dialog.locator(".soap-import-found")).toContainText("WSDL");
	await dialog.getByRole("button", { name: "Open the WSDL" }).click();
	await expect(client.locator(".soap-port-head")).toHaveCount(2);
	await expect(client.getByLabel("WSDL address")).toHaveValue("");
	expect(errors).toEqual([]);
});
