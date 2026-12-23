import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { installSample } from "./install.js";
import { launch, stubOpenDialog, tempDir } from "./launch.js";
import { expectFitsSidePanel } from "./narrow.js";
import { cleanup, test } from "./test.js";
import { fakeSoap } from "./api-fakes.js";

test("a SOAP test case is given to someone as a file, and what comes back patches it", async () => {
	const soap = await fakeSoap();
	cleanup.push(soap.close);
	const folder = await tempDir("share");
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	const client = await installSample(app, page, "soap-client", "client", "SOAP");
	const envelope = (a: number, password: string) =>
		`<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:c="http://acme.example/calc"><soapenv:Header><Password>${password}</Password></soapenv:Header><soapenv:Body><c:Add><c:intA>${a}</c:intA><c:intB>1</c:intB></c:Add></soapenv:Body></soapenv:Envelope>`;
	const project = `<con:soapui-project name="P" xmlns:con="http://eviware.com/soapui/config"><con:interface name="Calc" soapVersion="1_1"><con:operation name="Add" action="http://acme.example/calc/Add"/></con:interface><con:testSuite name="Sums"><con:testCase name="One"><con:testStep type="request" name="Add"><con:config><con:interface>Calc</con:interface><con:operation>Add</con:operation><con:request><con:endpoint>${soap.wsdl.replace("?wsdl", "")}</con:endpoint><con:request><![CDATA[${envelope(4, "0wn")}]]></con:request></con:request></con:config></con:testStep></con:testCase></con:testSuite></con:soapui-project>`;
	await client.getByRole("button", { name: "Tests" }).click();
	const importFile = async (name: string, text: string) => {
		await client.getByRole("button", { name: "Import a SoapUI project" }).click();
		await client.locator('.soap-import-dialog input[type="file"]').setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
	};
	await importFile("p.xml", project);
	await client.getByRole("button", { name: "Import the project" }).click();
	await client.locator('.soap-test-tree [data-case="One"]').click();
	await client.getByRole("button", { name: "Share", exact: true }).click();
	const share = client.locator(".share-dialog");
	await stubOpenDialog(app, [folder]);
	await share.getByRole("button", { name: "Save to a folder" }).click();
	await expect(share.getByRole("status")).toContainText("One.kalem-test.json");
	await share.getByRole("button", { name: "Close" }).click();
	const text = await readFile(join(folder, "One.kalem-test.json"), "utf8");
	expect(text).not.toContain("0wn");

	const file = JSON.parse(text);
	file.cases[0].steps[0].envelope = envelope(6, "");
	file.cases[0].steps.push({ id: "wait", type: "delay", name: "Wait", ms: 1 });
	await importFile("One.kalem-test.json", JSON.stringify(file));
	await expect(share.locator(".share-change")).toHaveCount(2);
	await expect(share.locator('[data-part="envelope"]')).not.toContainText("0wn");
	await expectFitsSidePanel(client, "SOAP patch");
	await share.getByRole("button", { name: "Apply 2 changes" }).click();
	await client.getByRole("button", { name: "Run test case" }).click();
	await expect(client.locator(".soap-test-verdict")).toHaveText("Passed");
	expect(soap.seen.at(-1)?.body).toContain("<c:intA>6</c:intA>");
	expect(soap.seen.at(-1)?.body).toContain("<Password>0wn</Password>");
	expect(errors).toEqual([]);
});
