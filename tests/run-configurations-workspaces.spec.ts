import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { installSample } from "./install.js";
import { launch, tempDir } from "./launch.js";
import { test } from "./test.js";

/** Two work profiles, the first active: each with its own folders. */
async function launchWithProfiles(first: readonly string[], second: readonly string[]) {
	const userData = await tempDir("profile");
	await writeFile(
		join(userData, "settings.json"),
		JSON.stringify({
			settings: { language: "en", theme: "light", restoreSession: false, kalemCatalog: false },
			welcomed: true,
			workspaces: first,
			activeProfile: "billing",
			profiles: [
				{ id: "billing", name: "Billing", color: "#2563eb", folders: first, overrides: {} },
				{ id: "booking", name: "Booking", color: "#db2777", folders: second, overrides: {} },
			],
		}),
	);
	const launched = await launch({ userData });
	await launched.page.setViewportSize({ width: 1500, height: 1000 });
	return launched;
}

const switchTo = async (page: Page, id: string, name: string) => {
	await page.evaluate((profile) => (window as unknown as { kalem: { switchProfile(id: string): void } }).kalem.switchProfile(profile), id);
	await expect(page.locator(".status-profile")).toHaveText(name);
};

async function writeConfigs(folder: string, configurations: unknown[]): Promise<void> {
	await mkdir(join(folder, ".kalem"), { recursive: true });
	await writeFile(join(folder, ".kalem", "run.json"), JSON.stringify({ version: 1, configurations }));
}

test("Run Configurations show the work profile's folder at once, and copy a configuration to another profile with what it needs", async () => {
	const root = await tempDir("workspaces");
	const billing = join(root, "billing");
	const booking = join(root, "booking");
	await writeConfigs(billing, [
		{ name: "Build", type: "command", commandLine: "echo build" },
		{ name: "Serve", type: "command", commandLine: "echo serve", beforeLaunch: ["Build"] },
	]);
	await writeConfigs(booking, [{ name: "Build", type: "command", commandLine: "echo booking" }]);

	const { app, page, errors } = await launchWithProfiles([billing], [booking]);
	const pane = await installSample(app, page, "run-configurations", "run", "Run");
	await expect(pane.locator("#selected option")).toHaveText(["Build — Command", "Serve — Command"]);

	await switchTo(page, "booking", "Booking");
	await expect(pane.locator("#selected option")).toHaveText(["Build — Command"]);
	await switchTo(page, "billing", "Billing");
	await expect(pane.locator("#selected option")).toHaveText(["Build — Command", "Serve — Command"]);

	// Serve goes to Booking with the Build it runs first; Booking's own Build stays as it is.
	await pane.locator("#edit").click();
	await pane.locator("#configs li", { hasText: "Serve" }).click();
	await expect(pane.locator("#copy-to option")).toHaveText(["Copy to…", "Booking — booking", "Another folder…"]);
	await pane.locator("#copy-to").selectOption({ label: "Booking — booking" });
	await expect(pane.locator("#problems")).toHaveText(`Copied Serve, Build (2) to ${booking}.`);
	const stored = JSON.parse(await readFile(join(booking, ".kalem", "run.json"), "utf8"));
	expect(stored.configurations.map((each: { name: string }) => each.name)).toEqual(["Build", "Serve", "Build (2)"]);
	expect(stored.configurations[0].commandLine).toBe("echo booking");
	expect(stored.configurations[1].beforeLaunch).toEqual(["Build (2)"]);

	// An editor left open when the profile changes is closed: its draft was of the other folder.
	await switchTo(page, "booking", "Booking");
	await expect(pane.locator("#editor")).toBeHidden();
	await expect(pane.locator("#selected option")).toHaveText(["Build — Command", "Serve — Command", "Build (2) — Command"]);

	expect(errors).toEqual([]);
	await app.close();
});
