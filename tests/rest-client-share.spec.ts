import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { type FrameLocator, expect } from "@playwright/test";
import { fakeApi } from "./api-fakes.js";
import { installSample } from "./install.js";
import { launch, stubOpenDialog, tempDir } from "./launch.js";
import { expectFitsSidePanel } from "./narrow.js";
import { cleanup, test } from "./test.js";

const importFile = async (rest: FrameLocator, name: string, content: string) => {
	await rest.getByRole("button", { name: "Import tests or a shared test case" }).click();
	await rest.locator('.rest-import input[type="file"]').setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(content) });
};
const passes = async (rest: FrameLocator, steps: number) => {
	await rest.locator(".rt-test-tree [data-suite]").first().click();
	await rest.getByRole("button", { name: "Run suite" }).click();
	await expect(rest.locator(".rt-test-verdict")).toHaveText("Passed");
	await expect(rest.locator('.rt-test-tree [data-step] .k-dot[data-status="pass"]')).toHaveCount(steps);
};

const con = (name: string, value: string) => `<con:${name}>${value}</con:${name}>`;
const soapUi = (url: string) => {
	const param = (name: string, style: string) => `<con:parameter>${con("name", name)}<con:value/>${con("style", style)}</con:parameter>`;
	const assertion = (type: string, config: string) => `<con:assertion type="${type}" name="${type}">${con("configuration", config)}</con:assertion>`;
	const rest = (name: string, path: string, method: string, inside: string) =>
		`<con:testStep type="restrequest" name="${name}"><con:config service="Api" resourcePath="${path}" methodName="${method}"><con:restRequest name="${name}" mediaType="application/json">${con("endpoint", "${#Project#host}")}${inside}</con:restRequest></con:config></con:testStep>`;
	return `<?xml version="1.0" encoding="UTF-8"?>
<con:soapui-project name="Users project" xmlns:con="http://eviware.com/soapui/config">
<con:interface type="con:RestService" name="Api" basePath=""><con:endpoints>${con("endpoint", url)}</con:endpoints>
<con:resource name="Users" path="/users"><con:parameters>${param("page", "QUERY")}${param("Authorization", "HEADER")}</con:parameters>
<con:method name="List" method="GET"><con:request name="Request 1" mediaType="application/json">${con("endpoint", url)}<con:request/><con:parameters><con:entry key="page" value="1"/></con:parameters></con:request></con:method>
<con:method name="Create" method="POST"/></con:resource></con:interface>
<con:testSuite name="Users"><con:testCase name="Create from the list" failOnError="true">
${rest("List", "/users", "List", `<con:request/>${assertion("Valid HTTP Status Codes", con("codes", "200"))}${assertion("JsonPath Match", con("path", "$.users[0].name") + con("content", "Ayşe Yılmaz"))}${assertion("JMS Status", "")}<con:parameters><con:entry key="page" value="2"/><con:entry key="Authorization" value="Bearer s3cret"/></con:parameters>`)}
<con:testStep type="transfer" name="Pass on"><con:config><con:transfers>${con("name", "id")}${con("sourceType", "Response")}${con("sourceStep", "List")}${con("sourcePath", "$.users[1].id")}${con("targetType", "Request")}${con("targetStep", "Create")}${con("targetPath", "$.after")}${con("type", "JSONPATH")}</con:transfers><con:transfers>${con("name", "page")}${con("sourceType", "Response")}${con("sourceStep", "List")}${con("sourcePath", "$.page")}${con("targetType", "page")}${con("targetStep", "Create")}${con("type", "JSONPATH")}</con:transfers></con:config></con:testStep>
${rest("Create", "/users", "Create", `${con("request", '{"name":"Can","after":0}')}${assertion("Valid HTTP Status Codes", con("codes", "201"))}<con:parameters/>`)}
</con:testCase></con:testSuite>
<con:properties><con:property>${con("name", "host")}${con("value", url)}</con:property></con:properties></con:soapui-project>`;
};

