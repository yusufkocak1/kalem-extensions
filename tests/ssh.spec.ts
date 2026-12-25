import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type FrameLocator, expect } from "@playwright/test";
import { fakeClaude } from "./fake-claude.js";
import { editorFrame, installExtension, openPane, showAssistant } from "./install.js";
import { launch, stubOpenDialog, tempDir } from "./launch.js";
import { centralJars, fakeMaven } from "./maven.js";
import { PANE, expectFitsSidePanel } from "./narrow.js";
import { cleanup, test } from "./test.js";

const SERVER = ["org.apache.sshd:sshd-core:2.20.1", "org.apache.sshd:sshd-common:2.20.1", "org.apache.sshd:sshd-sftp:2.20.1", "org.slf4j:slf4j-api:2.0.20"];
const JSCH = "com.github.mwiede:jsch:2.28.8";

/** An SSH server (Apache MINA SSHD) whose SFTP root is a temporary folder with a few files in it. */
async function sshServer(jars: Map<string, string>) {
	const root = await tempDir("ssh-root");
	await mkdir(join(root, "etc"));
	await mkdir(join(root, "logs"));
	await mkdir(join(root, "docs"));
	await writeFile(join(root, "etc", "app.conf"), "port=8080\nmode=dev\n");
	await writeFile(join(root, "logs", "app.log"), "INFO started\nERROR disk full\n");
	await writeFile(join(root, "notes.txt"), "remember the milk");
	const classpath = SERVER.map((each) => jars.get(each)).join(process.platform === "win32" ? ";" : ":");
	const server: ChildProcess = spawn("java", ["-cp", classpath, join(import.meta.dirname, "fake-ssh", "TestSshd.java"), root, join(await tempDir("ssh-key"), "host.ser"), "kalem", "secret"]);
	const port = await new Promise<number>((resolve, reject) => {
		let text = "";
		server.stdout?.on("data", (data) => {
			text += String(data);
			const match = /PORT (\d+)/.exec(text);
			if (match) resolve(Number(match[1]));
		});
		server.on("exit", (code) => reject(new Error(`The SSH server stopped (${code}): ${text}`)));
	});
	return { root, port, close: async () => void server.kill() };
}

async function setUp(options: Parameters<typeof launch>[0] = {}) {
	const jars = await centralJars([...SERVER, JSCH]);
	test.skip(jars === null, "Maven Central cannot be reached for the SSH server and JSch.");
	const server = await sshServer(jars as Map<string, string>);
	cleanup.push(server.close);
	const maven = await fakeMaven(new Map([[JSCH, (jars as Map<string, string>).get(JSCH) as string]]));
	cleanup.push(maven.close);
	const launched = await launch(options);
	await launched.page.setViewportSize({ width: 1500, height: 950 });
	await installExtension(launched.app, launched.page, "ssh", { permissions: ["Run programs on this computer"], settings: { "Maven repository": maven.url } });
	const pane = await openPane(launched.page, "ssh", "hosts", "SSH");
	return { ...launched, server, maven, pane };
}

async function newConnection(pane: FrameLocator, port: number, { name, password, save = false, readOnly = false }: { name: string; password: string; save?: boolean; readOnly?: boolean }) {
	await pane.getByRole("button", { name: "New connection" }).last().click();
	await pane.getByLabel("Connection name").fill(name);
	await pane.getByLabel("Host").fill("127.0.0.1");
	await pane.getByLabel("Port").fill(String(port));
	await pane.getByLabel("User", { exact: true }).fill("kalem");
	await pane.getByLabel("Password", { exact: true }).fill(password);
	if (save) await pane.getByText("Save the password").click();
	if (readOnly) await pane.getByText("Read-only: no uploads").click();
}

