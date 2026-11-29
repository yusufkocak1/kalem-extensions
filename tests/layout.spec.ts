import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, type FrameLocator, type Page, test } from "@playwright/test";
import { fakeSoap, installSample } from "./api-fakes.js";
import { launch, tempDir } from "./launch.js";
import { findLayoutProblems, frameOf, type LayoutProblem } from "./layout-audit.js";

const SHOTS = process.env.LAYOUT_SHOTS;

const LONG_BRANCH =
	"feature/JIRA-12345-a-very-long-branch-name-that-keeps-going-and-going-past-any-pane";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Ada Lovelace-Byron With A Long Name",
			GIT_AUTHOR_EMAIL: "ada@example.com",
			GIT_COMMITTER_NAME: "Ada",
			GIT_COMMITTER_EMAIL: "ada@example.com",
		},
	});
}

async function longRepository(): Promise<string> {
	const folder = await tempDir("repo");
	git(folder, "init", "-q", "-b", "main");
	await writeFile(join(folder, "a.txt"), "one\n");
	git(folder, "add", ".");
	git(
		folder,
		"commit",
		"-q",
		"-m",
		"First commit with a subject line that is far longer than any pane is wide, as people write them",
	);
	git(folder, "switch", "-q", "-c", LONG_BRANCH);
	const deep = join(
		folder,
		"src",
		"main",
		"java",
		"com",
		"example",
		"very",
		"deeply",
		"nested",
		"package",
	);
	await mkdir(deep, { recursive: true });
	await writeFile(
		join(deep, "AVeryLongClassNameThatDoesNotFitAnywhereReasonable.java"),
		"class A {}\n",
	);
	git(folder, "add", ".");
	git(folder, "commit", "-q", "-m", "Feature work");
	git(folder, "tag", "v1.0.0-release-candidate-with-a-long-tag-name");
	await writeFile(join(folder, "a.txt"), "changed\n");
	await writeFile(
		join(deep, "AnotherUntrackedFileWithAnEvenLongerNameThanTheFirstOne.properties"),
		"x=1\n",
	);
	return folder;
}

const PANES = [
	{ name: "git", pane: "git", title: "Git", views: ".gp-tabs .k-tab" },
	{ name: "graylog", pane: "search", title: "Graylog" },
	{ name: "jenkins", pane: "jenkins", title: "Jenkins", views: ".jk-views .k-tab" },
	{ name: "log-viewer", pane: "logs", title: "Logs" },
	{ name: "rest-client", pane: "client", title: "REST" },
	{ name: "run-configurations", pane: "run", title: "Run" },
	{ name: "soap-client", pane: "client", title: "SOAP" },
] as const;

const ONLY = process.env.LAYOUT_ONLY?.split(",");
const CHOSEN = PANES.filter((pane) => ONLY === undefined || ONLY.includes(pane.name));

const PLACES = [
	{ dock: "left", size: 200, window: [1280, 800] },
	{ dock: "left", size: 340, window: [1280, 800] },
	{ dock: "right", size: 160, window: [1280, 800] },
	{ dock: "right", size: 380, window: [1280, 800] },
	{ dock: "bottom", size: 160, window: [900, 700] },
	{ dock: "bottom", size: 420, window: [1500, 950] },
] as const;

async function place(page: Page, id: string, dock: string, size: number): Promise<void> {
	await page.evaluate(
		({ id, dock, size, all }) => {
			const places: Record<string, string> = {};
			for (const pane of all) places[pane] = "hidden";
			places[id] = dock;
			const bridge = (window as unknown as { kalem: { updateSettings(patch: object): void } })
				.kalem;
			bridge.updateSettings({
				panePlaces: {
					outline: "left",
					files: "left",
					confluence: "left",
					jira: "left",
					notes: "right",
					...places,
				},
				...(dock === "left" ? { navigation: true, sidePane: id, navigationWidth: size } : {}),
				...(dock === "right" ? { rightDock: true, rightPane: id, rightWidth: size } : {}),
				...(dock === "bottom" ? { bottomDock: true, bottomPane: id, bottomHeight: size } : {}),
			});
		},
		{ id, dock, size, all: PANES.map((p) => `ext:kalem.${p.name}/${p.pane}`) },
	);
	await page.evaluate(() => {
		(document.querySelector(".tool-dock.dock-bottom") as HTMLElement | null)?.style.removeProperty(
			"height",
		);
	});
}