test("the REST client imports a SoapUI project's REST tests, and runs them", async () => {
	const api = await fakeApi();
	cleanup.push(api.close);
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	const rest = await installSample(app, page, "rest-client", "client", "REST");
	await rest.locator(".rest-side-head").getByRole("button", { name: "Tests" }).click();
	await importFile(rest, "users-soapui-project.xml", soapUi(api.url));
	const dialog = rest.locator(".rest-import");
	await expect(dialog.locator(".rest-import-tests")).toContainText("1 test suite, 1 test case, 3 steps, 3 assertions");
	await dialog.getByText("Other parts").click();
	await expect(dialog.locator(".rest-import-skipped")).toContainText("Users › Create from the list › List › JMS Status: Kalem has no JMS Status assertion");
	await dialog.getByRole("button", { name: "Add 1 request and the tests" }).click();
	await passes(rest, 3);
	expect(api.seen.map((each) => `${each.method} ${each.url}`)).toEqual(["GET /users?page=2", "POST /users?page=2"]);
	expect(JSON.parse(api.seen.at(-1)?.body ?? "{}")).toEqual({ name: "Can", after: 2 });
	await importFile(rest, "users-soapui-project.xml", soapUi(api.url));
	await expect(dialog).toContainText("Its tests were imported before");
	await dialog.getByRole("button", { name: "Add 1 request and the tests" }).click();
	await expect(rest.locator(".rt-test-tree [data-suite]")).toHaveCount(1);
	await rest.getByRole("button", { name: "Collection" }).click();
	await expect(rest.locator("[data-request]")).toHaveCount(1);
	expect(errors).toEqual([]);
});

test("the REST client makes a Postman collection's scripts test suites, and tells what it left out", async () => {
	const api = await fakeApi();
	cleanup.push(api.close);
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	const rest = await installSample(app, page, "rest-client", "client", "REST");
	await rest.locator(".rest-side-head").getByRole("button", { name: "Tests" }).click();
	const event = (listen: string, ...exec: string[]) => ({ listen, script: { exec } });
	await importFile(
		rest,
		"users.postman_collection.json",
		JSON.stringify({
			info: { name: "Users", schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },
			variable: [{ key: "baseUrl", value: api.url }],
			auth: { type: "bearer", bearer: [{ key: "token", value: "s3cret" }] },
			item: [
				{
					name: "Flow",
					item: [
						{
							name: "List",
							request: { method: "GET", url: { raw: "{{baseUrl}}/users?page=2" } },
							event: [event("test", 'pm.test("ok", () => {', "  const json = pm.response.json();", "  pm.response.to.have.status(200);", '  pm.expect(json.users[0].name).to.eql("Ayşe Yılmaz");', "  pm.expect(json.users).to.have.lengthOf(2);", '  pm.environment.set("second", json.users[1].name);', "});", "pm.sendRequest(url, done);")],
						},
						{
							name: "Create",
							request: { method: "POST", url: "{{baseUrl}}/users", body: { mode: "raw", raw: '{"name":"{{second}}","role":"{{role}}","ref":"{{$guid}}"}', options: { raw: { language: "json" } } } },
							event: [event("prerequest", 'pm.variables.set("role", "admin");'), event("test", "pm.response.to.have.status(201);")],
						},
					],
				},
			],
		}),
	);
	const dialog = rest.locator(".rest-import");
	await dialog.getByText("Other parts").click();
	await expect(dialog.locator(".rest-import-skipped")).toContainText("Users › Flow › List: pm.sendRequest(url, done)");
	await expectFitsSidePanel(rest, "REST import tests");
	await dialog.getByRole("button", { name: "Add 2 requests and the tests" }).click();
	await passes(rest, 4);
	const sent = JSON.parse(api.seen.at(-1)?.body ?? "{}");
	expect(sent).toMatchObject({ name: "Mehmet Kaya", role: "admin" });
	expect(sent.ref).toMatch(/^[\da-f-]{36}$/);
	expect(errors).toEqual([]);
});

