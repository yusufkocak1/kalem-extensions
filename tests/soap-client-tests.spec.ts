import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { expect } from "@playwright/test";
import { fakeSoap } from "./api-fakes.js";
import { fakeClaude } from "./fake-claude.js";
import { installSample, showAssistant } from "./install.js";
import { clickMenu, launch, tempDir } from "./launch.js";
import { expectFitsSidePanel } from "./narrow.js";
import { expectReadable } from "./readable.js";
import { cleanup, test } from "./test.js";

/** What the extension has on the disk, its packed values as their pieces. */
const keptText = async (userData: string): Promise<string> => {
	const file = await readFile(join(userData, "extensions", "data", "kalem.soap-client.json"), "utf8").catch(() => "{}");
	return Object.values(JSON.parse(file) as Record<string, { packed?: number; data?: string }>)
		.map((value) =>
			value?.packed === 1
				? gunzipSync(Buffer.from(value.data ?? "", "base64")).toString("utf8")
				: JSON.stringify(value),
		)
		.join("\n");
};
const keeps = async (userData: string, texts: readonly string[]): Promise<boolean> => {
	const kept = await keptText(userData);
	return texts.every((text) => kept.includes(text));
};
const reopen = async (userData: string) => {
	const again = await launch({ userData });
	await again.page.setViewportSize({ width: 1500, height: 950 });
	await clickMenu(again.app, "Extensions", "SOAP Client", "Open SOAP Client");
	await again.page.evaluate(() => {
		(document.querySelector(".tool-dock.dock-bottom") as HTMLElement).style.height = "560px";
	});
	return { ...again, client: again.page.frameLocator('iframe.ext-pane-frame[title="SOAP"]') };
};
test("the SOAP client's test suites run their steps with properties, transfers and assertions", async () => {
	const soap = await fakeSoap();
	cleanup.push(soap.close);
	const { app, page, errors, userData } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	const client = await installSample(app, page, "soap-client", "client", "SOAP");

	await client.getByLabel("WSDL address").fill(soap.wsdl);
	await client.getByRole("button", { name: "Load", exact: true }).click();
	await client.locator('.soap-ops [data-operation="Add"]').first().click();
	const editor = client.locator(".soap-editor-input");
	const add = (await editor.inputValue())
		.replace("<ns1:intA>0</ns1:intA>", "<ns1:intA>${#TestCase#a}</ns1:intA>")
		.replace("<ns1:intB>0</ns1:intB>", "<ns1:intB>${b}</ns1:intB>");
	await editor.fill(add);

	await client.getByRole("button", { name: "Add to test case" }).click();
	const dialog = client.locator(".soap-add-dialog");
	await expect(dialog.getByLabel("New test suite's name")).toHaveValue("Calculator TestSuite");
	await expect(dialog.getByLabel("New test case's name")).toHaveValue("Add TestCase");
	await dialog.getByRole("button", { name: "Add", exact: true }).click();

	await expect(client.locator('.soap-view-switch [data-view="tests"]')).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(client.locator('.soap-test-tree [data-step="Add"]')).toHaveAttribute(
		"aria-selected",
		"true",
	);
	await expect(client.locator('.soap-assert-card[data-assertion="notFault"]')).toBeVisible();
	await client.getByLabel("Assertion to add").selectOption("xpath");
	await client.getByRole("button", { name: "Add assertion" }).click();
	const xpath = client.locator('.soap-assert-card[data-assertion="xpath"]');
	await xpath.getByLabel("XPath").fill("//ns1:AddResult");
	await xpath.getByLabel("Expected").fill("5");

	await client.locator('.soap-test-tree [data-case="Add TestCase"]').click();
	await client.locator('.k-kv input[data-col="key"]').first().fill("a");
	await client.locator('.k-kv input[data-col="value"]').first().fill("2");

	const addStep = async (option: string) => {
		await client.getByLabel("Step to add").selectOption({ label: option });
		await client.getByRole("button", { name: "Add step" }).click();
	};
	await addStep("CalculatorSoap › CreateOrder");
	await client.locator('.soap-test-tree [data-case="Add TestCase"]').click();
	await addStep("Property transfer");
	const transfer = client.locator('.soap-assert-card[data-transfer="0"]');
	await expect(transfer.getByLabel("Source step")).toHaveValue(/.+/);
	await transfer.getByLabel("XPath").fill("//ns1:orderId");
	await transfer.getByLabel("Property").fill("orderId");

	await client.locator('.soap-test-tree [data-case="Add TestCase"]').click();
	await addStep("CalculatorSoap12 › Divide");
	await client.getByRole("tab", { name: "Headers" }).click();
	await client.locator('.k-kv input[data-col="key"]').first().fill("X-Order");
	await client.locator('.k-kv input[data-col="value"]').first().fill("${orderId}");

	await client.locator('.soap-test-tree [data-suite="Calculator TestSuite"]').click();
	await client.locator('.k-kv input[data-col="key"]').first().fill("b");
	await client.locator('.k-kv input[data-col="value"]').first().fill("3");
	await client.getByRole("button", { name: "Run suite" }).click();

	await expect(client.locator(".soap-test-verdict")).toHaveText("Failed");
	await expect(client.locator(".soap-test-summary")).toContainText("0 of 1 test case passed");
	const tree = client.locator(".soap-test-tree");
	await expect(tree.locator('[data-step="Add"] .k-dot')).toHaveAttribute("data-status", "pass");
	await expect(tree.locator('[data-step="CreateOrder"] .k-dot')).toHaveAttribute(
		"data-status",
		"pass",
	);
	await expect(tree.locator('[data-step="Property transfer"] .k-dot')).toHaveAttribute(
		"data-status",
		"pass",
	);
	await expect(tree.locator('[data-step="Divide"] .k-dot')).toHaveAttribute("data-status", "fail");

	const addCall = soap.seen.find((each) => each.body.includes("Add>"));
	expect(addCall?.body).toContain("<ns1:intA>2</ns1:intA>");
	expect(addCall?.body).toContain("<ns1:intB>3</ns1:intB>");
	expect(soap.seen.at(-1)?.headers["x-order"]).toBe("ORD-2026-0042");

	await tree.locator('[data-step="Property transfer"]').click();
	await expect(client.locator(".soap-step-result")).toContainText("orderId = ORD-2026-0042");

	await tree.locator('[data-step="Divide"]').click();
	await expect(client.locator(".soap-test-verdict")).toHaveText("Failed");
	await expect(client.locator('.soap-assert-results [data-status="fail"]')).toContainText(
		"Division by zero",
	);

	await tree.locator('[data-step="Add"]').click();
	await client.getByRole("button", { name: "Run step" }).click();
	await expect(client.locator(".soap-test-verdict")).toHaveText("Passed");
	await expect(client.locator('.soap-assert-results [data-status="pass"]')).toHaveCount(2);
	expect((await client.locator(".soap-response-pane > .soap-response-head").boundingBox())?.height).toBeLessThan(40);
	await expect(client.locator(".soap-assert-results")).toContainText("XPath gives “5”");
	expect(errors).toEqual([]);
	// Closing before the suites reach the disk loses the last of them.
	await expect
		.poll(() => keeps(userData, ["X-Order", "${orderId}", "Divide", "//ns1:AddResult"]), {
			timeout: 15_000,
		})
		.toBe(true);
	// Which step is open is kept a moment after it opens.
	await page.waitForTimeout(800);
	await app.close();

	const { client: reopened } = await reopen(userData);
	// It opens where it was left: on the step it ran last.
	await expect(reopened.getByRole("button", { name: "Tests" })).toHaveAttribute("aria-pressed", "true");
	await expect(reopened.locator('.soap-test-tree [data-step="Add"]')).toHaveAttribute("aria-selected", "true");
	await reopened.locator('.soap-test-tree [data-step="Divide"]').click();
	await reopened.getByRole("tab", { name: "Headers" }).click();
	await expect(reopened.locator('.k-kv input[data-col="value"]').first()).toHaveValue("${orderId}");
	await reopened
		.getByRole("tab", { name: /Assertions/ })
		.first()
		.click();
	await expect(reopened.locator(".soap-assert-card")).toHaveCount(1);
});

