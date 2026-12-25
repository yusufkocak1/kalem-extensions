import { type FrameLocator, expect } from "@playwright/test";
import { fakeApi } from "./api-fakes.js";
import { fakeClaude } from "./fake-claude.js";
import { installSample, showAssistant } from "./install.js";
import { clickMenu, launch, tempDir } from "./launch.js";
import { expectFitsSidePanel } from "./narrow.js";
import { expectReadable } from "./readable.js";
import { cleanup, test } from "./test.js";

const addEnvironment = async (rest: FrameLocator, url: string) => {
	await rest.getByRole("button", { name: "Environments" }).click();
	const dialog = rest.locator(".rest-dialog");
	await dialog.getByRole("button", { name: "Add environment" }).click();
	await dialog.locator('input[data-col="name"]').fill("Local");
	await dialog.locator('.k-kv input[data-col="key"]').first().fill("baseUrl");
	await dialog.locator('.k-kv input[data-col="value"]').first().fill(url);
	await dialog.getByRole("button", { name: "Done" }).click();
};
const saveUsers = async (rest: FrameLocator) => {
	await rest.getByLabel("URL").fill("{{baseUrl}}/users?page=2");
	await rest.getByRole("tab", { name: /Auth/ }).click();
	await rest.getByRole("button", { name: "Bearer" }).click();
	await expect(rest.getByRole("button", { name: "Show" })).toBeVisible();
	await rest.locator(".rest-auth input").fill("s3cret");
	await rest.locator(".rest-name").fill("Users");
	await rest.getByRole("button", { name: "Save", exact: true }).click();
};