test("a REST test case is given to someone as a file, and what comes back patches it", async () => {
	const api = await fakeApi();
	cleanup.push(api.close);
	const folder = await tempDir("share");
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	const rest = await installSample(app, page, "rest-client", "client", "REST");
	await rest.getByLabel("URL").fill(`${api.url}/users?page=2`);
	await rest.getByRole("tab", { name: /Auth/ }).click();
	await rest.getByRole("button", { name: "Bearer" }).click();
	await rest.locator(".rest-auth input").fill("s3cret");
	await rest.locator(".rest-name").fill("Users");
	await rest.getByRole("button", { name: "More" }).click();
	await rest.getByRole("menuitem", { name: "Add to test" }).click();
	await rest.locator(".rt-add-dialog").getByRole("button", { name: "Add", exact: true }).click();
	await rest.locator('.rt-test-tree [data-case="TestCase"]').click();
	await rest.getByRole("button", { name: "Share", exact: true }).click();
	const share = rest.locator(".share-dialog");
	await expect(share).toContainText("Passwords and tokens stay out (1)");
	await expectFitsSidePanel(rest, "REST share");
	await stubOpenDialog(app, [folder]);
	await share.getByRole("button", { name: "Save to a folder" }).click();
	await expect(share.getByRole("status")).toContainText("TestCase.kalem-test.json");
	await share.getByRole("button", { name: "Save to a folder" }).click();
	await expect(share.getByRole("status")).toContainText("TestCase 2.kalem-test.json");
	expect((await readdir(folder)).sort()).toEqual(["TestCase 2.kalem-test.json", "TestCase.kalem-test.json"]);
	await share.getByRole("button", { name: "Close" }).click();
	const text = await readFile(join(folder, "TestCase.kalem-test.json"), "utf8");
	expect(text).not.toContain("s3cret");

	// It comes back with a changed address and one more check; here the name was changed since.
	const file = JSON.parse(text);
	file.bases = { [file.cases[0].id]: structuredClone(file.cases[0]) };
	const [step] = file.cases[0].steps;
	step.url = `${api.url}/users?page=3`;
	step.assertions.push({ id: "new", type: "path", expression: "$.users[0].name", expected: "Ayşe Yılmaz" });
	await rest.locator('.rt-test-tree [data-step="Users"]').click();
	await rest.locator(".rt-tests-main").getByLabel("Step name").fill("My users");
	await importFile(rest, "TestCase.kalem-test.json", JSON.stringify({ ...file }));
	const change = (part: string) => share.locator(`.share-change[data-part="${part}"]`);
	await expect(change("url").getByRole("checkbox")).toBeChecked();
	await expect(change("url")).toContainText("+ ");
	await expect(change("assertion")).toContainText("Added");
	await expect(change("name")).toContainText("Only yours differs");
	await expect(change("name").getByRole("checkbox")).not.toBeChecked();
	await expect(share.locator(".share-change")).toHaveCount(3);
	await expectFitsSidePanel(rest, "REST patch");
	await share.getByRole("button", { name: "Apply 2 changes" }).click();
	await expect(rest.locator(".rt-test-tree [data-case]")).toHaveCount(1);
	await expect(rest.locator('.rt-test-tree [data-step="My users"]')).toBeVisible();
	await passes(rest, 1);
	expect(api.seen.at(-1)).toMatchObject({ url: "/users?page=3", headers: { authorization: "Bearer s3cret" } });

	// Someone who does not have it takes it as a new one.
	await rest.getByRole("button", { name: "Delete" }).click();
	await rest.getByRole("button", { name: "Delete the suite?" }).click();
	await importFile(rest, "TestCase.kalem-test.json", text);
	await share.getByRole("button", { name: "Add 1 test case" }).click();
	await expect(rest.locator('.rt-test-tree [data-step="Users"]')).toBeVisible();
	expect(errors).toEqual([]);
});