test("the SSH extension browses a server's files, edits them, uploads, downloads, renames, deletes and runs commands", async () => {
	test.setTimeout(150_000);
	const { app, page, errors, server, pane } = await setUp();
	await expect(pane.locator(".k-empty")).toContainText("Connect to a server over SSH");
	await newConnection(pane, server.port, { name: "App", password: "wrong" });
	await expectFitsSidePanel(pane, "SSH form", PANE);
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result")).toContainText("Authentication failed", { timeout: 60_000 });
	await pane.getByLabel("Password", { exact: true }).fill("secret");
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result")).toContainText("Connected: SSH-2.0-APACHE-SSHD-2.20.1, host key SHA256:");
	await pane.getByRole("button", { name: "Save", exact: true }).click();

	await pane.locator(".ssh-connection").click();
	await expect(pane.locator(".ssh-connection")).toHaveAttribute("data-connected", "true");
	const files = editorFrame(page, "App");
	const rows = files.locator(".fb-entry");
	await expect(rows.locator(".fb-name")).toHaveText(["docs", "etc", "logs", "notes.txt"]);
	await expect(rows.filter({ hasText: "notes.txt" }).locator(".fb-mode")).toHaveText(/^-rw/);

	await rows.filter({ hasText: "etc" }).dblclick();
	await expect(files.locator(".fb-crumb")).toHaveText(["/", "etc"]);
	await rows.filter({ hasText: "app.conf" }).dblclick();
	const conf = editorFrame(page, "app.conf");
	await expect(conf.getByLabel("Contents")).toHaveValue("port=8080\nmode=dev\n");
	await conf.getByLabel("Contents").fill("port=9090\nmode=prod\n");
	await conf.getByLabel("Contents").press("Control+s");
	await expect(conf.locator(".k-badge.ok")).toHaveText("Saved");
	expect(await readFile(join(server.root, "etc", "app.conf"), "utf8")).toBe("port=9090\nmode=prod\n");

	await page.locator(".doc-tab", { hasText: "App" }).first().click();
	await files.getByRole("button", { name: "Up", exact: true }).click();
	await rows.filter({ hasText: "notes.txt" }).click();
	await files.getByRole("button", { name: "Rename" }).click();
	await files.getByLabel("New name").fill("todo.txt");
	await files.getByLabel("New name").press("Enter");
	await expect(rows.locator(".fb-name")).toHaveText(["docs", "etc", "logs", "todo.txt"]);

	const local = join(await tempDir("ssh-up"), "deploy.sh");
	await writeFile(local, "#!/bin/sh\necho deploy\n");
	await stubOpenDialog(app, [local]);
	await files.getByRole("button", { name: "Upload files…" }).click();
	await expect(rows.locator(".fb-name")).toHaveText(["docs", "etc", "logs", "deploy.sh", "todo.txt"]);
	expect(await readFile(join(server.root, "deploy.sh"), "utf8")).toBe("#!/bin/sh\necho deploy\n");

	const downloads = await tempDir("ssh-down");
	await stubOpenDialog(app, [downloads]);
	await rows.filter({ hasText: "logs" }).click();
	await files.getByRole("button", { name: "Download to…" }).click();
	await expect(files.locator(".fb-status")).toContainText("Downloaded 1 file to");
	expect(await readFile(join(downloads, "logs", "app.log"), "utf8")).toContain("ERROR disk full");

	await files.getByRole("button", { name: "New folder" }).click();
	expect((await files.locator(".fb-create").boundingBox())?.height).toBeLessThan(60);
	await files.getByLabel("Folder name").fill("backup");
	await files.getByLabel("Folder name").press("Enter");
	await expect(rows.locator(".fb-name")).toHaveText(["backup", "docs", "etc", "logs", "deploy.sh", "todo.txt"]);
	await rows.filter({ hasText: "docs" }).click();
	await rows.filter({ hasText: "backup" }).click({ modifiers: ["Control"] });
	await expect(files.locator(".fb-selection")).toContainText("2 selected");
	await files.getByRole("button", { name: "Delete", exact: true }).click();
	await files.getByRole("button", { name: "Delete with their contents?" }).click();
	await expect(rows.locator(".fb-name")).toHaveText(["etc", "logs", "deploy.sh", "todo.txt"]);

	await pane.locator(".ssh-connection").getByRole("button", { name: "Terminal" }).click();
	const terminal = editorFrame(page, "App $");
	const command = terminal.getByLabel("Command");
	await command.fill("echo merhaba");
	await command.press("Enter");
	await expect(terminal.locator(".ssh-stdout").last()).toHaveText("merhaba");
	await command.fill("cd /tmp");
	await command.press("Enter");
	await expect(terminal.locator(".ssh-input-line .ssh-prompt")).toHaveText("kalem@127.0.0.1:/tmp$");
	await command.fill("pwd; ls /nope");
	await command.press("Enter");
	await expect(terminal.locator(".ssh-entry").last().locator(".ssh-stdout")).toHaveText("/tmp");
	await expect(terminal.locator(".ssh-entry").last().locator(".ssh-stderr")).toContainText("No such file");
	await expect(terminal.locator(".ssh-entry").last().locator(".ssh-exit")).toHaveText(/^exit [12]$/);

	await pane.locator(".ssh-connection").getByRole("button", { name: "More" }).click();
	await pane.locator(".ssh-menu").getByRole("button", { name: "Disconnect" }).click();
	await expect(pane.locator(".ssh-connection")).toHaveAttribute("data-connected", "false");
	await pane.locator(".ssh-connection").getByRole("button", { name: "More" }).click();
	await pane.locator(".ssh-menu").getByRole("button", { name: "Edit" }).click();
	await expect(pane.getByLabel("Host key (saved the first time")).toHaveValue(/^SHA256:/);
	await pane.getByLabel("Host key (saved the first time").fill("SHA256:somethingelse");
	await pane.getByRole("button", { name: "Save", exact: true }).click();
	await pane.locator(".ssh-connection").click();
	await pane.getByLabel("Password", { exact: true }).fill("secret");
	await pane.getByLabel("Password", { exact: true }).press("Enter");
	await expect(pane.locator(".x-error-row")).toContainText("The server's host key is not the one Kalem saw before");
	expect(errors).toEqual([]);
});