const soapUiProject = (endpoint: string): string => {
	const env11 = (body: string) =>
		`<![CDATA[<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ns1="http://acme.example/calc"><soapenv:Header/><soapenv:Body>${body}</soapenv:Body></soapenv:Envelope>]]>`;
	const headers = (key: string, value: string) =>
		`<con:settings><con:setting id="com.eviware.soapui.impl.wsdl.WsdlRequest@request-headers">&lt;xml-fragment xmlns:con="http://eviware.com/soapui/config">\n  &lt;con:entry key="${key}" value="${value}"/>\n&lt;/xml-fragment></con:setting></con:settings>`;
	const request = (
		iface: string,
		operation: string,
		body: string,
		assertions: string,
		extra = "<con:settings/>",
	) =>
		`<con:config xsi:type="con:RequestStep" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><con:interface>${iface}</con:interface><con:operation>${operation}</con:operation><con:request name="${operation}" id="r">${extra}<con:encoding>UTF-8</con:encoding><con:endpoint>${endpoint}</con:endpoint><con:request>${body}</con:request>${assertions}<con:credentials><con:authType>No Authorization</con:authType></con:credentials><con:jmsConfig JMSDeliveryMode="PERSISTENT"/><con:wsaConfig mustUnderstand="NONE" version="200508"/><con:wsrmConfig version="1.2"/></con:request></con:config>`;
	return `<?xml version="1.0" encoding="UTF-8"?>
<con:soapui-project id="p" activeEnvironment="Default" name="Calculator" resourceRoot="" soapui-version="5.7.2" xmlns:con="http://eviware.com/soapui/config"><con:settings/>
<con:interface xsi:type="con:WsdlInterface" id="i1" wsaVersion="NONE" name="CalculatorSoap" type="wsdl" bindingName="{http://acme.example/calc}CalculatorSoap" soapVersion="1_1" anonymous="optional" definition="${endpoint}?wsdl" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><con:settings/><con:definitionCache type="TEXT" rootPart="${endpoint}?wsdl"><con:part><con:url>${endpoint}?wsdl</con:url><con:content><![CDATA[<wsdl:definitions/>]]></con:content><con:type>http://schemas.xmlsoap.org/wsdl/</con:type></con:part></con:definitionCache><con:endpoints><con:endpoint>${endpoint}</con:endpoint></con:endpoints>
<con:operation id="o1" isOneWay="false" action="http://acme.example/calc/Add" name="Add" bindingOperationName="Add" type="Request-Response" inputName="" receivesAttachments="false" sendsAttachments="false" anonymous="optional"><con:settings/><con:call id="c1" name="Request 1"><con:settings/><con:encoding>UTF-8</con:encoding><con:endpoint>${endpoint}</con:endpoint><con:request>${env11("<ns1:Add><ns1:intA>1</ns1:intA><ns1:intB>1</ns1:intB></ns1:Add>")}</con:request><con:credentials><con:authType>No Authorization</con:authType></con:credentials></con:call></con:operation>
<con:operation id="o2" isOneWay="false" action="http://acme.example/calc/CreateOrder" name="CreateOrder" bindingOperationName="CreateOrder" type="Request-Response" inputName="" receivesAttachments="false" sendsAttachments="false" anonymous="optional"><con:settings/></con:operation></con:interface>
<con:interface xsi:type="con:WsdlInterface" id="i2" wsaVersion="NONE" name="CalculatorSoap12" type="wsdl" soapVersion="1_2" anonymous="optional" definition="${endpoint}?wsdl" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><con:settings/><con:endpoints><con:endpoint>${endpoint}</con:endpoint></con:endpoints><con:operation id="o3" isOneWay="false" action="http://acme.example/calc/Divide" name="Divide" bindingOperationName="Divide" type="Request-Response" inputName="" anonymous="optional"><con:settings/></con:operation></con:interface>
<con:testSuite id="s1" name="Calculator TestSuite"><con:settings/><con:runType>SEQUENTIAL</con:runType>
<con:testCase id="tc1" failOnError="false" failTestCaseOnErrors="true" keepSession="false" maxResults="0" name="Order flow" searchProperties="true"><con:settings/>
<con:testStep type="request" name="Add" id="st1"><con:settings/>${request(
		"CalculatorSoap",
		"Add",
		env11(
			"<ns1:Add><ns1:intA>${#TestCase#a}</ns1:intA><ns1:intB>${#Project#b}</ns1:intB></ns1:Add>",
		),
		`<con:assertion type="SOAP Response" id="a1" name="SOAP Response"/><con:assertion type="XPath Match" id="a2" name="XPath Match"><con:configuration><path>declare namespace ns='http://acme.example/calc';
//ns:AddResult</path><content>5</content><allowWildcards>false</allowWildcards><ignoreNamspaceDifferences>false</ignoreNamspaceDifferences><ignoreComments>false</ignoreComments></con:configuration></con:assertion><con:assertion type="Simple Contains" id="a3" name="Contains"><con:configuration><token>addresult</token><ignoreCase>true</ignoreCase><useRegEx>false</useRegEx></con:configuration></con:assertion><con:assertion type="Response SLA Assertion" id="a4" name="Response SLA"><con:configuration><SLA>5000</SLA></con:configuration></con:assertion><con:assertion type="GroovyScriptAssertion" id="a5" name="Script Assertion"><con:configuration><scriptText>assert true</scriptText></con:configuration></con:assertion>`,
	)}</con:testStep>
