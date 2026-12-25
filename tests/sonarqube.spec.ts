import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { installSample } from "./install.js";
import { fakeClaude } from "./fake-claude.js";
import { PROJECT, SONAR_TOKEN, fakeSonar } from "./fake-sonar.js";
import { launch, tempDir } from "./launch.js";
import { expectReadable } from "./readable.js";
import { cleanup, test } from "./test.js";

const ORDER_SERVICE = [
	"package com.acme;",
	"class OrderService {",
	"  String place(Customer customer) {",
	"    return customer.getName();",
	"  }",
	'  String a = "NEW";',
	'  String b = "NEW";',
	"}",
	"",
].join("\n");

async function project(): Promise<string> {
	const folder = await tempDir("sonar");
	await writeFile(
		join(folder, "pom.xml"),
		`<project>
  <parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId></parent>
  <groupId>com.acme</groupId>
  <artifactId>shop</artifactId>
  <dependencies><dependency><groupId>x</groupId><artifactId>y</artifactId></dependency></dependencies>
</project>`,
	);
	await mkdir(join(folder, "src", "main", "java", "com", "acme"), { recursive: true });
	await writeFile(join(folder, "src", "main", "java", "com", "acme", "OrderService.java"), ORDER_SERVICE);
	return folder;
}

async function launchIn(folder: string, extra: { settings?: Record<string, unknown>; env?: Record<string, string> } = {}) {
	const userData = await tempDir("profile");
	await writeFile(
		join(userData, "settings.json"),
		JSON.stringify({
			settings: { language: "en", theme: "light", restoreSession: false, kalemCatalog: false, ...extra.settings },
			welcomed: true,
			workspaces: [folder],
		}),
	);
	return launch({ userData, ...(extra.env ? { env: extra.env } : {}) });
}

async function installSonar(app: ElectronApplication, page: Page, url: string) {
	return installSample(app, page, "sonarqube", "sonar", "SonarQube", "en", async (card) => {
		const address = card.locator("label", { hasText: "SonarQube address" }).locator("input");
		await address.fill(url);
		await address.press("Tab");
		await card.locator('input[type="password"]').fill(SONAR_TOKEN);
		await card.getByRole("button", { name: "Save", exact: true }).click();
		await expect(card.locator('input[type="password"]')).toHaveAttribute("placeholder", "Saved");
	});
}

test("the SonarQube extension finds the project in pom.xml, shows the gate in the status bar, the measures, the issues by file and an issue's code and rule in a tab", async () => {
	const sonar = await fakeSonar();
	cleanup.push(sonar.close);
	const folder = await project();
	const { app, page, errors } = await launchIn(folder);
	await page.setViewportSize({ width: 1400, height: 950 });
	const pane = await installSonar(app, page, sonar.url);

	await expect(pane.locator(".sq-project-key")).toHaveText(PROJECT);
	await expect(pane.locator(".sq-project")).toHaveAttribute("title", /Found in pom\.xml/);
	await expect(pane.locator(".sq-gate")).toHaveAttribute("data-status", "ERROR");
	await expect(pane.locator(".sq-conditions li")).toHaveCount(2);
	await expect(pane.locator(".sq-conditions li").first()).toContainText("new_coverage");
	await expect(pane.locator(".sq-conditions li").first()).toContainText("is 61.5, must be ≥ 80");
	await expect(pane.locator('.sq-card[data-metric="Bugs"]').first()).toContainText("1");
	await expect(pane.locator('.sq-card[data-metric="Bugs"] .sq-rating').first()).toHaveText("E");
	await expectReadable(app, pane, ".sq-rating");
	await expect(pane.locator('.sq-card[data-metric="Coverage"]').first()).toContainText("72.4%");
	await expect(pane.locator('.sq-card[data-metric="Code smells"]').first()).toContainText("46 min of work");
	const status = page.locator('.ext-status-item[data-extension="kalem.sonarqube"]');
	await expect(status).toContainText("Sonar ✗ Failed");

	await pane.locator('[data-view="issues"]').click();
	await expect(pane.locator(".sq-issue")).toHaveCount(3);
	await expect(pane.locator(".sq-file")).toHaveCount(2);
	await expect(pane.locator(".sq-file").first().locator(".sq-file-name")).toHaveText("OrderService.java");
	await expect(pane.locator('[data-view="issues"] .k-tab-count')).toHaveText("3");
	await expect(pane.locator('.sq-chip[data-severity="BLOCKER"] .sq-chip-count')).toHaveText("1");
	await pane.locator('.sq-chip[data-severity="BLOCKER"]').click();
	await expect(pane.locator(".sq-issue")).toHaveCount(1);
	expect(sonar.seen.at(-1)?.url).toContain("severities=BLOCKER");
	// An answer for filters left since is not shown.
	const release = sonar.hold("severities=BLOCKER%2CMAJOR");
	await pane.locator('.sq-chip[data-severity="MAJOR"]').click();
	await expect.poll(() => sonar.seen.some((each) => each.url.includes("severities=BLOCKER%2CMAJOR"))).toBe(true);
	await pane.locator('.sq-chip[data-severity="MAJOR"]').click();
	await expect.poll(() => sonar.seen.at(-1)?.url).toMatch(/severities=BLOCKER(&|$)/);
	await pane.locator('.sq-chip[data-severity="BLOCKER"]').click();
	await expect(pane.locator(".sq-issue")).toHaveCount(3);
	release();
	await page.waitForTimeout(500);
	await expect(pane.locator(".sq-issue")).toHaveCount(3);
	await pane.getByLabel("Filter the issues").fill("password");
	await expect(pane.locator(".sq-issue")).toHaveCount(1);
	await pane.getByLabel("Filter the issues").fill("");

	await pane.locator('.sq-issue[data-severity="BLOCKER"]').click();
	const tab = page.locator('.doc-tab[data-page^="ext-editor:kalem.sonarqube:"]');
	await expect(tab).toContainText("OrderService.java:4");
	const detail = page.frameLocator('iframe.ext-pane-frame[title="OrderService.java:4"]');
	await expect(detail.locator(".sq-detail-title")).toContainText('A "NullPointerException" could be thrown');
	await expect(detail.locator(".sq-sev")).toHaveText("Blocker");
	await expect(detail.locator(".sq-snippet-head")).toContainText("(this folder)");
	await expect(detail.locator('.sq-line[data-hit="true"]')).toHaveCount(1);
	await expect(detail.locator('.sq-line[data-hit="true"]')).toContainText("return customer.getName();");
	await expect(detail.locator(".sq-detail-meta")).toContainText("Null pointers should not be dereferenced · java:S2259");
	await expect(detail.locator(".sq-rule-text")).toContainText("Why is this an issue?");
	await expect(detail.locator(".sq-rule-text")).toContainText("A reference to null should never be dereferenced.");
	await expect(detail.locator(".sq-rule-text script, .sq-rule-text img")).toHaveCount(0);
	await expect(detail.locator(".sq-rule-text pre")).toHaveText("customer.getName();");

	await pane.locator('[data-view="hotspots"]').click();
	await expect(pane.locator(".sq-hotspot")).toHaveCount(1);
	await expect(pane.locator(".sq-hotspot")).toContainText("Config.java:3");
	await pane.locator(".sq-hotspot").click();
	const hotspot = page.frameLocator('iframe.ext-pane-frame[title="Config.java:3"]');
	await expect(hotspot.locator(".sq-snippet-head")).toContainText("(as analysed)");
	await expect(hotspot.locator('.sq-line[data-hit="true"]')).toContainText('MessageDigest.getInstance("MD5")');

	await pane.locator('[data-view="overview"]').click();
	await pane.getByLabel("Branch").selectOption("feature/pay");
	await expect(pane.locator(".sq-gate")).toHaveAttribute("data-status", "OK");
	await expect(status).toContainText("Sonar ✓ Passed");
	expect(sonar.seen.some((each) => each.url.includes("branch=feature%2Fpay"))).toBe(true);
	// What is typed into the project search stays as the answers come.
	await pane.locator(".sq-project").click();
	const box = pane.getByRole("searchbox", { name: "Project" });
	await box.pressSequentially("com");
	await expect.poll(() => sonar.seen.at(-1)?.url).toMatch(/q=com(&|$)/);
	await box.pressSequentially(".acme");
	await expect.poll(() => sonar.seen.at(-1)?.url).toMatch(/q=com\.acme(&|$)/);
	await expect(box).toHaveValue("com.acme");
	// Electron 45 says that the rule's `onerror` was not run; earlier ones say nothing.
	expect(errors.filter((text) => !text.startsWith("Executing inline event handler violates"))).toEqual([]);
});

