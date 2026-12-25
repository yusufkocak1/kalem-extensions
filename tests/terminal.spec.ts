import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type FrameLocator, type Page, expect } from "@playwright/test";
import { fakeClaude } from "./fake-claude.js";
import { installExtension, openPane, showAssistant } from "./install.js";
import { launch, tempDir } from "./launch.js";
import { test } from "./test.js";

/** Types into the terminal that has the focus, as a person would. */
async function type(page: Page, text: string) {
	await page.keyboard.type(text, { delay: 5 });
	await page.keyboard.press("Enter");
}

const screen = (pane: FrameLocator) => pane.locator(".tm-term:not([hidden]) .xterm-rows");

test.skip(process.platform === "win32", "The terminal's real mode is for Linux and macOS.");

test("the Terminal extension runs the shell in a real terminal: commands, cd, colours, Ctrl+C, its size, tabs, and starting again", async () => {
	const folder = await tempDir("terminal-folder");
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1400, height: 900 });
	await installExtension(app, page, "terminal", { permissions: ["Run programs on this computer"], settings: { "Shell (empty": "/bin/bash" } });
	const pane = await openPane(page, "terminal", "terminals", "Terminal");
	await expect(pane.locator(".tm-tab")).toHaveCount(1);
	await expect(pane.locator(".tm-tab")).toHaveAttribute("title", /· pty$/);
	await expect(pane.locator(".xterm-helper-textarea")).toBeFocused();
	await expect(screen(pane)).toContainText(/[#$] *$/);

	await type(page, "echo kalem-$((6*7))");
	await expect(screen(pane)).toContainText("kalem-42");
	await type(page, `cd ${folder} && pwd`);
	await expect(screen(pane)).toContainText(folder);
	await type(page, "printf '\\033[31mkirmizi\\033[0m\\n'");
	await expect(pane.locator(".tm-term:not([hidden]) .xterm-fg-1", { hasText: "kirmizi" })).toBeVisible();

	await type(page, "stty size");
	const stty = () =>
		screen(pane).evaluate((rows) => {
			const lines = [...rows.children].map((row) => row.textContent?.trim() ?? "");
			return lines.filter((line) => /^\d+ \d+$/.test(line)).at(-1) ?? "";
		});
	await expect.poll(stty).toMatch(/^\d+ \d+$/);
	const [rows, cols] = (await stty()).split(" ").map(Number);
	expect(rows).toBeGreaterThan(5);
	expect(cols).toBeGreaterThan(60);

	await type(page, "sleep 30");
	await page.waitForTimeout(400);
	await page.keyboard.press("Control+c");
	await type(page, "echo after-interrupt");
	await expect(screen(pane)).toContainText("after-interrupt", { timeout: 5000 });

	await pane.getByRole("button", { name: "New terminal", exact: true }).click();
	await expect(pane.locator(".tm-tab")).toHaveCount(2);
	await expect(pane.locator(".tm-tab").last()).toHaveAttribute("aria-selected", "true");
	await expect(pane.locator(".tm-term:not([hidden]) .xterm-helper-textarea")).toBeFocused();
	await expect(screen(pane)).toContainText(/[#$] *$/);
	await type(page, "echo second-tab");
	await expect(screen(pane)).toContainText("second-tab");
	await expect(screen(pane)).not.toContainText("after-interrupt");
	await pane.locator(".tm-tab").last().getByRole("button", { name: /^Close / }).click();
	await expect(pane.locator(".tm-tab")).toHaveCount(1);
	await expect(screen(pane)).toContainText("after-interrupt");

	await pane.locator(".xterm-helper-textarea").first().focus();
	await type(page, "exit 3");
	await expect(screen(pane)).toContainText("The shell ended (exit 3).");
	await expect(pane.locator(".tm-tab")).toHaveAttribute("data-ended", "true");
	await pane.getByRole("button", { name: "Start again" }).click();
	await expect(pane.locator(".tm-tab")).toHaveAttribute("data-ended", "false");
	await expect(screen(pane)).toContainText(/[#$] *$/);
	await type(page, "pwd");
	await expect(screen(pane)).toContainText(`pwd${homedir()}`);
	expect(errors).toEqual([]);
});

test("without a real terminal, each line runs on Enter; and the assistant reads a terminal, types into it and changes its font size", async () => {
	const claude = await fakeClaude(await tempDir("terminal-agent"), "Terminal okundu.", [
		{ name: "terminal_read", input: {} },
		{ name: "terminal_send", input: { text: "echo from-assistant" } },
		{ name: "extension_settings_find", input: { query: "terminal" } },
		{ name: "extension_settings_set", input: { extension: "kalem.terminal", changes: [{ key: "fontSize", value: 18 }, { key: "mode", value: "A real terminal with python3" }] } },
	]);
	const { app, page } = await launch({ settings: { assistant: true }, env: { KALEM_CLAUDE: claude.path } });
	await page.setViewportSize({ width: 1400, height: 900 });
	await installExtension(app, page, "terminal", { settings: { "Shell (empty": "/bin/bash", "How the terminal is made": "pipe" } });
	const pane = await openPane(page, "terminal", "terminals", "Terminal");
	await expect(screen(pane)).toContainText("No real terminal is available here");
	await expect(screen(pane)).toContainText("$");
	await pane.locator(".xterm-helper-textarea").focus();
	await type(page, "cd /tmp");
	await expect(screen(pane)).toContainText("/tmp $");
	await page.keyboard.type("echo held-in-lne");
	for (const key of ["ArrowLeft", "ArrowLeft", "i", "Home", "Delete", "e", "End", "Enter"]) await page.keyboard.press(key);
	await expect(screen(pane)).toContainText(/\$ echo held-in-line\s*held-in-line/);
	await page.keyboard.press("ArrowUp");
	await type(page, "-again");
	await expect(screen(pane)).toContainText(/line-again\s*held-in-line-again/);
	await type(page, "read name; echo hello-$name");
	await type(page, "Ada");
	await expect(screen(pane)).toContainText("hello-Ada");
	const running = join(await tempDir("terminal-run"), "running");
	await type(page, `sh -c 'touch ${running}; sleep 60; echo not-stopped'`);
	await expect.poll(() => existsSync(running)).toBe(true);
	await page.keyboard.press("Control+c");
	await type(page, "echo stopped-$((40+2))");
	await expect(screen(pane)).toContainText("stopped-42");
	await expect(screen(pane)).not.toContainText(/^not-stopped/);
	await type(page, "echo Hata: disk dolu 1>&2; echo tamam");
	await expect(screen(pane)).toContainText("tamam");

	const assistant = await showAssistant(page);
	await assistant.locator(".assistant-input").fill("Terminaldeki hataya bak");
	await assistant.locator(".assistant-input").press("Enter");
	const card = assistant.locator(".assistant-approval").last();
	await expect(card).toContainText("Terminal: run terminal_send?");
	await card.getByRole("button", { name: "Allow" }).click();
	const settingsCard = assistant.locator(".assistant-approval").last();
	await expect(settingsCard).toContainText("Terminal › Font size: 13 → 18");
	await expect(settingsCard).toContainText('Terminal › How the terminal is made: "pipe" → "pty"');
	await settingsCard.getByRole("button", { name: "Allow" }).click();
	await expect(assistant.locator(".assistant-assistant").last().locator(".assistant-markdown")).toContainText("Terminal okundu.", { timeout: 40_000 });
	await expect(screen(pane)).toContainText("from-assistant");
	const [call] = await claude.calls();
	const [read, sent, found, font] = call?.tools ?? [];
	expect(read?.text).toContain("Open terminals: t1 (bash");
	expect(read?.text).toContain("Hata: disk dolu");
	expect(read?.text).not.toContain("\u001b");
	expect(sent?.text).toMatch(/^Typed into t1 \(bash — [^)]+\)\.$/);
	expect(found?.text).toContain('- mode: "How the terminal is made" = "pipe"; default "auto"; one of: "auto" (Automatic: python3, else script, else line by line), "pty" (A real terminal with python3)');
	expect(found?.text).toContain('- fontSize: "Font size" = 13; default 13; a number');
	expect(font?.text).toBe('Changed: Terminal › Font size: 13 → 18; Terminal › How the terminal is made: "pipe" → "pty".');
	await expect(screen(pane)).toHaveCSS("font-size", "18px");
});