<con:testStep type="request" name="CreateOrder" id="st2"><con:settings/>${request("CalculatorSoap", "CreateOrder", env11("<ns1:CreateOrder><ns1:customer>Ada</ns1:customer></ns1:CreateOrder>"), '<con:assertion type="Valid HTTP Status Codes" id="a6" name="Valid HTTP Status Codes"><con:configuration><codes>200</codes></con:configuration></con:assertion>')}</con:testStep>
<con:testStep type="properties" name="Props" id="st3"><con:settings/><con:config xsi:type="con:PropertiesStep" saveFirst="true" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><con:properties><con:property><con:name>orderId</con:name><con:value/></con:property></con:properties></con:config></con:testStep>
<con:testStep type="transfer" name="Transfer orderId" id="st4"><con:settings/><con:config xsi:type="con:PropertyTransfersStep" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><con:transfers setNullOnMissingSource="true" transferTextContent="true" failOnError="true" ignoreEmpty="false" transferToAll="false" entitize="false" transferChildNodes="false"><con:name>orderId</con:name><con:sourceType>Response</con:sourceType><con:sourceStep>CreateOrder</con:sourceStep><con:sourcePath>declare namespace ns='http://acme.example/calc';
//ns:orderId</con:sourcePath><con:targetType>orderId</con:targetType><con:targetStep>Props</con:targetStep><con:upgraded>true</con:upgraded></con:transfers></con:config></con:testStep>
<con:testStep type="groovy" name="Log it" id="st5"><con:settings/><con:config><script>log.info("hi")</script></con:config></con:testStep>
<con:testStep type="request" name="Divide" id="st6"><con:settings/>${request("CalculatorSoap12", "Divide", '<![CDATA[<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope" xmlns:ns1="http://acme.example/calc"><soap:Body><ns1:Divide><ns1:intA>4</ns1:intA><ns1:intB>0</ns1:intB></ns1:Divide></soap:Body></soap:Envelope>]]>', '<con:assertion type="Not SOAP Fault Assertion" id="a7" name="Not SOAP Fault"/>', headers("X-Order", "${Props#orderId}"))}</con:testStep>
<con:testStep type="delay" name="Pause" id="st7"><con:settings/><con:config><delay>10</delay></con:config></con:testStep>
<con:properties><con:property><con:name>a</con:name><con:value>2</con:value></con:property></con:properties></con:testCase>
<con:properties/></con:testSuite>
<con:properties><con:property><con:name>b</con:name><con:value>3</con:value></con:property></con:properties><con:wssContainer/><con:oAuth2ProfileContainer/><con:sensitiveInformation/></con:soapui-project>`;
};

test("the SOAP client imports a SoapUI project's test suites and requests, and runs them", async () => {
	const soap = await fakeSoap();
	cleanup.push(soap.close);
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	const client = await installSample(app, page, "soap-client", "client", "SOAP");

	await client.getByRole("button", { name: "Tests" }).click();
	await client.getByRole("button", { name: "Import a SoapUI project" }).click();
	const dialog = client.locator(".soap-import-dialog");
	await dialog.getByLabel("Text to import").fill(soapUiProject(soap.wsdl.replace("?wsdl", "")));
	await expect(dialog.locator(".soap-import-counts")).toHaveText(
		"1 test suite, 1 test case, 6 steps, 1 request",
	);
	const left = dialog.locator(".soap-import-skipped");
	await expect(left).toHaveCount(0);
	await dialog.getByRole("button", { name: "Import the project" }).click();

	const tree = client.locator(".soap-test-tree");
	await expect(tree.locator('[data-suite="Calculator TestSuite"]')).toHaveAttribute(
		"aria-selected",
		"true",
	);
	await client.getByRole("button", { name: "Run suite" }).click();
	await expect(client.locator(".soap-test-verdict")).toHaveText("Failed");
	for (const [step, status] of [
		["Add", "pass"],
		["CreateOrder", "pass"],
		["Transfer orderId", "pass"],
		["Log it", "pass"],
		["Divide", "fail"],
		["Pause", "pass"],
	])
		await expect(tree.locator(`[data-step="${step}"] .k-dot`)).toHaveAttribute(
			"data-status",
			status,
		);
	const addCall = soap.seen.find((each) => each.body.includes("Add>"));
	expect(addCall?.headers.soapaction).toBe('"http://acme.example/calc/Add"');
	expect(addCall?.body).toContain("<ns1:intA>2</ns1:intA><ns1:intB>3</ns1:intB>");
	const divide = soap.seen.find((each) => each.body.includes("Divide>"));
	expect(divide?.headers["x-order"]).toBe("ORD-2026-0042");
	expect(divide?.headers["content-type"]).toContain("application/soap+xml");

	await tree.locator('[data-step="Add"]').click();
	await expect(client.locator('.soap-assert-results [data-status="pass"]')).toHaveCount(5);

	await client.getByRole("button", { name: "Services" }).click();
	await expect(client.locator(".soap-wsdl-head")).toContainText("Calculator");
	const imported = client.locator('.soap-ops [data-operation="Add – Request 1"]');
	await expect(imported).toBeVisible();

	// Deleting asks in the button's place first.
	await imported.hover();
	await imported.getByRole("button", { name: "Delete", exact: true }).click();
	await expect(imported).toBeVisible();
	await imported.getByRole("button", { name: "Delete?" }).click();
	await expect(imported).toHaveCount(0);
	await client.getByRole("button", { name: "Tests" }).click();
	const suite = tree.locator('[data-suite="Calculator TestSuite"]');
	await suite.click();
	await client.locator(".soap-toolbar").getByRole("button", { name: "Delete", exact: true }).click();
	await expect(suite).toBeVisible();
	await client.getByRole("button", { name: "Delete the suite?" }).click();
	await expect(suite).toHaveCount(0);
	expect(errors).toEqual([]);
});

test("the SOAP client keeps auth for the WSDL's operations and sends Bearer and WS-Security", async () => {
	const soap = await fakeSoap();
	cleanup.push(soap.close);
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1400, height: 900 });
	const client = await installSample(app, page, "soap-client", "client", "SOAP");

	await client.getByLabel("WSDL address").fill(soap.wsdl);
	await client.getByRole("button", { name: "Load", exact: true }).click();
	await client.locator('.soap-ops [data-operation="Add"]').first().click();
	const key = client.locator(".soap-credentials-button");
	const main = client.locator(".soap-credentials-dialog");
	const save = main.getByRole("button", { name: "Save", exact: true });
	await key.click();
	await main.getByLabel("Auth type").selectOption("bearer");
	await main.locator('input[data-field="token"]').fill("t0k");
	await save.click();
	await expect(key).toHaveText("Bearer");
	await client.getByRole("button", { name: "Send" }).click();
	await expect(client.locator(".soap-response")).toContainText("AddResult");
	expect(soap.seen.at(-1)?.headers.authorization).toBe("Bearer t0k");

	await key.click();
	await main.getByLabel("Auth type").selectOption("wsse");
	await main.locator('input[data-field="username"]').fill("user");
	await main.locator('input[data-field="password"]').fill("secret");
	await save.click();
	await client.getByRole("button", { name: "Send" }).click();
	await expect(client.locator(".soap-status")).toBeVisible();
	await expect.poll(() => soap.seen.at(-1)?.body ?? "").toContain("<wsse:UsernameToken");
	expect(soap.seen.at(-1)?.body).toContain("#PasswordDigest");
	expect(soap.seen.at(-1)?.headers.authorization).toBeUndefined();

	await client.locator('.soap-ops [data-operation="Divide"]').first().click();
	await expect(key).toHaveText("WSS");
	await key.click();
	await expect(main.locator('input[data-field="username"]')).toHaveValue("user");
	expect(errors).toEqual([]);
});

test("the SOAP client loads a WSDL with the username and password in its address or its credentials, as Basic auth", async () => {
	const soap = await fakeSoap();
	cleanup.push(soap.close);
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1400, height: 900 });
	const client = await installSample(app, page, "soap-client", "client", "SOAP");

	const withCredentials = soap.wsdl.replace("://", "://cwsuser:p%40ss@");
	await client.getByLabel("WSDL address").fill(withCredentials);
	await client.getByRole("button", { name: "Load", exact: true }).click();
	await expect(client.locator('.soap-ops [data-operation="Add"]').first()).toBeVisible();
	await expect(client.getByLabel("WSDL address")).toHaveValue(soap.wsdl);
	const wsdlRequest = soap.seen.find((each) => each.method === "GET");
	expect(wsdlRequest?.headers.authorization).toBe(
		`Basic ${Buffer.from("cwsuser:p@ss").toString("base64")}`,
	);
	await client.locator(".soap-credentials-button").click();
	const credentials = client.locator(".soap-credentials-dialog");
	await expect(credentials.getByLabel("Username")).toHaveValue("cwsuser");
	await expect(credentials.locator('[data-field="password"]')).toHaveValue("p@ss");

	await credentials.getByLabel("Username").fill("other");
	await credentials.locator('[data-field="password"]').fill("pw");
	await credentials.locator('[data-field="password"]').press("Enter");
	await expect(credentials).toBeHidden();
	await client.getByRole("button", { name: "Reload" }).click();
	await expect
		.poll(() => soap.seen.filter((each) => each.method === "GET").at(-1)?.headers.authorization)
		.toBe(`Basic ${Buffer.from("other:pw").toString("base64")}`);
	expect(errors).toEqual([]);
});

test("the SOAP client sends through environments, keeps a history, compares, checks the schema and load tests", async () => {
	const soap = await fakeSoap();
	cleanup.push(soap.close);
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1400, height: 900 });
	const client = await installSample(app, page, "soap-client", "client", "SOAP");
	const base = new URL(soap.wsdl).origin;

	await client.getByLabel("WSDL address").fill(soap.wsdl);
	await client.getByRole("button", { name: "Load", exact: true }).click();
	await client.locator('.soap-ops [data-operation="Add"]').first().click();
	await expect(client.locator(".soap-issues")).toContainText("Matches the schema");

	const editor = client.locator(".soap-editor-input");
	await editor.fill((await editor.inputValue()).replace("<ns1:intB>0</ns1:intB>", "<ns1:intB>x</ns1:intB>"));
	await expect(client.locator(".soap-issues")).toContainText("1 error");
	await editor.fill((await editor.inputValue()).replace("<ns1:intB>x</ns1:intB>", "<ns1:intB>2</ns1:intB>"));

	await client.getByLabel("Environment").selectOption({ label: "Edit environments…" });
	const environments = client.locator(".soap-env-dialog");
	await environments.getByRole("button", { name: "Start with Dev, Test and Prod" }).click();
	await environments.locator('[data-env="Test"]').click();
	await environments.getByLabel("Server").fill(base);
	await environments.locator('[data-col="key"]').first().fill("a");
	await environments.locator('[data-col="value"]').first().fill("5");
	await environments.getByRole("button", { name: "Use this environment" }).click();
	await environments.getByRole("button", { name: "Done" }).click();
	await editor.fill((await editor.inputValue()).replace("<ns1:intA>0</ns1:intA>", "<ns1:intA>${a}</ns1:intA>"));
	await client.getByRole("button", { name: "Send", exact: true }).click();
	await expect(client.locator(".soap-response")).toContainText("7");
	expect(soap.seen.at(-1)?.body).toContain("<ns1:intA>5</ns1:intA>");

	await client.getByRole("button", { name: "Send", exact: true }).click();
	await expect(client.locator(".soap-status")).toBeVisible();
	await expectFitsSidePanel(client, "SOAP response");
	await client.getByRole("button", { name: "Compare", exact: true }).click();
	await client.getByRole("menuitem", { name: "With the previous response" }).click();
	await expect(client.locator(".soap-compare-dialog")).toContainText("Same");
	await client.locator(".soap-compare-dialog").getByRole("button", { name: "Close", exact: true }).click();

	await client.getByRole("button", { name: "History", exact: true }).click();
	await expect(client.locator(".soap-history-item")).toHaveCount(2);
	await client.getByRole("button", { name: "Services", exact: true }).click();

	await client.getByRole("button", { name: "Code", exact: true }).click();
	await expect(client.locator(".soap-code-output")).toContainText("curl");
	await expect(client.locator(".soap-code-output")).toContainText("<ns1:intA>5</ns1:intA>");
	await client.locator(".soap-code-dialog").getByRole("button", { name: "Close", exact: true }).click();

	const before = soap.seen.length;
	await client.getByRole("button", { name: "Load test" }).click();
	const load = client.locator(".soap-load-dialog");
	await load.getByLabel("Users at once").fill("3");
	await load.getByLabel("Calls per user").fill("4");
	await load.getByLabel("Calls per user").blur();
	await load.getByRole("button", { name: "Start", exact: true }).click();
	await expect(load.locator(".soap-load-status")).toContainText("Done: 12 calls.");
	expect(soap.seen.length - before).toBe(12);
	await expect(load.locator(".soap-load-plot svg")).toBeVisible();
	const ends = await load.locator(".soap-load-axis").allTextContents();
	expect(ends.at(-1)).not.toBe(ends.at(-2));
	await load.getByRole("button", { name: "Close", exact: true }).click();
	await expectReadable(app, client, ".soap-op-icon");
	await expectFitsSidePanel(client, "SOAP load test");
	expect(errors).toEqual([]);
});

test("the SOAP client asks for a protected WSDL's credentials, in the one window that has them", async () => {
	const soap = await fakeSoap();
	cleanup.push(soap.close);
	const guard = createServer(async (request, response) => {
		if (request.headers.authorization !== `Basic ${Buffer.from("ada:pw").toString("base64")}`) {
			response.writeHead(401).end();
			return;
		}
		response.setHeader("Content-Type", "text/xml");
		response.end(await (await fetch(soap.wsdl)).text());
	});
	await new Promise<void>((resolve) => guard.listen(0, "127.0.0.1", resolve));
	cleanup.push(async () => void guard.close());
	const { app, page } = await launch();
	await page.setViewportSize({ width: 1400, height: 900 });
	const client = await installSample(app, page, "soap-client", "client", "SOAP");
	await expect(client.locator('input[type="password"]')).toHaveCount(0);
	await client.getByLabel("WSDL address").fill(`http://127.0.0.1:${(guard.address() as AddressInfo).port}/calc?wsdl`);
	await client.getByLabel("WSDL address").press("Enter");
	const credentials = client.locator(".soap-credentials-dialog");
	await credentials.getByLabel("Username").fill("ada");
	await credentials.locator('[data-field="password"]').fill("pw");
	await credentials.getByRole("button", { name: "Save and load" }).click();
	await expect(client.locator(".soap-wsdl-head")).toContainText("Calculator");
	await expect(client.locator(".soap-credentials-button")).toHaveText("Basic");
});