test("an SSH file is replaced only after a yes, unsaved text outlives a second open and a failed action says why", async () => {
	test.setTimeout(150_000);
	const { app, page, errors, server, pane } = await setUp();
	await newConnection(pane, server.port, { name: "App", password: "secret", save: true });
	await pane.getByRole("button", { name: "Save", exact: true }).click();
	await pane.locator(".ssh-connection").click();
	const files = editorFrame(page, "App");
	const rows = files.locator(".fb-entry");
	await expect(rows.filter({ hasText: "notes.txt" })).toBeVisible({ timeout: 60_000 });
	const notes = () => readFile(join(server.root, "notes.txt"), "utf8");

	await files.getByRole("button", { name: "New folder" }).click();
	await files.getByLabel("Folder name").fill("logs");
	await files.getByLabel("Folder name").press("Enter");
	await expect(files.locator(".k-notice.error")).toBeVisible();
	await files.getByRole("button", { name: "Refresh" }).click();
	await expect(files.locator(".k-notice.error")).toHaveCount(0);

	const local = join(await tempDir("ssh-up"), "notes.txt");
	await writeFile(local, "another file of that name");
	await stubOpenDialog(app, [local]);
	const question = files.getByRole("alertdialog");
	await files.getByRole("button", { name: "Upload files…" }).click();
	await expect(question).toContainText("notes.txt is already here. Replace it?");
	await question.getByRole("button", { name: "Cancel" }).click();
	await expect(question).toHaveCount(0);
	expect(await notes()).toBe("remember the milk");
	await files.getByRole("button", { name: "Upload files…" }).click();
	await question.getByRole("button", { name: "Replace" }).click();
	await expect(files.locator(".fb-status")).toHaveText("Uploaded notes.txt");
	expect(await notes()).toBe("another file of that name");

	await rows.filter({ hasText: "notes.txt" }).click();
	await files.getByRole("button", { name: "Rename" }).click();
	await files.getByLabel("New name").fill("etc");
	await files.getByLabel("New name").press("Enter");
	await expect(files.locator(".k-notice.error")).toContainText("etc is already here.");

	await rows.filter({ hasText: "notes.txt" }).dblclick();
	const file = editorFrame(page, "notes.txt");
	await expect(file.getByLabel("Contents")).toHaveValue("another file of that name");
	await file.getByLabel("Contents").fill("typed, not saved");
	await page.locator(".doc-tab", { hasText: "App" }).first().click();
	await rows.filter({ hasText: "notes.txt" }).dblclick();
	await expect(page.locator(".doc-tab.active, .doc-tab[aria-selected=true]")).toContainText("notes.txt");
	await expect(file.locator(".k-badge.warn")).toHaveText("Not saved");
	await expect(file.getByLabel("Contents")).toHaveValue("typed, not saved");
	expect(errors).toEqual([]);
});

test("a read-only SSH connection offers no changes and the assistant lists and reads files but may not run commands there", async () => {
	test.skip(process.platform === "win32", "The stand-in CLI is a Unix script.");
	const claude = await fakeClaude(await tempDir("ssh-agent"), "Loglar okundu.", [
		{ name: "ssh_connections", input: {} },
		{ name: "ssh_list", input: { connection: "Prod", path: "/logs" } },
		{ name: "ssh_read", input: { connection: "Prod", path: "/logs/app.log" } },
		{ name: "ssh_run", input: { connection: "Prod", command: "rm -rf /logs" } },
	]);
	const { page, server, pane } = await setUp({ settings: { assistant: true }, env: { KALEM_CLAUDE: claude.path } });
	await newConnection(pane, server.port, { name: "Prod", password: "secret", save: true, readOnly: true });
	await pane.getByRole("button", { name: "Save", exact: true }).click();
	await pane.locator(".ssh-connection").click();
	const files = editorFrame(page, "Prod");
	await expect(files.locator(".fb-entry")).toHaveCount(4, { timeout: 60_000 });
	await expect(files.getByRole("button", { name: "Upload files…" })).toHaveCount(0);
	await expect(files.getByRole("button", { name: "New folder" })).toHaveCount(0);

	const assistant = await showAssistant(page);
	await assistant.locator(".assistant-input").fill("Prod'daki loglara bak");
	await assistant.locator(".assistant-input").press("Enter");
	const card = assistant.locator(".assistant-approval").last();
	await expect(card).toContainText("SSH: run ssh_run?");
	await card.getByRole("button", { name: "Allow" }).click();
	await expect(assistant.locator(".assistant-assistant").last().locator(".assistant-markdown")).toContainText("Loglar okundu.", { timeout: 40_000 });
	const [call] = await claude.calls();
	const [list, ls, read, run] = call?.tools ?? [];
	expect(list?.text).toMatch(new RegExp(`^- Prod: kalem@127\\.0\\.0\\.1:${server.port}, read-only, connected \\(SSH-2\\.0-APACHE-SSHD-2\\.20\\.1\\)$`));
	expect(ls?.text).toMatch(/^\/logs\n-rw\S+\s+29 \S+ app\.log$/);
	expect(read?.text).toBe("INFO started\nERROR disk full\n");
	expect(run?.text).toContain("Prod is read-only.");
	expect(await readFile(join(server.root, "logs", "app.log"), "utf8")).toContain("ERROR");
});