async function fill(frame: FrameLocator, name: string, soap: string, log: string): Promise<void> {
	if (name === "rest-client") {
		await frame
			.getByPlaceholder(/Enter a URL/)
			.fill(
				`https://api.example.com/v1/organisations/acme/projects/${"segment/".repeat(12)}items?filter=active&sort=name`,
			);
	}
	if (name === "soap-client") {
		const operation = frame.locator('.soap-ops [data-operation="CreateOrder"]').first();
		await expect(frame.getByLabel("WSDL address")).toBeVisible();
		if (!(await operation.isVisible())) {
			await frame.getByLabel("WSDL address").fill(soap);
			await frame.getByRole("button", { name: "Load" }).click();
		}
		await operation.click();
	}
	if (name === "log-viewer") {
		const entry = frame.locator(".lv-entry").first();
		const path = frame.getByLabel("Log file path");
		await expect(entry.or(path)).toBeVisible();
		if (await path.isVisible()) {
			await path.fill(log);
			await frame.getByRole("button", { name: "Open", exact: true }).click();
		}
		await expect(entry).toBeVisible();
	}
}

test("extension panes keep their layout in every dock, narrow and wide", async () => {
	test.setTimeout(600_000);
	const folder = await longRepository();
	const userData = await tempDir("profile");
	await writeFile(
		join(userData, "settings.json"),
		JSON.stringify({
			settings: { language: "en", theme: "light", restoreSession: false, kalemCatalog: false },
			welcomed: true,
			workspaces: [folder],
		}),
	);
	const soap = await fakeSoap();
	const log = join(folder, "application-server-with-a-long-name.log");
	await writeFile(
		log,
		[
			"2026-11-25 10:00:00 INFO  [main] com.example.very.deeply.nested.package.ApplicationStarter Started in 2.1 seconds",
			`2026-11-25 10:00:01 WARN  [http-nio-8080-exec-1] ${"x".repeat(240)}`,
			'2026-11-25 10:00:02 ERROR [http-nio-8080-exec-2] Request failed: java.lang.NullPointerException: Cannot invoke "String.length()" because "value" is null',
			"\tat com.example.very.deeply.nested.package.AVeryLongClassNameThatDoesNotFitAnywhereReasonable.method(AVeryLongClassNameThatDoesNotFitAnywhereReasonable.java:42)",
			"",
		].join("\n"),
	);
	const { app, page } = await launch({ userData });
	await page.setViewportSize({ width: 1500, height: 950 });
	for (const { name, pane, title } of CHOSEN) {
		const frame = await installSample(app, page, name, pane, title);
		if (name === "git") {
			await frame.getByRole("button", { name: "Trust…" }).click();
			await frame.locator(".g-dialog").getByRole("button", { name: "Trust", exact: true }).click();
			await expect(frame.locator(".gp-branch")).toContainText("feature/");
			const status = page.locator('.ext-status-item[data-extension="kalem.git"]');
			await expect(status).toContainText("feature/");
			if (SHOTS !== undefined)
				await page.locator(".statusbar").screenshot({ path: join(SHOTS, "statusbar.png") });
			const fits = await status.evaluate(
				(item) =>
					item.scrollWidth <= item.clientWidth ||
					getComputedStyle(item).textOverflow === "ellipsis",
			);
			expect(fits).toBe(true);
		}
	}
	await page.locator('.doc-tab[data-page="settings"] .doc-tab-close').click();

	const found: string[] = [];
	for (const { name, pane, title, ...rest } of CHOSEN) {
		const views = "views" in rest ? (rest.views as string) : undefined;
		const id = `ext:kalem.${name}/${pane}`;
		for (const { dock, size, window } of PLACES) {
			await page.setViewportSize({ width: window[0], height: window[1] });
			await place(page, id, dock, size);
			const iframe = page.locator(
				`.tool-dock.dock-${dock} iframe.ext-pane-frame[title="${title}"]`,
			);
			await expect(iframe).toBeVisible();
			await page.waitForTimeout(400);
			await fill(
				page.frameLocator(`.tool-dock.dock-${dock} iframe.ext-pane-frame[title="${title}"]`),
				name,
				soap.wsdl,
				log,
			);
			await page.waitForTimeout(200);
			const frame = await frameOf(iframe);
			const tabs = views === undefined ? 1 : await frame.locator(views).count();
			for (let view = 0; view < tabs; view++) {
				if (views !== undefined) {
					await frame.locator(views).nth(view).click();
					await page.waitForTimeout(300);
				}
				const label = `${name}${views === undefined ? "" : `.${view}`}-${dock}-${size}`;
				if (SHOTS !== undefined) {
					await page
						.locator(`.tool-dock.dock-${dock}`)
						.screenshot({ path: join(SHOTS, `${label}.png`) });
				}
				const problems: LayoutProblem[] = await findLayoutProblems(frame);
				for (const problem of problems)
					found.push(`${label}: ${problem.kind} ${problem.where} (${problem.detail})`);
			}
			if (views !== undefined) await frame.locator(views).first().click();
		}
	}
	await app.close();
	await soap.close();
	expect(found).toEqual([]);
});