const bigProject = (endpoint: string, big = 8): string => {
	const NS = 'xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ns1="http://acme.example/calc"';
	const envelope = (body: string) =>
		`<![CDATA[<soapenv:Envelope ${NS}><soapenv:Body>${body}</soapenv:Body></soapenv:Envelope>]]>`;
	const filler = (seed: number) =>
		Array.from({ length: 500 }, (_, i) => `<ns1:passenger no="${i}">${(seed * 7919 + i * 104729) % 1000003}</ns1:passenger>`).join("\n");
	const step = (name: string, operation: string, body: string) =>
		`<con:testStep type="request" name="${name}"><con:config><con:interface>Calc</con:interface><con:operation>${operation}</con:operation><con:request><con:endpoint>${endpoint}</con:endpoint><con:request>${envelope(body)}</con:request></con:request></con:config></con:testStep>`;
	const declare = "declare namespace ns='http://acme.example/calc';";
	const flow = `<con:testSuite name="Flow"><con:testCase name="Sum of sums">${step("First", "Add", "<ns1:Add><ns1:intA>2</ns1:intA><ns1:intB>3</ns1:intB></ns1:Add>")}<con:testStep type="transfer" name="Pass on"><con:config><con:transfers><con:name>sum</con:name><con:sourceType>Response</con:sourceType><con:sourceStep>First</con:sourceStep><con:sourcePath>${declare} //ns:AddResult</con:sourcePath><con:targetType>Request</con:targetType><con:targetStep>Second</con:targetStep><con:targetPath>${declare} //ns:intA</con:targetPath></con:transfers></con:config></con:testStep>${step("Second", "Add", "<ns1:Add><ns1:intA>?</ns1:intA><ns1:intB>10</ns1:intB></ns1:Add>")}</con:testCase></con:testSuite>`;
	const suites = Array.from(
		{ length: big },
		(_, s) =>
			`<con:testSuite name="Big ${s}">${Array.from({ length: 10 }, (_, c) => `<con:testCase name="Case ${c}">${[0, 1, 2, 3].map((n) => step(`Step ${n}`, "Add", `<ns1:Add>${filler(s * 100 + c * 10 + n)}</ns1:Add>`)).join("")}</con:testCase>`).join("")}</con:testSuite>`,
	).join("");
	return `<con:soapui-project name="Booking" xmlns:con="http://eviware.com/soapui/config"><con:interface name="Calc" soapVersion="1_1"><con:endpoints><con:endpoint>${endpoint}</con:endpoint></con:endpoints><con:operation name="Add" action="http://acme.example/calc/Add"><con:call name="Request 1"><con:request>${envelope("<ns1:Add><ns1:intA>1</ns1:intA><ns1:intB>1</ns1:intB></ns1:Add>")}</con:request></con:call></con:operation></con:interface>${flow}${suites}</con:soapui-project>`;
};

test("the SOAP client keeps a SoapUI project over 5 MB, a WSDL and what is changed, and opens where it was left", async () => {
	const soap = await fakeSoap();
	const { app, page, errors, userData } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	const client = await installSample(app, page, "soap-client", "client", "SOAP");
	const project = bigProject(soap.wsdl.replace("?wsdl", ""));
	expect(project.length).toBeGreaterThan(6_000_000);
	const file = { name: "booking-soapui-project.xml", mimeType: "text/xml", buffer: Buffer.from(project) };

	const importIt = async (action: string) => {
		await client.getByRole("button", { name: "Import", exact: true }).click();
		const dialog = client.locator(".soap-import-dialog");
		await dialog.getByLabel("Choose a file").setInputFiles(file);
		await expect(dialog.locator(".soap-import-counts")).toHaveText("9 test suites, 81 test cases, 323 steps, 1 request");
		await expect(dialog.locator(".soap-import-skipped")).toHaveCount(0);
		await dialog.getByRole("button", { name: action }).click();
		await expect(dialog).toBeHidden({ timeout: 20_000 });
	};
	await importIt("Import the project");
	const tree = client.locator(".soap-test-tree");
	await expect(tree.locator("[data-suite]")).toHaveCount(9);
	await client.getByRole("button", { name: "Run suite" }).click();
	await expect(client.locator(".soap-test-verdict")).toHaveText("Passed");
	expect(soap.seen.at(-1)?.body).toContain("<ns1:intA>5</ns1:intA>");
	await client.getByRole("button", { name: "Services" }).click();
	await importIt("Replace the project");
	await expect(tree.locator("[data-suite]")).toHaveCount(9);

	await client.getByRole("button", { name: "Services" }).click();
	await client.getByRole("button", { name: "Add a service" }).click();
	await client.getByLabel("WSDL address").fill(soap.wsdl);
	await client.getByRole("button", { name: "Load", exact: true }).click();
	await expect(client.locator(".soap-wsdl-head")).toContainText("Calculator");
	await client.getByLabel("Filter").pressSequentially("divi");
	await expect(client.getByLabel("Filter")).toHaveValue("divi");
	await client.locator('.soap-ops [data-operation="Divide"]').first().click();
	const row = client.locator('.soap-ops [data-operation="Divide"]').first();
	const height = (await row.boundingBox())?.height;
	await row.hover();
	expect((await row.boundingBox())?.height).toBe(height);
	await client.getByLabel("Endpoint").fill("http://moved.example/calc");
	const editor = client.locator(".soap-editor-input");
	await editor.fill((await editor.inputValue()).replace("<ns1:intB>0<", "<ns1:intB>77<"));
	// Moving on at once must not lose what was just typed.
	await client.getByLabel("Filter").fill("");
	await client.locator('.soap-ops [data-operation="Add"]').first().click();
	await client.locator('.soap-ops [data-operation="Divide"]').first().click();
	await expect.poll(() => keeps(userData, ["moved.example", "<ns1:intB>77<", '"view":"services"', '"name":"Divide"'])).toBe(true);
	expect(errors).toEqual([]);
	await app.close();
	await soap.close();

	const { client: reopened, errors: later } = await reopen(userData);
	await expect(reopened.locator(".soap-wsdl-head")).toContainText("Calculator");
	await expect(reopened.locator('.soap-ops [data-operation="Divide"]').first()).toHaveAttribute("aria-selected", "true");
	await expect(reopened.getByLabel("Endpoint")).toHaveValue("http://moved.example/calc");
	await expect(reopened.locator(".soap-editor-input")).toHaveValue(/<ns1:intB>77</);
	const services = reopened.getByLabel("Saved services");
	await expect(services.locator("option")).toHaveText(["Booking", "Calculator"]);
	await services.selectOption({ label: "Booking" });
	await expect(reopened.locator('.soap-ops [data-operation="Add – Request 1"]')).toBeVisible();
	await reopened.getByRole("button", { name: "Tests" }).click();
	await expect(reopened.locator(".soap-test-tree [data-suite]")).toHaveCount(9);
	expect(later).toEqual([]);
});

