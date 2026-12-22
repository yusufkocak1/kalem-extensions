import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { installSample } from "./api-fakes.js";
import { launch, stubOpenDialog, tempDir } from "./launch.js";
import { test } from "./test.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Ada",
			GIT_AUTHOR_EMAIL: "ada@example.com",
			GIT_COMMITTER_NAME: "Ada",
			GIT_COMMITTER_EMAIL: "ada@example.com",
		},
	});
}

async function repository(folder: string, branch: string): Promise<void> {
	await mkdir(folder, { recursive: true });
	git(folder, "init", "-q", "-b", branch);
	await writeFile(join(folder, "a.txt"), "a\n");
	git(folder, "add", ".");
	git(folder, "commit", "-q", "-m", "First commit");
}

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

test("Git follows the work profile: the repositories of its folders, those under them, and those added in it", async () => {
	const root = await tempDir("workspaces");
	const billing = join(root, "billing");
	const services = join(root, "services");
	const extra = join(root, "extra");
	await repository(billing, "invoices");
	await repository(join(services, "api"), "api-main");
	await repository(join(services, "web"), "web-main");
	await repository(extra, "extra-main");

	const { app, page, errors } = await launchWithProfiles([billing], [services]);
	const pane = await installSample(app, page, "git", "git", "Git");
	await pane.getByRole("button", { name: "Trust…" }).click();
	await pane.locator(".g-dialog").getByRole("button", { name: "Trust", exact: true }).click();
	await expect(pane.locator(".gp-branch")).toContainText("invoices");
	await expect(page.locator(".ext-status-item")).toContainText("invoices");

	// The folder of the other profile holds two repositories: both are found, without a reload.
	await switchTo(page, "booking", "Booking");
	await expect(pane.locator("select.gp-repo option")).toHaveText(["api", "web"]);
	await expect(pane.locator(".gp-banner")).toContainText(join(services, "api"));
	await expect(pane.locator(".g-notice.error")).toHaveCount(0);

	// A repository added is chosen at once; a second one too.
	await stubOpenDialog(app, [extra]);
	await pane.getByRole("button", { name: "More" }).click();
	await pane.locator(".g-menu").getByRole("menuitem", { name: "Add a Repository…" }).click();
	await expect(pane.locator(".g-notice")).toContainText("Added extra.");
	await expect(pane.locator("select.gp-repo")).toHaveValue(extra);
	await stubOpenDialog(app, [join(services, "web")]);
	await pane.getByRole("button", { name: "More" }).click();
	await pane.locator(".g-menu").getByRole("menuitem", { name: "Add a Repository…" }).click();
	await expect(pane.locator(".g-notice")).toContainText("web is already in the list.");
	await expect(pane.locator("select.gp-repo")).toHaveValue(join(services, "web"));
	await expect(pane.locator("select.gp-repo option")).toHaveText(["api", "web", "extra"]);

	// Back in the first profile: its repository, and not the one added in the other.
	await switchTo(page, "billing", "Billing");
	await expect(pane.locator(".gp-repo-name")).toHaveText("billing");
	await expect(pane.locator(".gp-branch")).toContainText("invoices");
	await expect(pane.locator("select.gp-repo")).toHaveCount(0);

	// And the one chosen in the other profile is chosen again there.
	await switchTo(page, "booking", "Booking");
	await expect(pane.locator("select.gp-repo")).toHaveValue(join(services, "web"));

	expect(errors).toEqual([]);
	await app.close();
});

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
