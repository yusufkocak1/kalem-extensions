import { expect, test } from "@playwright/test";
import { fakeSoap, installSample } from "./api-fakes.js";
import { clickMenu, launch } from "./launch.js";

const cleanup: (() => Promise<void>)[] = [];
test.afterEach(async () => {
	for (const close of cleanup.splice(0)) await close();
});

test("the SOAP client's test suites run their steps with properties, transfers and assertions, as SoapUI's do", async () => {
	const soap = await fakeSoap();
	cleanup.push(soap.close);
	const { app, page, errors, userData } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	const client = await installSample(app, page, "soap-client", "client", "SOAP");

	await client.getByLabel("WSDL address").fill(soap.wsdl);
	await client.getByRole("button", { name: "Load" }).click();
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
	await app.close();

	const again = await launch({ userData });
	cleanup.push(() => again.app.close());
	await again.page.setViewportSize({ width: 1500, height: 950 });
	await clickMenu(again.app, "Extensions", "SOAP Client", "Open SOAP Client");
	await again.page.evaluate(() => {
		(document.querySelector(".tool-dock.dock-bottom") as HTMLElement).style.height = "560px";
	});
	const reopened = again.page.frameLocator('iframe.ext-pane-frame[title="SOAP"]');
	await reopened.getByRole("button", { name: "Tests" }).click();
	await reopened.locator('.soap-test-tree [data-step="Divide"]').click();
	await reopened.getByRole("tab", { name: "Headers" }).click();
	await expect(reopened.locator('.k-kv input[data-col="value"]').first()).toHaveValue("${orderId}");
	await reopened
		.getByRole("tab", { name: /Assertions/ })
		.first()
		.click();
	await expect(reopened.locator(".soap-assert-card")).toHaveCount(1);
});