test("the REST client's test suites pass values between requests, check them, and are kept", async () => {
	const api = await fakeApi();
	cleanup.push(api.close);
	const { app, page, errors, userData } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	const rest = await installSample(app, page, "rest-client", "client", "REST");
	await addEnvironment(rest, api.url);
	await saveUsers(rest);

	// A request becomes a step of a new suite's case.
	await rest.getByRole("button", { name: "More" }).click();
	await rest.getByRole("menuitem", { name: "Add to test" }).click();
	await rest.locator(".rt-add-dialog").getByRole("button", { name: "Add", exact: true }).click();
	await expect(rest.locator(".rest-side-head").getByRole("button", { name: "Tests" })).toHaveAttribute("aria-pressed", "true");
	const tree = rest.locator(".rt-test-tree");
	const status = (step: string) => tree.locator(`[data-step="${step}"] .k-dot`);
	await expect(tree.locator('[data-step="Users"]')).toHaveAttribute("aria-selected", "true");
	await expect(rest.locator('[data-assertion="status"]')).toBeVisible();
	await rest.getByRole("button", { name: "Run step" }).click();
	await expect(rest.locator(".rt-test-verdict")).toHaveText("Passed");
	expect(api.seen.at(-1)).toMatchObject({ method: "GET", url: "/users?page=2" });
	expect(api.seen.at(-1)?.headers.authorization).toBe("Bearer s3cret");

	// From the response's tree: a value to check, and one to pass on.
	await rest.getByRole("tab", { name: "Response" }).click();
	await rest.getByRole("button", { name: "Tree" }).click();
	const row = (name: string) => rest.locator(`.rt-tree-row[data-name="${name}"]`).first();
	await row("name").hover();
	await row("name").getByRole("button", { name: "Assert" }).click();
	await expect(rest.locator('[data-assertion="path"]').getByLabel("Value to check")).toHaveValue("$.users[0].name");
	await expect(rest.locator('[data-assertion="path"]').getByLabel("Expected")).toHaveValue("Ayşe Yılmaz");
	await row("score").hover();
	await row("score").getByRole("button", { name: "Transfer" }).click();
	const card = rest.locator('.rt-assert-card[data-transfer="0"]');
	await expect(card.getByLabel("Value to take")).toHaveValue("$.users[0].score");
	await expect(card.getByLabel("Property")).toHaveValue("score");
	await rest.getByRole("button", { name: "Add transfer" }).click();
	const second = rest.locator('.rt-assert-card[data-transfer="1"]');
	await second.getByRole("button", { name: "Choose from the response" }).click();
	await second.getByLabel("Search a name or a value").fill("header request-id");
	await second.locator(".transfer-value").click();
	await expect(second.getByLabel("Value to take")).toHaveValue(/^header:x-request-id$/i);
	await expect(second.locator(".transfer-found")).toHaveText("r-1");
	await second.getByLabel("Property").fill("requestId");

	// A Groovy step, and a request that uses it all.
	await tree.locator('[data-case="TestCase"]').click();
	const add = async (kind: string) => {
		await tree.locator('[data-case="TestCase"]').click();
		await rest.getByLabel("Step to add").selectOption({ label: kind });
		await rest.getByRole("button", { name: "Add step" }).click();
	};
	await add("Groovy script");
	await rest
		.getByLabel("Groovy script")
		.fill('def body = new groovy.json.JsonSlurper().parseText(context.expand(\'${Users#Response}\'))\ntestRunner.testCase.setPropertyValue("count", "" + body.users.size())\nreturn body.users[1].name');
	await add("Empty request");
	await rest.locator(".rt-test-name").fill("Create");
	await rest.getByLabel("Method").last().selectOption("POST");
	await rest.locator(".rt-tests-main").getByLabel("URL").fill("{{baseUrl}}/users");
	const main = rest.locator(".rt-tests-main");
	await main.getByRole("tab", { name: /Body/ }).click();
	await main.getByRole("button", { name: "JSON" }).click();
	await main.getByLabel("Body", { exact: true }).fill('{"name":"${Groovy script#result}","score":{{score}},"count":{{count}},"rid":"{{requestId}}","old":0}');
	await expectFitsSidePanel(rest, "REST test request");
	await rest.locator(".rt-test-tree [data-suite]").first().click();
	await rest.getByRole("button", { name: "Run suite" }).click();
	await expect(rest.locator(".rt-test-verdict")).toHaveText("Passed");
	for (const step of ["Users", "Transfer score", "Groovy script", "Create"]) await expect(status(step)).toHaveAttribute("data-status", "pass");
	expect(JSON.parse(api.seen.at(-1)?.body ?? "{}")).toEqual({ name: "Mehmet Kaya", score: 9.5, count: 2, rid: "r-1", old: 0 });

	// A transfer into the body shows in the step, and a wrong value fails the suite.
	await tree.locator('[data-step="Transfer score"]').click();
	await rest.getByRole("button", { name: "Add transfer" }).click();
	const third = rest.locator('.rt-assert-card[data-transfer="2"]');
	await third.getByLabel("Value to take").fill("$.users[?(@.active == false)].id");
	await third.getByLabel("Target", { exact: true }).selectOption("Request");
	await third.getByLabel("Target step").selectOption({ label: "Create" });
	await third.getByLabel("Place in the body").fill("$.old");
	await expectFitsSidePanel(rest, "REST test transfer");
	await tree.locator('[data-step="Users"]').click();
	await main.getByRole("tab", { name: /Assertions/ }).first().click();
	await rest.locator('[data-assertion="path"]').getByLabel("Expected").fill("Ayşe");
	await tree.locator('[data-case="TestCase"]').click();
	await rest.getByText("Stop on failure").click();
	await rest.getByRole("button", { name: "Run test case" }).click();
	await expect(rest.locator(".rt-test-verdict")).toHaveText("Failed");
	await expect(rest.locator('.rt-steps [data-step="Users"] .rt-step-message')).toHaveText("1 of 2 assertions failed");
	expect(JSON.parse(api.seen.at(-1)?.body ?? "{}").old).toBe(2);
	await expectFitsSidePanel(rest, "REST test case");
	await tree.locator('[data-step="Create"]').click();
	await main.getByRole("tab", { name: /Body/ }).click();
	await expect(main.getByLabel("Body", { exact: true })).toHaveValue('{"name":"${Groovy script#result}","score":{{score}},"count":{{count}},"rid":"{{requestId}}","old":2}');
	await expectReadable(app, rest, ".rt-op-icon");
	expect(errors).toEqual([]);
	await app.close();

	const again = await launch({ userData });
	await again.page.setViewportSize({ width: 1500, height: 950 });
	await clickMenu(again.app, "Extensions", "REST Client", "Open REST Client");
	const reopened = again.page.frameLocator('iframe.ext-pane-frame[title="REST"]');
	await expect(reopened.locator('.rt-test-tree [data-step="Create"]')).toHaveAttribute("aria-selected", "true");
	await expect(reopened.locator(".rt-test-tree [data-step]")).toHaveCount(4);
	expect(again.errors).toEqual([]);
});