test("the SOAP client takes SoapUI's written carriage returns out of a project, also of one imported before", async () => {
	const soap = await fakeSoap();
	cleanup.push(soap.close);
	const endpoint = soap.wsdl.replace("?wsdl", "");
	const envelope = [
		'<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ns1="http://acme.example/calc">',
		"<soapenv:Body>",
		String.raw`<ns1:Add note="C:\run"><ns1:intA>2</ns1:intA><ns1:intB>3</ns1:intB></ns1:Add>`,
		"</soapenv:Body>",
		"</soapenv:Envelope>",
	].join("\n");
	const written = `${envelope.replaceAll("\n", "\\r\n")}\\r`;
	const request = `<con:endpoint>${endpoint}</con:endpoint><con:request><![CDATA[${written}]]></con:request>`;
	const project = `<con:soapui-project name="Returns" xmlns:con="http://eviware.com/soapui/config"><con:interface name="Calc" soapVersion="1_1"><con:operation name="Add" action="http://acme.example/calc/Add"><con:call name="Request 1">${request}</con:call></con:operation></con:interface><con:testSuite name="Flow"><con:testCase name="Sum"><con:testStep type="request" name="First"><con:config><con:interface>Calc</con:interface><con:operation>Add</con:operation><con:request>${request}</con:request></con:config></con:testStep></con:testCase></con:testSuite></con:soapui-project>`;

	const { app, page, errors, userData } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	const client = await installSample(app, page, "soap-client", "client", "SOAP");
	await client.getByRole("button", { name: "Tests" }).click();
	await client.getByRole("button", { name: "Import a SoapUI project" }).click();
	const dialog = client.locator(".soap-import-dialog");
	await dialog.getByLabel("Text to import").fill(project);
	await dialog.getByRole("button", { name: "Import the project" }).click();
	await expect(dialog).toBeHidden();
	await client.getByRole("button", { name: "Run suite" }).click();
	await expect(client.locator(".soap-test-verdict")).toHaveText("Passed");
	expect(soap.seen.at(-1)?.body).toBe(envelope);
	await expect.poll(() => keeps(userData, ['"name":"First"', '"project":"Returns"'])).toBe(true);
	expect(errors).toEqual([]);
	await app.close();

	// What 1.7.2 kept of the same project.
	const path = join(userData, "extensions", "data", "kalem.soap-client.json");
	const kept = JSON.parse(await readFile(path, "utf8")) as Record<string, { packed?: number; data?: string }>;
	const inJson = (text: string) => JSON.stringify(text).slice(1, -1);
	let changed = 0;
	for (const [key, value] of Object.entries(kept)) {
		const packed = value?.packed === 1;
		const text = packed ? gunzipSync(Buffer.from(value.data ?? "", "base64")).toString("utf8") : JSON.stringify(value);
		if (!text.includes(inJson(envelope))) continue;
		const before = text.replaceAll(inJson(envelope), inJson(written));
		kept[key] = packed ? { ...value, data: gzipSync(before).toString("base64") } : JSON.parse(before);
		changed++;
	}
	expect(changed).toBeGreaterThan(1);
	await writeFile(path, JSON.stringify(kept));

	const { client: reopened } = await reopen(userData);
	await reopened.getByRole("button", { name: "Tests" }).click();
	await reopened.locator('.soap-test-tree [data-step="First"]').click();
	await expect(reopened.locator(".soap-editor-input")).toHaveValue(envelope);
	await reopened.getByRole("button", { name: "Services" }).click();
	await reopened.getByLabel("Saved services").selectOption({ label: "Returns" });
	await reopened.locator('.soap-ops [data-operation="Add – Request 1"]').click();
	await expect(reopened.locator(".soap-editor-input")).toHaveValue(envelope);
});

test("the SOAP client fits a side dock: nothing runs past its edge", async () => {
	const soap = await fakeSoap();
	cleanup.push(soap.close);
	const { app, page } = await launch();
	await page.setViewportSize({ width: 1500, height: 1000 });
	const client = await installSample(app, page, "soap-client", "client", "SOAP");
	await client.getByLabel("WSDL address").fill(soap.wsdl);
	await client.getByRole("button", { name: "Load", exact: true }).click();
	await client.getByRole("button", { name: "Send", exact: true }).click();
	await expect(client.locator(".soap-status")).toBeVisible();
	await client.getByRole("button", { name: "Add to test case" }).click();
	await client.locator(".soap-add-dialog").getByRole("button", { name: "Add", exact: true }).click();
	const frame = page.locator('iframe.ext-pane-frame[title="SOAP"]');
	for (const width of [320, 420, 560]) {
		await frame.evaluate((element, px) => {
			(element as HTMLElement).style.cssText = `position:fixed;left:0;top:40px;width:${px}px;height:860px;z-index:99999`;
		}, width);
		const fits = () =>
			expect
				.poll(() =>
					client.locator("body").evaluate((body) =>
						[...body.querySelectorAll("*")]
							.filter((each) => {
								const box = each.getBoundingClientRect();
								return box.width > 0 && box.right > innerWidth + 1 && !each.closest(".k-code, .soap-editor, .k-tabs");
							})
							.map((each) => String(each.className)),
					),
				)
				.toEqual([]);
		await client.locator('[data-view="services"]').click();
		await fits();
		await expect(client.getByRole("button", { name: "Tree", exact: true })).toBeInViewport({ ratio: 1 });
		await client.locator('[data-view="tests"]').click();
		await client.locator(".soap-test-tree [data-case]").click();
		await fits();
		await client.locator(".soap-test-tree [data-step]").first().click();
		await fits();
		await client.locator(".soap-test-tree [data-case]").click();
		await client.getByLabel("Step to add").selectOption("groovy");
		await client.getByRole("button", { name: "Add step" }).click();
		await client.getByRole("button", { name: "Run step" }).click();
		await expect(client.locator('[data-part="result"]')).toBeVisible();
		await fits();
		await client.locator('[data-view="history"]').click();
		await client.locator(".soap-history-item").first().click();
		await fits();
	}
});

/** The sample project with a test case that makes its ids in Groovy, as CID and TXID steps do. */
const groovyProject = (endpoint: string): string => {
	const groovy = (name: string, script: string) =>
		`<con:testStep type="groovy" name="${name}"><con:settings/><con:config><script><![CDATA[${script}]]></script></con:config></con:testStep>`;
	const add = `<con:testStep type="request" name="Add"><con:settings/><con:config><con:interface>CalculatorSoap</con:interface><con:operation>Add</con:operation><con:request name="Add"><con:settings/><con:endpoint>${endpoint}</con:endpoint><con:request><![CDATA[<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ns1="http://acme.example/calc"><soapenv:Header><cid>\${CID#result}</cid><tx>\${Ids#TXID}</tx><day>\${#TestCase#day}</day></soapenv:Header><soapenv:Body><ns1:Add><ns1:intA>2</ns1:intA><ns1:intB>0</ns1:intB></ns1:Add></soapenv:Body></soapenv:Envelope>]]></con:request></con:request></con:config></con:testStep>`;
	const testCase = `<con:testCase name="Ids" failOnError="false"><con:settings/>
<con:testStep type="properties" name="Ids"><con:settings/><con:config><con:properties><con:property><con:name>TXID</con:name><con:value/></con:property></con:properties></con:config></con:testStep>
${groovy("CID", "import java.util.UUID\ndef cid = UUID.randomUUID().toString()\nlog.info \"CID: ${cid}\"\nreturn cid")}
${groovy(
	"TXID",
	`def stamp = new java.text.SimpleDateFormat("yyyyMMdd").format(Date.parse("dd/MM/yyyy", "22/12/2026"))
testRunner.testCase.getTestStepByName("Ids").setPropertyValue("TXID", "TX" + stamp + "7".padLeft(4, "0"))
testRunner.testCase.setPropertyValue("day", stamp)
def utils = new com.eviware.soapui.support.GroovyUtils(context)
def holder = utils.getXmlHolder("Add#Request")
holder.namespaces["ns1"] = "http://acme.example/calc"
holder.setNodeValue("//ns1:intB", 3)
holder.updateProperty()`,
)}
${add}
${groovy(
	"Check",
	`def holder = new com.eviware.soapui.support.GroovyUtils(context).getXmlHolder("Add#Response")
holder.namespaces["n"] = "http://acme.example/calc"
assert holder.getNodeValue("//n:AddResult") == "5"
def body = new XmlSlurper().parseText(context.expand('\${Add#Response}')).Body
assert body.AddResponse.AddResult.text().toInteger() == 5
if (!context.again) { context.again = true; testRunner.gotoStepByName("Add") }
context.expand('\${CID#result}').size()`,
)}
${groovy("Files", 'def f = new File("/etc/passwd")\nf.text')}
</con:testCase>`;
	return soapUiProject(endpoint).replace(/<con:testCase[\s\S]*<\/con:testCase>/, () => testCase);
};