test("the assistant reads the SonarQube gate, the issues of a file and a rule", async () => {
	test.skip(process.platform === "win32", "The stand-in CLI is a Unix script.");
	const sonar = await fakeSonar();
	cleanup.push(sonar.close);
	const folder = await project();
	await writeFile(join(folder, "sonar-project.properties"), `sonar.projectKey=${PROJECT}\nsonar.sources=src\n`);
	const claude = await fakeClaude(folder, "Kalite kapısı yeni kod kapsamı yüzünden kaldı.", [
		{ name: "sonar_quality_gate", input: {} },
		{ name: "sonar_issues", input: { file: "src/main/java/com/acme/OrderService.java" } },
		{ name: "sonar_rule", input: { key: "java:S2259" } },
	]);
	const { app, page } = await launchIn(folder, { settings: { assistant: true }, env: { KALEM_CLAUDE: claude.path } });
	await page.setViewportSize({ width: 1400, height: 950 });
	const pane = await installSonar(app, page, sonar.url);
	await expect(pane.locator(".sq-gate")).toHaveAttribute("data-status", "ERROR");

	const assistant = page.locator(".assistant");
	await assistant.locator(".assistant-input").fill("Sonar neden kırmızı?");
	await assistant.locator(".assistant-input").press("Enter");
	await expect(assistant.locator(".assistant-assistant").last().locator(".assistant-markdown")).toContainText("Kalite kapısı yeni kod kapsamı yüzünden kaldı.");
	const [call] = await claude.calls();
	const [gate, issues, rule] = call?.tools ?? [];
	expect(gate?.text).toContain(`Project ${PROJECT}: quality gate ERROR`);
	expect(gate?.text).toContain("- FAILED: new_coverage is 61.5 (fails when below 80)");
	expect(gate?.text).toContain("- coverage: 72.4");
	expect(issues?.text).toBe(
		[
			"2 open issues:",
			'- BLOCKER BUG src/main/java/com/acme/OrderService.java:4 [java:S2259] A "NullPointerException" could be thrown; "customer" is nullable here. (10min)',
			'- CRITICAL CODE_SMELL src/main/java/com/acme/OrderService.java:7 [java:S1192] Define a constant instead of duplicating this literal "NEW" 3 times. (6min)',
		].join("\n"),
	);
	expect(rule?.text).toContain("java:S2259: Null pointers should not be dereferenced");
	expect(rule?.text).toContain("```\ncustomer.getName();\n```");
	expect(rule?.text).not.toContain("alert");
});
