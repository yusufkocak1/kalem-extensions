import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { ElectronApplication, FrameLocator, Locator, Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { clickMenu, stubOpenDialog, tempDir } from "./launch.js";
import { EXTENSIONS, PACK } from "./paths.js";

/** Packs an extension of this repository, installs it from the file and returns its card in Settings. */
export async function installExtension(
	app: ElectronApplication,
	page: Page,
	name: string,
	{ permissions = [] as readonly string[], settings = {} as Record<string, string> } = {},
): Promise<Locator> {
	const packagePath = join(await tempDir(name), `${name}.kalem-ext`);
	execFileSync(process.execPath, [PACK, join(EXTENSIONS, name), packagePath]);
	await stubOpenDialog(app, [packagePath]);
	await clickMenu(app, "Extensions", "Manage Extensions…");
	const block = page.locator('[data-block="extensions"]');
	await block.locator(".ext-intro").getByRole("button", { name: "Install from File…" }).click();
	const preview = block.locator(".ext-preview");
	for (const text of permissions) await expect(preview).toContainText(text);
	await preview.getByRole("button", { name: "Install", exact: true }).click();
	const card = block.locator(`.ext-card[data-extension="kalem.${name}"]`);
	await expect(card.locator(".ext-badge")).toHaveText("Running");
	for (const [label, value] of Object.entries(settings)) {
		const field = card.locator("label", { hasText: label }).locator("input, select");
		if (!(await field.isVisible())) await card.getByRole("button", { name: "Settings", exact: true }).click();
		if (await field.evaluate((element) => element.tagName === "SELECT")) {
			await field.selectOption(value);
			continue;
		}
		await field.fill(value);
		await field.press("Tab");
	}
	return card;
}

/** Shows an extension's pane by its stripe button and returns its frame. */
export async function openPane(page: Page, extension: string, pane: string, title: string): Promise<FrameLocator> {
	await page.locator(`.dock-stripe [data-pane="ext:kalem.${extension}/${pane}"]`).click();
	return page.frameLocator(`iframe.ext-pane-frame[title="${title}"]`);
}

/** An editor tab of an extension, by its title. */
export const editorFrame = (page: Page, title: string): FrameLocator => page.frameLocator(`iframe.ext-pane-frame[title="${title}"]`);

/** Shows the assistant: its rail button toggles it, so it is clicked only when the assistant is hidden. */
export async function showAssistant(page: Page): Promise<Locator> {
	const assistant = page.locator(".assistant");
	if (!(await assistant.locator(".assistant-input").isVisible())) await page.locator(".assistant-rail-button").click();
	await expect(assistant.locator(".assistant-input")).toBeVisible();
	return assistant;
}