test("the SOAP client runs a SoapUI project's Groovy steps, and passes on what they make", async () => {
	const soap = await fakeSoap();
	cleanup.push(soap.close);
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	const client = await installSample(app, page, "soap-client", "client", "SOAP");
	await client.getByRole("button", { name: "Tests" }).click();
	await client.getByRole("button", { name: "Import a SoapUI project" }).click();
	const dialog = client.locator(".soap-import-dialog");
	await dialog.getByLabel("Text to import").fill(groovyProject(soap.wsdl.replace("?wsdl", "")));
	const left = dialog.locator(".soap-import-skipped").filter({ hasText: "Groovy scripts" });
	await expect(left.locator("li")).toHaveText([/› Files: Line 1: Kalem does not have File for scripts$/]);
	await dialog.getByRole("button", { name: "Import the project" }).click();

	const tree = client.locator(".soap-test-tree");
	const status = (step: string) => tree.locator(`[data-step="${step}"] .k-dot`);
	await client.getByRole("button", { name: "Run suite" }).click();
	await expect(status("Files")).toHaveAttribute("data-status", "error");
	for (const step of ["CID", "TXID", "Add", "Check"])
		await expect(status(step)).toHaveAttribute("data-status", "pass");
	const calls = soap.seen.filter((each) => each.body.includes("Add>"));
	expect(calls).toHaveLength(2);
	expect(calls[0]?.body).toMatch(/<cid>[0-9a-f-]{36}<\/cid><tx>TX202612220007<\/tx><day>20261222<\/day>/);

	await tree.locator('[data-step="CID"]').click();
	await expect(client.locator('[data-part="log"]')).toHaveText(/^CID: [0-9a-f-]{36}$/);
	await tree.locator('[data-step="TXID"]').click();
	await expect(client.locator('[data-part="sets"]')).toContainText("TX202612220007");

	// A request run alone has what the last run made.
	await tree.locator('[data-step="Add"]').click();
	await client.getByRole("button", { name: "Run step" }).click();
	await expect.poll(() => soap.seen.filter((each) => each.body.includes("Add>")).length).toBe(3);
	expect(soap.seen.at(-1)?.body).toContain((calls[0]?.body.match(/<cid>.*<\/day>/) ?? ["?"])[0]);

	await tree.locator('[data-step="CID"]').click();
	const editor = client.getByLabel("Groovy script");
	await editor.fill('def list = (1..3).collect { it * 2 }\nassert list.sum() == 13 : "sum is ${list.sum()}"');
	await client.getByRole("button", { name: "Run step" }).click();
	await expect(client.locator(".soap-script-result .k-notice")).toHaveText("Line 2: sum is 12");
	await editor.fill("while (true) { }");
	await client.getByRole("button", { name: "Run step" }).click();
	await client.getByRole("button", { name: "Stop", exact: true }).click();
	await expect(client.locator(".soap-test-verdict")).toHaveText("Skipped");
	await editor.fill("if (x {");
	await expect(client.locator(".soap-script-problems")).toHaveText("Line 1: The script ends too early");
	expect(errors).toEqual([]);
});