test("the assistant reads, changes and runs the REST client's test suites, asking first", async () => {
	test.skip(process.platform === "win32", "The stand-in CLI is a Unix script.");
	const api = await fakeApi();
	cleanup.push(api.close);
	const at = { suite: "Users API", testCase: "Create a user" };
	const claude = await fakeClaude(await tempDir("rest-agent"), "Testler hazır.", [
		{
			name: "rest_edit_tests",
			input: {
				...at,
				create: true,
				edits: [
					{ action: "add_step", saved: "Users", values: { type: "request", name: "List" } },
					{ action: "add_step", values: { type: "request", name: "Create", method: "POST", url: "{{baseUrl}}/users", body: { name: "?", role: "admin" } } },
					{
						action: "add_step",
						after: "List",
						values: { type: "transfer", name: "Pass on", transfers: [{ source: "List", expression: "$.users[0].name", target: "Request", targetStep: "Create", targetPath: "$.name" }] },
					},
					{ action: "add_assertion", step: "Create", values: { type: "path", expression: "$.id", expected: "42" } },
					{ action: "add_assertion", step: "Create", values: { type: "header", name: "content-type", expected: "json" } },
				],
			},
		},
		{ name: "rest_test_case", input: { ...at, step: "List" } },
		{ name: "rest_edit_tests", input: { ...at, edits: [{ action: "update_step", step: "Create", values: { method: "SEND" } }] } },
		{ name: "rest_run_tests", input: { suite: "Users API" } },
	]);
	const { app, page, errors } = await launch({ settings: { assistant: true }, env: { KALEM_CLAUDE: claude.path } });
	await page.setViewportSize({ width: 1500, height: 950 });
	const rest = await installSample(app, page, "rest-client", "client", "REST");
	await addEnvironment(rest, api.url);
	await saveUsers(rest);
	await rest.getByRole("button", { name: "Tests" }).click();
	await expect(rest.locator(".rt-tests-side")).toContainText("No test suites yet");

	const assistant = await showAssistant(page);
	await assistant.locator(".assistant-input").fill("Test yaz");
	await assistant.locator(".assistant-input").press("Enter");
	for (const text of ["Pass on", "SEND", "rest_run_tests"])
		await assistant.locator(".assistant-approval", { hasText: text }).getByRole("button", { name: "Allow", exact: true }).click();
	await expect(assistant.locator(".assistant-assistant").last().locator(".assistant-markdown")).toContainText("Testler hazır.", { timeout: 40_000 });

	const [call] = await claude.calls();
	const texts = (call?.tools ?? []).map((each) => each.text);
	expect(texts[0]).toContain("Users API › Create a user: made the test suite Users API; made the test case Create a user; added the request step List as number 1");
	expect(texts[0]).not.toContain("Note:");
	expect(texts[1]).toContain('"auth": "bearer"');
	expect(texts[1]).not.toContain("s3cret");
	expect(texts[2]).toContain("Edit 1: A request's method is one of GET, POST");
	expect(texts[3]).toContain("Users API: PASS");
	expect(api.seen.at(-1)?.headers["content-type"]).toBe("application/json");
	expect(JSON.parse(api.seen.at(-1)?.body ?? "{}")).toEqual({ name: "Ayşe Yılmaz", role: "admin" });

	const tree = rest.locator(".rt-test-tree");
	await expect(tree.locator("[data-step]")).toHaveCount(3);
	await tree.locator('[data-step="Create"]').click();
	const main = rest.locator(".rt-tests-main");
	await main.getByRole("tab", { name: /Body/ }).click();
	await expect(main.getByLabel("Body", { exact: true })).toHaveValue(/"name": "Ayşe Yılmaz"/);
	expect(errors).toEqual([]);
});
