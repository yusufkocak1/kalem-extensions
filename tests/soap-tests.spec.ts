import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { fakeSoap, installSample } from "./api-fakes.js";
import { clickMenu, launch } from "./launch.js";

const cleanup: (() => Promise<void>)[] = [];

const profileHolds = async (dir: string, texts: readonly string[]): Promise<boolean> => {
	for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (await profileHolds(path, texts)) return true;
		} else if (entry.isFile() && (await stat(path)).size < 4_000_000) {
			const content = await readFile(path, "utf8").catch(() => "");
			if (texts.every((text) => content.includes(text))) return true;
		}
	}
	return false;
};
test.afterEach(async () => {
	for (const close of cleanup.splice(0)) await close();
});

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
	await expect(client.locator(".soap-test-summary")).toContainText("0 of 1 test cases passed");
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
	await expect(client.locator(".soap-assert-results")).toContainText("XPath gives “5”");
	expect(errors).toEqual([]);
	// Closing before the suites reach the disk loses the last of them.
	await expect
		.poll(() => profileHolds(userData, ["X-Order", "${orderId}", "Divide", "//ns1:AddResult"]), {
			timeout: 15_000,
		})
		.toBe(true);
	await app.close();

	const again = await launch({ userData });
	cleanup.push(() => again.app.close());
	await again.page.setViewportSize({ width: 1500, height: 950 });
	await clickMenu(again.app, "Extensions", "SOAP Client", "Open SOAP Client");
	await again.page.evaluate(() => {
		(document.querySelector(".tool-dock.dock-bottom") as HTMLElement).style.height = "560px";
	});
	const reopened = again.page.frameLocator('iframe.ext-pane-frame[title="SOAP"]');
	// Chromium drops input to the just-opened pane's frame until it can hit-test it.
	const testsView = reopened.getByRole("button", { name: "Tests" });
	await expect(async () => {
		await testsView.click();
		await expect(testsView).toHaveAttribute("aria-pressed", "true", { timeout: 500 });
	}).toPass();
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
	const dialog = client.locator(".soap-dialog").first();
	await dialog.getByLabel("Text to import").fill(soapUiProject(soap.wsdl.replace("?wsdl", "")));
	await expect(dialog.locator(".soap-import-counts")).toHaveText(
		"1 test suites, 1 test cases, 5 steps, 1 requests",
	);
	await expect(dialog.locator(".soap-import-skipped")).toContainText("Script Assertion");
	await expect(dialog.locator(".soap-import-skipped")).toContainText("Log it (groovy)");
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
	await expect(client.locator('.soap-assert-results [data-status="pass"]')).toHaveCount(4);

	await client.getByRole("button", { name: "Services" }).click();
	await expect(client.locator(".soap-wsdl-head")).toContainText("Imported requests");
	await expect(client.locator('.soap-ops [data-operation="Add – Request 1"]')).toBeVisible();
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
	await client.getByRole("tab", { name: /^Auth/ }).click();
	const main = client.locator("main");
	await main.getByLabel("Auth type").selectOption("bearer");
	await main.locator('input[data-field="token"]').fill("t0k");
	await client.getByRole("button", { name: "Send" }).click();
	await expect(client.locator(".soap-response")).toContainText("AddResult");
	expect(soap.seen.at(-1)?.headers.authorization).toBe("Bearer t0k");

	await main.getByLabel("Auth type").selectOption("wsse");
	await main.locator('input[data-field="username"]').fill("user");
	await main.locator('input[data-field="password"]').fill("secret");
	await client.getByRole("button", { name: "Send" }).click();
	await expect(client.locator(".soap-status")).toBeVisible();
	await expect.poll(() => soap.seen.at(-1)?.body ?? "").toContain("<wsse:UsernameToken");
	expect(soap.seen.at(-1)?.body).toContain("#PasswordDigest");
	expect(soap.seen.at(-1)?.headers.authorization).toBeUndefined();

	await client.locator('.soap-ops [data-operation="Divide"]').first().click();
	await expect(client.locator('[data-tab="auth"] .k-tab-count')).toHaveText("WSS");
	await expect(main.locator('input[data-field="username"]')).toHaveValue("user");
	expect(errors).toEqual([]);
});

test("the SOAP client loads a WSDL with the username and password under its address, or in it, as Basic auth", async () => {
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
	await expect(client.getByLabel("Username")).toHaveValue("cwsuser");
	await expect(client.getByLabel("Password", { exact: true })).toHaveValue("p@ss");

	await client.getByLabel("Username").fill("other");
	await client.getByLabel("Password", { exact: true }).fill("pw");
	await client.getByLabel("Password", { exact: true }).press("Enter");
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
	expect(errors).toEqual([]);
});