test("the SOAP client runs script assertions and ${=…} expressions, in test steps and in requests", async () => {
	const soap = await fakeSoap();
	cleanup.push(soap.close);
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	const client = await installSample(app, page, "soap-client", "client", "SOAP");
	const endpoint = soap.wsdl.replace("?wsdl", "");
	const header =
		"<id>${=java.util.UUID.randomUUID()}</id><up>${='${#TestCase#name}'.toUpperCase()}</up><map>${=[a: 'x}'].collect { k, v -> k + v }.join()}</map><stored>${stamp}</stored><echo>${#TestCase#given}</echo>";
	const script = `log.info "took \${messageExchange.timeTaken >= 0}"
assert messageExchange.responseHeaders["CONTENT-type"][0].contains("xml")
assert messageExchange.requestContent.contains("O'BRIEN")
def body = new XmlSlurper().parseText(messageExchange.responseContentAsXml).Body
messageExchange.modelItem.testStep.testCase.setPropertyValue("sum", body.AddResponse.AddResult.text())
assert context.expand('\${#TestCase#sum}') == "5"`;
	const property = (name: string, value: string) =>
		`<con:property><con:name>${name}</con:name><con:value>${value}</con:value></con:property>`;
	const project = soapUiProject(endpoint)
		.replace("<scriptText>assert true</scriptText>", () => `<scriptText><![CDATA[${script}]]></scriptText>`)
		.replaceAll("<soapenv:Header/>", () => `<soapenv:Header>${header}</soapenv:Header>`)
		.replace(
			"<con:properties><con:property><con:name>a</con:name>",
			() =>
				`<con:properties>${property("name", "O'Brien")}${property("stamp", "${=new Date(0).format('yyyy')}")}${property("given", "")}<con:property><con:name>a</con:name>`,
		)
		.replace("<con:config><script>log.info(\"hi\")</script>", () => `<con:config><script>testRunner.testCase.setPropertyValue("given", '$' + '{=1+1}')</script>`);
	await client.getByRole("button", { name: "Tests" }).click();
	await client.getByRole("button", { name: "Import a SoapUI project" }).click();
	const dialog = client.locator(".soap-import-dialog");
	await dialog.getByLabel("Text to import").fill(project);
	await expect(dialog.locator(".soap-import-skipped")).toHaveCount(0);
	await dialog.getByRole("button", { name: "Import the project" }).click();
	await client.getByRole("button", { name: "Run suite" }).click();
	const tree = client.locator(".soap-test-tree");
	await expect(tree.locator('[data-step="Add"] .k-dot')).toHaveAttribute("data-status", "pass");
	await expect(tree.locator('[data-step="Pause"] .k-dot')).toHaveAttribute("data-status", "pass");
	const add = () => soap.seen.filter((each) => each.body.includes("Add>"));
	expect(add()[0]?.body).toMatch(/<id>[0-9a-f-]{36}<\/id><up>O'BRIEN<\/up><map>ax}<\/map><stored>19(70|69)<\/stored>/);

	// What a run put in a property is a text: only what is written in the project runs.
	await tree.locator('[data-step="Add"]').click();
	await client.getByRole("button", { name: "Run step" }).click();
	await expect.poll(() => add().length).toBe(2);
	expect(add()[1]?.body).toContain("<echo>${=1+1}</echo>");
	await expect(client.locator(".soap-assert-log")).toHaveText("took true");

	await client
		.getByRole("tab", { name: /Assertions/ })
		.first()
		.click();
	const editor = client.getByLabel("Script assertion", { exact: true });
	await editor.fill('assert messageExchange.responseStatusCode == 500 : "no fault"');
	await client.getByRole("button", { name: "Run step" }).click();
	await expect(client.locator('.soap-assert-results [data-status="fail"]')).toContainText("Line 1: no fault");

	await client.getByRole("tab", { name: "Envelope" }).click();
	const envelope = client.locator(".soap-editor-input");
	await envelope.fill((await envelope.inputValue()).replace("java.util.UUID.randomUUID()", "nothing.here"));
	await client.getByRole("button", { name: "Run step" }).click();
	await expect(client.locator(".soap-response-pane .k-notice")).toContainText("${=nothing.here}: Line 1: There is no variable named nothing");

	await client.getByRole("button", { name: "Services" }).click();
	await client.locator('.soap-ops [data-operation="Add – Request 1"]').click();
	await envelope.fill((await envelope.inputValue()).replace(/<soapenv:Header>.*<\/soapenv:Header>/s, "<soapenv:Header><n>${=6 * 7}</n></soapenv:Header>"));
	await client.getByRole("button", { name: "Send", exact: true }).click();
	await expect(client.locator(".soap-status")).toBeVisible();
	expect(soap.seen.at(-1)?.body).toContain("<n>42</n>");
	expect(errors).toEqual([]);
});

test("the SOAP client says why it leaves a part of a SoapUI project out", async () => {
	const { app, page, errors } = await launch();
	const client = await installSample(app, page, "soap-client", "client", "SOAP");
	const step = (type: string, name: string, config = "") => `<con:testStep type="${type}" name="${name}"><con:config>${config}</con:config></con:testStep>`;
	const transfer = (name: string, source: [string, string], target: [string, string]) =>
		`<con:transfers><con:name>${name}</con:name><con:sourceType>${source[1]}</con:sourceType><con:sourceStep>${source[0]}</con:sourceStep><con:sourcePath/><con:targetType>${target[1]}</con:targetType><con:targetStep>${target[0]}</con:targetStep><con:targetPath/></con:transfers>`;
	const call = (name: string, assertion = "") => step("request", name, `<con:request><con:endpoint>http://a.example</con:endpoint><con:request>&lt;a/&gt;</con:request>${assertion}</con:request>`);
	const book: [string, string] = ["Book", "Response"];
	const cancel: [string, string] = ["Cancel", "Request"];
	const project = `<con:soapui-project name="Why" xmlns:con="http://eviware.com/soapui/config"><con:testSuite name="S"><con:testCase name="C">${call("Book", '<con:assertion type="JMS Status" name="Jms"/>')}${step("properties", "Props")}${step("transfer", "T", [
		transfer("fine", book, cancel),
		transfer("empty", ["", ""], cancel),
		transfer("case", ["#TestCase#", "id"], cancel),
		transfer("props", ["Props", "id"], cancel),
		transfer("gone", ["Old name", "Response"], cancel),
		transfer("later", ["Cancel", "Response"], cancel),
		transfer("request", ["Book", "Request"], cancel),
		transfer("nowhere", book, ["Old name", "Request"]),
		transfer("endpoint", book, ["Cancel", "Endpoint"]),
	].join(""))}${call("Cancel")}${step("jdbc", "Query")}</con:testCase></con:testSuite></con:soapui-project>`;
	await client.getByRole("button", { name: "Tests" }).click();
	await client.getByRole("button", { name: "Import a SoapUI project" }).click();
	const dialog = client.locator(".soap-import-dialog");
	await dialog.getByLabel("Text to import").fill(project);
	const only = "; Kalem transfers from a response or a Groovy result";
	await expect(dialog.locator(".soap-import-skipped li")).toHaveText([
		"S › C › Book › Jms: Kalem has no JMS Status assertion",
		"S › C › T › empty: its source step is not set",
		`S › C › T › case: its source is the property #TestCase#id${only}`,
		`S › C › T › props: its source is “id” of the Properties step “Props”${only}`,
		"S › C › T › gone: its source step “Old name” is not in the test case",
		"S › C › T › later: its source step “Cancel” comes after it",
		`S › C › T › request: its source is “Request” of “Book”${only}`,
		"S › C › T › endpoint: its target is “Endpoint” of “Cancel”; Kalem transfers only to its Request",
		"S › C › Query: Kalem has no jdbc step",
		"S › C › T › nowhere: its target step “Old name” is not in the test case",
	]);
	expect(errors).toEqual([]);
});

test("the SOAP client shows and keeps what a transfer wrote into another step's request", async () => {
	const soap = await fakeSoap();
	cleanup.push(soap.close);
	const { app, page, errors, userData } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	const client = await installSample(app, page, "soap-client", "client", "SOAP");
	await client.getByRole("button", { name: "Tests" }).click();
	await client.getByRole("button", { name: "Import a SoapUI project" }).click();
	const dialog = client.locator(".soap-import-dialog");
	await dialog.getByLabel("Text to import").fill(bigProject(soap.wsdl.replace("?wsdl", ""), 0));
	await dialog.getByRole("button", { name: "Import the project" }).click();
	await expect(dialog).toBeHidden();

	const tree = client.locator(".soap-test-tree");
	const envelope = client.getByLabel("Envelope", { exact: true });
	await tree.locator('[data-step="Second"]').click();
	await expect(envelope).toHaveValue(/<ns1:intA>\?</);
	await tree.locator("[data-suite]").first().click();
	await client.getByRole("button", { name: "Run suite" }).click();
	await expect(client.locator(".soap-test-verdict")).toHaveText("Passed");
	await tree.locator('[data-step="Second"]').click();
	await expect(envelope).toHaveValue(/<ns1:intA>5</);

	// Run alone, the step sends what is shown.
	const sent = soap.seen.length;
	await client.getByRole("button", { name: "Run step" }).click();
	await expect.poll(() => soap.seen.length).toBe(sent + 1);
	expect(soap.seen.at(-1)?.body).toContain("<ns1:intA>5</ns1:intA>");
	await expect.poll(() => keeps(userData, ["<ns1:intA>5<"])).toBe(true);
	expect(errors).toEqual([]);
});

test("the assistant reads the SOAP client's test cases and changes them, asking first, while they are open", async () => {
	test.skip(process.platform === "win32", "The stand-in CLI is a Unix script.");
	const soap = await fakeSoap();
	cleanup.push(soap.close);
	const at = { suite: "Flow", testCase: "Sum of sums" };
	const ns = "declare namespace ns='http://acme.example/calc';";
	const claude = await fakeClaude(await tempDir("soap-agent"), "Testler düzeltildi.", [
		{ name: "soap_test_case", input: at },
		{ name: "soap_test_case", input: { ...at, step: "Second" } },
		{ name: "soap_edit_tests", input: { ...at, edits: [{ action: "remove_step", step: "Pass on" }, { action: "remove_step", step: "Third" }] } },
		{
			name: "soap_edit_tests",
			input: {
				...at,
				edits: [
					{ action: "replace_text", step: "Second", find: "<ns1:intB>10<", replace: "<ns1:intB>20<" },
					{
						action: "add_step",
						after: "Pass on",
						values: {
							type: "transfer",
							name: "fareTransfer",
							transfers: [{ source: "First", expression: `${ns} (//ns:AddResult)[1]`, target: "Request", targetStep: "Second", targetPath: `${ns} //ns:intB` }],
						},
					},
					{ action: "add_assertion", step: "Second", values: { type: "xpath", expression: `${ns} //ns:AddResult`, expected: "10" } },
					{ action: "add_step", before: "Second", values: { type: "delay", name: "Wait", ms: 1, enabled: false } },
					{ action: "set_property", name: "currency", value: "TRY" },
				],
			},
		},
		{ name: "soap_edit_tests", input: { suite: "New", testCase: "Empty", create: true, edits: [] } },
		{ name: "soap_run_tests", input: { suite: "Flow" } },
	]);
	const { app, page, errors, userData } = await launch({ settings: { assistant: true }, env: { KALEM_CLAUDE: claude.path } });
	await page.setViewportSize({ width: 1500, height: 950 });
	const client = await installSample(app, page, "soap-client", "client", "SOAP");
	await client.getByRole("button", { name: "Tests" }).click();
	await client.getByRole("button", { name: "Import a SoapUI project" }).click();
	const dialog = client.locator(".soap-import-dialog");
	await dialog.getByLabel("Text to import").fill(bigProject(soap.wsdl.replace("?wsdl", ""), 0));
	await dialog.getByRole("button", { name: "Import the project" }).click();
	await expect(dialog).toBeHidden();
	const tree = client.locator(".soap-test-tree");
	await tree.locator('[data-step="Second"]').click();

	const assistant = await showAssistant(page);
	await assistant.locator(".assistant-input").fill("Test suite'i düzelt");
	await assistant.locator(".assistant-input").press("Enter");
	const reply = assistant.locator(".assistant-assistant").last().locator(".assistant-markdown");
	for (const text of ["Third", "fareTransfer", "Empty", "soap_run_tests"])
		await assistant.locator(".assistant-approval", { hasText: text }).getByRole("button", { name: "Allow", exact: true }).click();
	await expect(reply).toContainText("Testler düzeltildi.", { timeout: 40_000 });

	const [call] = await claude.calls();
	const texts = (call?.tools ?? []).map((each) => each.text);
	expect(texts[0]).toContain('"source": "First"');
	expect(texts[0]).toContain('"targetStep": "Second"');
	expect(texts[1]).toContain("<ns1:intB>10</ns1:intB>");
	expect(texts[2]).toContain("Edit 2: There is no step “Third”. There are: First, Second. Nothing was changed.");
	expect(texts[3]).toBe(
		"Flow › Sum of sums: replaced 1 in Second; added the transfer step fareTransfer as number 3; added a xpath assertion to Second; added the delay step Wait as number 4; set the property currency.",
	);
	expect(texts[4]).toContain("made the test suite New; made the test case Empty");
	expect(texts[5]).toContain("Flow: PASS");
	expect(soap.seen.at(-1)?.body).toContain("<ns1:intA>5</ns1:intA><ns1:intB>5</ns1:intB>");

	// The open pane has the changes, and what the run wrote into the request.
	await expect(client.getByLabel("Envelope", { exact: true })).toHaveValue(/<ns1:intA>5<\/ns1:intA><ns1:intB>5</);
	await expect(tree.locator("[data-step]")).toHaveCount(5);
	await expect(tree.locator("[data-suite]")).toHaveCount(2);
	await expect.poll(() => keeps(userData, ["fareTransfer", "<ns1:intB>5<", '"name":"New"', '"key":"currency"'])).toBe(true);
	expect(errors).toEqual([]);
});

test("what a run by the assistant writes into a step it has just added shows in the open pane", async () => {
	test.skip(process.platform === "win32", "The stand-in CLI is a Unix script.");
	const soap = await fakeSoap();
	cleanup.push(soap.close);
	const at = { suite: "New", testCase: "Sums" };
	const envelope = (a: string) =>
		`<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:c="http://acme.example/calc"><soapenv:Body><c:Add><c:intA>${a}</c:intA><c:intB>1</c:intB></c:Add></soapenv:Body></soapenv:Envelope>`;
	const add = (name: string, a: string) => ({
		action: "add_step",
		values: { type: "request", name, endpoint: soap.wsdl.replace("?wsdl", ""), soapAction: "http://acme.example/calc/Add", envelope: envelope(a) },
	});
	const ns = "declare namespace c='http://acme.example/calc';";
	const claude = await fakeClaude(await tempDir("soap-new"), "Bitti.", [
		{
			name: "soap_edit_tests",
			input: {
				...at,
				create: true,
				edits: [
					add("One", "4"),
					add("Two", "0"),
					{ action: "add_step", after: "One", values: { type: "transfer", name: "Pass on", transfers: [{ source: "One", expression: `${ns} //c:AddResult`, target: "Request", targetStep: "Two", targetPath: `${ns} //c:intA` }] } },
				],
			},
		},
		{ name: "soap_run_tests", input: { suite: "New" } },
	]);
	const { app, page, errors } = await launch({ settings: { assistant: true }, env: { KALEM_CLAUDE: claude.path } });
	await page.setViewportSize({ width: 1500, height: 950 });
	const client = await installSample(app, page, "soap-client", "client", "SOAP");
	await client.getByRole("button", { name: "Tests" }).click();
	const assistant = await showAssistant(page);
	await assistant.locator(".assistant-input").fill("Test yaz ve çalıştır");
	await assistant.locator(".assistant-input").press("Enter");
	for (const text of ["Pass on", "soap_run_tests"])
		await assistant.locator(".assistant-approval", { hasText: text }).getByRole("button", { name: "Allow", exact: true }).click();
	await expect(assistant.locator(".assistant-assistant").last().locator(".assistant-markdown")).toContainText("Bitti.", { timeout: 40_000 });
	expect(soap.seen.at(-1)?.body).toContain("<c:intA>5</c:intA>");
	await client.locator('.soap-test-tree [data-step="Two"]').click();
	await expect(client.getByLabel("Envelope", { exact: true })).toHaveValue(/<c:intA>5</);
	expect(errors).toEqual([]);
});

test("a SOAP transfer shows where its value comes from and goes to, both chosen from the messages", async () => {
	const ota = "http://www.opentravel.org/OTA/2003/05";
	const seen: string[] = [];
	const server = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += chunk;
		seen.push(body);
		response.setHeader("content-type", "text/xml");
		response.end(
			`<S:Envelope xmlns:S="http://schemas.xmlsoap.org/soap/envelope/"><S:Body><ns3:getFaresResponse xmlns:ns3="http://acme.example/"><ota:AirBookRS xmlns:ota="${ota}" TransactionIdentifier="TR-42"><ota:Fare>120.50</ota:Fare></ota:AirBookRS></ns3:getFaresResponse></S:Body></S:Envelope>`,
		);
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	cleanup.push(() => new Promise<void>((done) => server.close(() => done())));
	const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
	const call = (name: string, content: string) =>
		`<con:testStep type="request" name="${name}"><con:config><con:interface>B</con:interface><con:operation>${name}</con:operation><con:request name="${name}"><con:endpoint>${endpoint}</con:endpoint><con:request><![CDATA[<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body>${content}</soapenv:Body></soapenv:Envelope>]]></con:request></con:request></con:config></con:testStep>`;
	const declared = `declare namespace ns5="${ota}";\ndeclare namespace ns3='http://acme.example/';`;
	const project = `<con:soapui-project name="Book" xmlns:con="http://eviware.com/soapui/config"><con:testSuite name="S"><con:testCase name="C">${call("getFares", "<fares/>")}<con:testStep type="transfer" name="trIdentifier"><con:config><con:transfers><con:name>id</con:name><con:sourceType>Response</con:sourceType><con:sourceStep>getFares</con:sourceStep><con:sourcePath><![CDATA[${declared}\n//ns3:getFaresResponse[1]/ns5:AirBookRS[1]/@TransactionIdentifier]]></con:sourcePath><con:targetType>Request</con:targetType><con:targetStep>book</con:targetStep><con:targetPath>//gone</con:targetPath></con:transfers></con:config></con:testStep>${call("book", `<b:book xmlns:b="${ota}" TransactionIdentifier="?"><b:fare>0</b:fare></b:book>`)}</con:testCase></con:testSuite></con:soapui-project>`;

	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	const client = await installSample(app, page, "soap-client", "client", "SOAP");
	await client.getByRole("button", { name: "Tests" }).click();
	await client.getByRole("button", { name: "Import a SoapUI project" }).click();
	const dialog = client.locator(".soap-import-dialog");
	await dialog.getByLabel("Text to import").fill(project);
	await dialog.getByRole("button", { name: "Import the project" }).click();
	await expect(dialog).toBeHidden();
	const tree = client.locator(".soap-test-tree");
	await tree.locator('[data-step="trIdentifier"]').click();

	const card = client.locator('[data-transfer="0"]');
	const from = card.getByRole("group", { name: "Take from" });
	const to = card.getByRole("group", { name: "Write to" });
	await expect(card.locator(".transfer-title")).toHaveText("TransactionIdentifier → book › gone");
	await expect(from.getByLabel("XPath")).toHaveValue("//ns3:getFaresResponse[1]/ns5:AirBookRS[1]/@TransactionIdentifier");
	await expect(from.getByText("2 namespaces")).toBeVisible();
	await expect(from.getByRole("button", { name: "Choose from the response" })).toBeDisabled();
	await expect(from.getByText("Run getFares once")).toBeVisible();
	await expect(to.getByText("Nothing matches here")).toBeVisible();

	// The place is chosen from the request itself.
	await to.getByRole("button", { name: "Choose from the request" }).click();
	await to.getByLabel("Search a name or a value").fill("transaction");
	await to.locator(".transfer-value").click();
	await expect(to.getByLabel("Target XPath")).toHaveValue(/book\/@TransactionIdentifier$/);
	await expect(to.locator(".transfer-found")).toHaveText("?");
	await expect(card.locator(".transfer-title")).toHaveText("TransactionIdentifier → book › TransactionIdentifier");

	await tree.locator('[data-case="C"]').click();
	await client.getByRole("button", { name: "Run test case" }).click();
	await expect(client.locator(".soap-test-verdict")).toHaveText("Passed");
	expect(seen.at(-1)).toContain('TransactionIdentifier="TR-42"');

	// Once run, the value is seen and another one is a click away.
	await tree.locator('[data-step="trIdentifier"]').click();
	await expect(from.locator(".transfer-found")).toHaveText("TR-42");
	await from.getByRole("button", { name: "Choose from the response" }).click();
	await expect(from.locator('.transfer-value[data-name="Fare"]')).toContainText("120.50");
	await expect(from.locator(".transfer-picker")).toBeInViewport({ ratio: 1 });
	await expectReadable(app, client, ".transfer-value-where");
	await expectFitsSidePanel(client, "SOAP transfer");
	await from.locator('.transfer-value[data-name="Fare"]').click();
	await expect(from.getByLabel("XPath")).toHaveValue("//ota:Fare");
	await expect(from.getByText("namespaces")).toBeHidden();

	// Pasted with its namespaces, a path keeps them folded.
	await from.getByLabel("XPath").fill(`${declared}\n//ns5:Fare`);
	await from.getByLabel("XPath").blur();
	await expect(from.getByLabel("XPath")).toHaveValue("//ns5:Fare");
	await expect(from.locator(".transfer-found")).toHaveText("120.50");
	expect(errors).toEqual([]);
});
