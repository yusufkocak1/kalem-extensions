import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import type { ElectronApplication, FrameLocator, Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { fakeClaude } from "./fake-claude.js";
import { clickMenu, launch, stubOpenDialog, tempDir } from "./launch.js";
import { EXTENSIONS, PACK } from "./paths.js";
import { test } from "./test.js";

const SAMPLE = join(EXTENSIONS, "run-configurations");
/** A Tomcat to run, unpacked; its tests are skipped without one. */
const TOMCAT = process.env.KALEM_TEST_TOMCAT ?? "";

test.skip(process.platform === "win32", "The stand-ins are Unix scripts.");

async function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const server = createServer();
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			server.close(() => resolve(port));
		});
	});
}

async function launchWith(
	folder: string,
	extra: { env?: Record<string, string>; settings?: Record<string, unknown> } = {},
) {
	const userData = await tempDir("profile");
	await writeFile(
		join(userData, "settings.json"),
		JSON.stringify({
			settings: { language: "en", theme: "light", restoreSession: false, ...extra.settings },
			welcomed: true,
			workspaces: [folder],
		}),
	);
	const launched = await launch({
		userData,
		...(extra.env === undefined ? {} : { env: extra.env }),
	});
	await launched.app.evaluate(({ shell }) => {
		const opened: string[] = [];
		(globalThis as { opened?: string[] }).opened = opened;
		shell.openExternal = async (url: string) => {
			opened.push(url);
		};
	});
	return launched;
}

const opened = (app: ElectronApplication): Promise<string[]> =>
	app.evaluate(() => [...((globalThis as { opened?: string[] }).opened ?? [])]);

async function installRunner(app: ElectronApplication, page: Page): Promise<FrameLocator> {
	const packagePath = join(await tempDir("runner"), "run.kalem-ext");
	execFileSync(process.execPath, [PACK, SAMPLE, packagePath]);
	await stubOpenDialog(app, [packagePath]);
	await clickMenu(app, "Extensions", "Manage Extensions…");
	const settings = page.locator('[data-block="extensions"]');
	await settings.locator(".ext-intro").getByRole("button", { name: "Install from File…" }).click();
	const preview = settings.locator(".ext-preview");
	await expect(preview).toContainText("Run programs on this computer");
	await expect(preview).toContainText("Read and write files on this computer");
	await preview.getByRole("button", { name: "Install", exact: true }).click();
	await expect(settings.locator(".ext-badge")).toHaveText("Running");
	await page.locator('.stripe-bottom [data-pane="ext:kalem.run-configurations/run"]').click();
	return page.frameLocator('iframe.ext-pane-frame[title="Run"]');
}

async function writeConfigs(folder: string, configurations: unknown[]): Promise<void> {
	await mkdir(join(folder, ".kalem"), { recursive: true });
	await writeFile(
		join(folder, ".kalem", "run.json"),
		JSON.stringify({ version: 1, configurations }),
	);
}

const statusItem = (page: Page) =>
	page.locator('.ext-status-item[data-extension="kalem.run-configurations"]').filter({
		hasNotText: "Hot swap",
	});
const statusItemNamed = (page: Page, text: string) =>
	page.locator('.ext-status-item[data-extension="kalem.run-configurations"]', { hasText: text });

test("an npm dev server runs after its before-launch step, opens the browser at its address, and stops", async () => {
	const folder = await tempDir("web");
	await writeFile(
		join(folder, "package.json"),
		JSON.stringify({ name: "web", scripts: { dev: "node server.js", lint: "echo lint" } }),
	);
	await writeFile(
		join(folder, "server.js"),
		`const server = require("node:http").createServer((_, res) => res.end("ok"));
server.listen(0, () => console.log("\\n  \\u001b[32m➜\\u001b[39m  Local:   http://localhost:" + server.address().port + "/\\n"));
`,
	);
	const { app, page, errors } = await launchWith(folder);
	const pane = await installRunner(app, page);
	await expect(pane.locator(".output")).toContainText("No run configurations yet");

	await pane.getByRole("button", { name: "Edit Configurations…" }).click();
	await pane.locator("#add").selectOption({ label: "Command" });
	await pane.locator('input[name="name"]').fill("Build");
	await pane
		.locator('textarea[name="commandLine"]')
		.fill(`node -e "console.log('built ' + process.env.MODE)"`);
	await pane.locator('textarea[name="env"]').fill("MODE=prod");
	await pane.locator("#add").selectOption({ label: "npm script" });
	await pane.locator('input[name="name"]').fill("Web");
	await pane.locator('input[name="script"]').fill("dev");
	await expect(pane.locator("datalist option")).toHaveCount(2);
	await pane.getByLabel("Build").check();
	await pane.getByRole("button", { name: "Save" }).click();
	await expect(pane.locator("#editor")).toBeHidden();

	const stored = JSON.parse(await readFile(join(folder, ".kalem", "run.json"), "utf8"));
	expect(stored.configurations).toEqual([
		{
			name: "Build",
			type: "command",
			encoding: "utf-8",
			commandLine: `node -e "console.log('built ' + process.env.MODE)"`,
			env: "MODE=prod",
		},
		{
			name: "Web",
			type: "npm",
			packageManager: "auto",
			openBrowser: true,
			script: "dev",
			beforeLaunch: ["Build"],
		},
	]);
	await expect(pane.locator("#selected")).toHaveValue("Web");
	await expect(statusItem(page)).toHaveText("▶ Web");

	await statusItem(page).click();
	const output = pane.locator(".output");
	await expect(output).toContainText("Before launch: Build");
	await expect(pane.locator('.tab[data-session] >> text="Build"')).toBeVisible();
	await expect(output).toContainText("npm run dev");
	await expect(output).toContainText(/Local:\s+http:\/\/localhost:\d+\//);
	await expect
		.poll(() => opened(app))
		.toEqual([expect.stringMatching(/^http:\/\/localhost:\d+\/$/)]);
	await expect(statusItem(page)).toHaveText("■ Web");
	const url = (await opened(app))[0] as string;
	expect(await (await fetch(url)).text()).toBe("ok");

	await pane.getByRole("button", { name: "Stop", exact: true }).click();
	await expect(output).toContainText("Stopped");
	await expect(statusItem(page)).toHaveText("▶ Web");
	await expect(fetch(url)).rejects.toThrow();

	await pane.locator('.tab:has-text("Build")').click();
	await expect(output).toContainText("built prod");
	await expect(output).toContainText("Process finished with exit code 0");
	expect(errors).toEqual([]);
});

test("a Java class runs as an Application, and a failing step stops what comes after it", async () => {
	const folder = await tempDir("java");
	await mkdir(join(folder, "src"), { recursive: true });
	await writeFile(
		join(folder, "src", "Hello.java"),
		'public class Hello { public static void main(String[] a) { System.out.println("Merhaba " + a[0] + " " + System.getenv("WHO")); System.exit(0); } }\n',
	);
	execFileSync("javac", [
		"-d",
		join(folder, "target", "classes"),
		join(folder, "src", "Hello.java"),
	]);
	await writeConfigs(folder, [
		{
			name: "Hello",
			type: "application",
			mainClass: "Hello",
			classpath: "target/classes",
			programArgs: "dünya",
			env: "WHO=Kalem\nLANG=C.UTF-8",
			mavenClasspath: false,
		},
		{ name: "Broken", type: "command", commandLine: "echo half; exit 4" },
		{ name: "Maven", type: "maven", goals: "-v" },
		{ name: "After broken", type: "command", commandLine: "echo never", beforeLaunch: ["Broken"] },
	]);
	const { app, page } = await launchWith(folder);
	const pane = await installRunner(app, page);
	await expect(pane.locator("#selected option")).toHaveCount(4);

	await pane.locator("#selected").selectOption("Maven");
	await pane.getByRole("button", { name: "Run", exact: true }).click();
	await expect(pane.locator(".output")).toContainText("Apache Maven");
	await expect(pane.locator(".output")).toContainText("Process finished with exit code 0");

	await pane.locator("#selected").selectOption("Hello");
	await pane.getByRole("button", { name: "Run", exact: true }).click();
	const output = pane.locator(".output");
	await expect(output).toContainText("Merhaba dünya Kalem");
	await expect(output).toContainText("Process finished with exit code 0");

	await pane.locator("#selected").selectOption("After broken");
	await pane.getByRole("button", { name: "Run", exact: true }).click();
	await expect(output).toContainText('"Broken" failed (exit code 4): After broken is not run.');
	await expect(output).not.toContainText("never");
	await expect(
		pane.locator(".tab").filter({ hasText: "After broken" }).locator(".dot"),
	).toHaveAttribute("data-status", "failed");
});

test("Tomcat runs a web application on its own port, with a base of its own, and stops", async () => {
	test.skip(
		TOMCAT === "" || !existsSync(join(TOMCAT, "bin", "catalina.sh")),
		"KALEM_TEST_TOMCAT is not set.",
	);
	test.setTimeout(120_000);
	const folder = await tempDir("tomcat");
	await mkdir(join(folder, "web", "WEB-INF"), { recursive: true });
	await writeFile(join(folder, "web", "index.html"), "<h1>Merhaba Tomcat</h1>");
	const port = await freePort();
	await writeConfigs(folder, [
		{
			name: "Sipariş Servisi",
			type: "tomcat",
			tomcatHome: TOMCAT,
			artifact: "web",
			contextPath: "/order",
			httpPort: port,
			openBrowser: true,
			vmOptions: "-Xmx256m",
		},
	]);
	const { app, page } = await launchWith(folder);
	const pane = await installRunner(app, page);
	await pane.getByRole("button", { name: "Run", exact: true }).click();
	const output = pane.locator(".output");
	await expect(output).toContainText("Server startup in", { timeout: 60_000 });
	const url = `http://localhost:${port}/order/`;
	await expect.poll(() => opened(app)).toEqual([url]);
	expect(await (await fetch(url)).text()).toBe("<h1>Merhaba Tomcat</h1>");

	const base = join(folder, ".kalem", "run", "tomcat", "Siparis-Servisi");
	expect(await readFile(join(base, "conf", "server.xml"), "utf8")).toContain(
		`<Connector port="${port}"`,
	);
	expect(
		await readFile(join(base, "conf", "Catalina", "localhost", "order.xml"), "utf8"),
	).toContain(`docBase="${join(folder, "web")}"`);
	expect(existsSync(join(base, "conf", "web.xml"))).toBe(true);
	expect(await readFile(join(folder, ".kalem", "run", ".gitignore"), "utf8")).toBe("*\n");

	await pane.getByRole("button", { name: "Stop", exact: true }).click();
	await expect(output).toContainText("Stopped");
	await expect
		.poll(() =>
			fetch(url).then(
				() => "up",
				() => "down",
			),
		)
		.toBe("down");
});

test("the assistant lists, runs and reads a run configuration once the user allows it", async () => {
	const folder = await tempDir("runner-agent");
	await writeConfigs(folder, [
		{ name: "Tests", type: "command", commandLine: "echo '3 passed, 1 failed: OrderTest'; exit 1" },
	]);
	const claude = await fakeClaude(folder, "Bir test başarısız.", [
		{ name: "run_configurations", input: {} },
		{ name: "run_configuration_start", input: { name: "Tests" } },
		{ name: "run_configuration_output", input: { name: "Tests" } },
	]);
	const { app, page } = await launchWith(folder, {
		settings: { assistant: true },
		env: { KALEM_CLAUDE: claude.path },
	});
	await installRunner(app, page);
	await page.keyboard.press("Escape");
	const assistant = page.locator(".assistant");
	await assistant.locator(".assistant-input").fill("Testleri çalıştır");
	await assistant.locator(".assistant-input").press("Enter");
	const card = assistant.locator(".assistant-approval").first();
	await expect(card).toContainText("Run Configurations: run run_configuration_start?");
	await expect(card).toContainText('"name": "Tests"');
	await card.getByRole("button", { name: "Allow" }).click();
	await expect(
		assistant.locator(".assistant-assistant").last().locator(".assistant-markdown"),
	).toContainText("Bir test başarısız.");
	const [call] = await claude.calls();
	const [list, started, output] = call?.tools ?? [];
	expect(list?.text).toBe("- Tests [Command]: not run");
	expect(started?.text).toContain("Tests: failed.");
	expect(output?.text).toContain("Tests: failed (exit code 1)");
	expect(output?.text).toContain("3 passed, 1 failed: OrderTest");
});

async function multiModuleProject(): Promise<string> {
	const folder = await tempDir("orion");
	await writeFile(
		join(folder, "pom.xml"),
		`<project><modelVersion>4.0.0</modelVersion><groupId>acme</groupId><artifactId>orion</artifactId><version>1.0</version><packaging>pom</packaging>
<modules><module>webapp</module><module>core</module></modules></project>`,
	);
	await mkdir(join(folder, "webapp", "target", "orion", "WEB-INF"), { recursive: true });
	await writeFile(join(folder, "webapp", "target", "orion", "index.html"), "<h1>orion</h1>");
	await writeFile(
		join(folder, "webapp", "pom.xml"),
		`<project><modelVersion>4.0.0</modelVersion>
<parent><groupId>acme</groupId><artifactId>orion</artifactId><version>1.0</version></parent>
<artifactId>orion.webapp</artifactId><packaging>war</packaging>
<dependencies><dependency><artifactId>orion.core</artifactId></dependency></dependencies>
<build><finalName>orion</finalName></build></project>`,
	);
	await mkdir(join(folder, "core"), { recursive: true });
	await writeFile(
		join(folder, "core", "pom.xml"),
		`<project><parent><artifactId>orion</artifactId><version>1.0</version></parent><artifactId>orion.core</artifactId></project>`,
	);
	return folder;
}

test("a Tomcat configuration finds the folder's WAR artifacts, and deploys those picked", async () => {
	const folder = await multiModuleProject();
	const { app, page, errors } = await launchWith(folder);
	const pane = await installRunner(app, page);
	await pane.getByRole("button", { name: "Edit Configurations…" }).click();
	await pane.locator("#add").selectOption({ label: "Tomcat Server (local)" });
	await expect(pane.getByRole("tab", { name: "Server" })).toHaveAttribute("aria-selected", "true");
	await expect(pane.locator(".ij-group-title").first()).toHaveText("Open browser");

	await pane.getByRole("tab", { name: "Deployment" }).click();
	const list = pane.getByRole("listbox", { name: "Deploy at the server startup" });
	await expect(list.getByRole("option")).toHaveText(["orion.webapp:war exploded"]);
	await expect(pane.getByLabel("Application context:")).toHaveValue("/orion");

	await pane.getByRole("button", { name: "Add", exact: true }).click();
	await pane.getByRole("button", { name: "Artifact…" }).click();
	const dialog = pane.locator(".ij-dialog");
	await expect(dialog).toContainText("Select Artifacts to Deploy");
	await expect(dialog.getByRole("option")).toHaveText(["orion.webapp:warnot built yet"]);
	await dialog.getByRole("option").click();
	await dialog.getByRole("button", { name: "OK" }).click();
	await expect(list.getByRole("option")).toHaveCount(2);
	await pane.getByLabel("Application context:").fill("/orion-war");

	await pane.getByRole("tab", { name: "Server" }).click();
	await pane.getByLabel("Application server:").fill("/opt/tomcat");
	await pane.getByLabel("HTTP port:").fill("1453");
	await expect(pane.getByLabel("URL:")).toHaveAttribute(
		"placeholder",
		"http://localhost:1453/orion/",
	);
	await pane.getByRole("button", { name: "Save" }).click();
	await expect(pane.locator("#editor")).toBeHidden();

	const stored = JSON.parse(await readFile(join(folder, ".kalem", "run.json"), "utf8"));
	expect(stored.configurations[0]).toMatchObject({
		type: "tomcat",
		tomcatHome: "/opt/tomcat",
		httpPort: 1453,
		buildArtifacts: true,
		deployments: [
			{
				id: "orion.webapp:war exploded",
				artifact: "webapp/target/orion",
				kind: "exploded",
				module: "webapp",
				build: "maven",
				context: "/orion",
			},
			{
				id: "orion.webapp:war",
				artifact: "webapp/target/orion.war",
				context: "/orion-war",
			},
		],
	});
	expect(errors).toEqual([]);
});

test("Tomcat deploys each artifact of its list at its own context, and is named after its version", async () => {
	test.skip(
		TOMCAT === "" || !existsSync(join(TOMCAT, "bin", "catalina.sh")),
		"KALEM_TEST_TOMCAT is not set.",
	);
	test.setTimeout(120_000);
	const folder = await multiModuleProject();
	await mkdir(join(folder, "admin", "WEB-INF"), { recursive: true });
	await writeFile(join(folder, "admin", "index.html"), "<h1>admin</h1>");
	const port = await freePort();
	const { app, page } = await launchWith(folder);
	const pane = await installRunner(app, page);
	await pane.getByRole("button", { name: "Edit Configurations…" }).click();
	await pane.locator("#add").selectOption({ label: "Tomcat Server (local)" });
	await pane.getByLabel("Application server:").fill(TOMCAT);
	await pane.getByLabel("Application server:").blur();
	await expect(pane.locator(".ij-version")).toHaveText(/^Tomcat \d+\.\d+\.\d+$/);
	await expect(pane.locator('input[name="name"]')).toHaveValue(/^Tomcat \d+\.\d+\.\d+$/);
	await pane.getByLabel("HTTP port:").fill(String(port));
	await pane.getByRole("tab", { name: "Deployment" }).click();
	await pane.getByLabel(/Build the artifacts before launch/).uncheck();
	await pane.getByRole("button", { name: "Save" }).click();
	await expect(pane.locator("#editor")).toBeHidden();

	const file = join(folder, ".kalem", "run.json");
	const stored = JSON.parse(await readFile(file, "utf8"));
	stored.configurations[0].deployments.push({ artifact: "admin", context: "/admin" });
	await writeFile(file, JSON.stringify(stored));
	await pane.getByRole("button", { name: "Run", exact: true }).click();
	const output = pane.locator(".output");
	await expect(output).toContainText("Server startup in", { timeout: 60_000 });
	await expect.poll(() => opened(app)).toEqual([`http://localhost:${port}/orion/`]);
	expect(await (await fetch(`http://localhost:${port}/orion/`)).text()).toBe(
		"<h1>orion</h1>",
	);
	expect(await (await fetch(`http://localhost:${port}/admin/`)).text()).toBe("<h1>admin</h1>");
	await pane.getByRole("button", { name: "Stop", exact: true }).click();
	await expect(output).toContainText("Stopped");
});

test("a Tomcat configuration finds the artifacts of its working directory, IntelliJ's own and those built, and says where it looked", async () => {
	const notes = await tempDir("notes");
	const project = await tempDir("legacy");
	await mkdir(join(project, ".idea", "artifacts"), { recursive: true });
	await writeFile(
		join(project, ".idea", "artifacts", "orion_webapp_war_exploded.xml"),
		`<component name="ArtifactManager">
  <artifact type="exploded-war" name="orion.webapp:war exploded">
    <output-path>$PROJECT_DIR$/out/artifacts/orion_webapp_war_exploded</output-path>
    <root id="root"><element id="javaee-facet-resources" facet="orion.webapp/web/Web" /></root>
  </artifact>
</component>`,
	);
	await mkdir(join(project, "admin", "target", "admin-1.0", "WEB-INF"), { recursive: true });
	await writeFile(join(project, "admin", "target", "legacy.war"), "");
	const { app, page, errors } = await launchWith(notes);
	const pane = await installRunner(app, page);
	await pane.getByRole("button", { name: "Edit Configurations…" }).click();
	await pane.locator("#add").selectOption({ label: "Tomcat Server (local)" });
	await pane.getByRole("tab", { name: "Deployment" }).click();
	await pane.getByRole("button", { name: "Add", exact: true }).click();
	await pane.getByRole("button", { name: "Artifact…" }).click();
	const dialog = pane.locator(".ij-dialog");
	await expect(dialog.locator(".ij-scan")).toContainText(`Looked in: ${notes}`);
	await expect(dialog.locator(".ij-scan")).toContainText("No pom.xml was found there");
	await dialog.getByRole("button", { name: "Cancel" }).click();

	await pane.getByRole("tab", { name: "Startup/Connection" }).click();
	await pane.getByLabel("Working directory:").fill(project);
	await pane.getByRole("tab", { name: "Deployment" }).click();
	const list = pane.getByRole("listbox", { name: "Deploy at the server startup" });
	await expect(list.getByRole("option")).toHaveText(["admin/target/admin-1.0"]);
	await pane.locator(".ij-tool.minus").click();
	await pane.getByRole("button", { name: "Add", exact: true }).click();
	await pane.getByRole("button", { name: "Artifact…" }).click();
	await expect(dialog.getByRole("option")).toHaveText([
		"admin/target/admin-1.0",
		"admin/target/legacy.war",
		"orion.webapp:war explodednot built yet",
	]);
	await dialog.getByRole("option").last().dblclick();
	await expect(pane.getByLabel("Application context:")).toHaveValue(
		"/orion_webapp_war_exploded",
	);
	await pane.getByRole("tab", { name: "Server" }).click();
	await pane.getByLabel("Application server:").fill("/opt/tomcat");
	await pane.getByRole("button", { name: "Save" }).click();
	await expect(pane.locator("#editor")).toBeHidden();
	const stored = JSON.parse(await readFile(join(notes, ".kalem", "run.json"), "utf8"));
	expect(stored.configurations[0].deployments).toEqual([
		{
			artifact: join(project, "out", "artifacts", "orion_webapp_war_exploded"),
			id: "orion.webapp:war exploded",
			kind: "exploded",
			module: "",
			build: null,
			project,
			context: "/orion_webapp_war_exploded",
		},
	]);
	expect(errors).toEqual([]);
});

const hasMaven = (): boolean => {
	try {
		execFileSync("mvn", ["-v"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
};

test("Tomcat builds its Maven artifact before launch, with Maven's output shown as it goes", async () => {
	test.skip(
		TOMCAT === "" || !existsSync(join(TOMCAT, "bin", "catalina.sh")) || !hasMaven(),
		"KALEM_TEST_TOMCAT is not set, or there is no mvn.",
	);
	test.setTimeout(240_000);
	const folder = await tempDir("maven-war");
	await mkdir(join(folder, "webapp", "src", "main", "webapp", "WEB-INF"), { recursive: true });
	await writeFile(
		join(folder, "pom.xml"),
		"<project><modelVersion>4.0.0</modelVersion><groupId>acme</groupId><artifactId>orion</artifactId><version>1.0</version><packaging>pom</packaging><modules><module>webapp</module></modules></project>",
	);
	await writeFile(
		join(folder, "webapp", "pom.xml"),
		"<project><modelVersion>4.0.0</modelVersion><parent><groupId>acme</groupId><artifactId>orion</artifactId><version>1.0</version></parent><artifactId>orion.webapp</artifactId><packaging>war</packaging><build><finalName>orion</finalName></build></project>",
	);
	await writeFile(join(folder, "webapp", "src", "main", "webapp", "index.html"), "<h1>built</h1>");
	await writeFile(
		join(folder, "webapp", "src", "main", "webapp", "WEB-INF", "web.xml"),
		"<web-app/>",
	);
	const port = await freePort();
	await writeConfigs(folder, [
		{
			name: "Tomcat",
			type: "tomcat",
			tomcatHome: TOMCAT,
			httpPort: port,
			openBrowser: false,
			buildArtifacts: true,
			deployments: [
				{
					artifact: "webapp/target/orion",
					id: "orion.webapp:war exploded",
					kind: "exploded",
					module: "webapp",
					build: "maven",
					context: "/orion",
				},
			],
		},
	]);
	const { app, page } = await launchWith(folder);
	const pane = await installRunner(app, page);
	await pane.getByRole("button", { name: "Run", exact: true }).click();
	const output = pane.locator(".output");
	await expect(output).toContainText("mvn package -DskipTests -pl webapp -am");
	await expect(output).toContainText("Building orion.webapp", { timeout: 120_000 });
	await expect(output).toContainText("BUILD SUCCESS", { timeout: 120_000 });
	await expect(output).toContainText("Server startup in", { timeout: 60_000 });
	expect(await (await fetch(`http://localhost:${port}/orion/`)).text()).toBe("<h1>built</h1>");
	await pane.getByRole("button", { name: "Stop", exact: true }).click();
	await expect(output).toContainText("Stopped");
});

test("the tools at the side act on the open tab, not on the configuration chosen above", async () => {
	const folder = await tempDir("tabs");
	const loop = (word: string) => `node -e "setInterval(() => console.log('${word}'), 200)"`;
	await writeConfigs(folder, [
		{ name: "First", type: "command", commandLine: loop("first") },
		{ name: "Second", type: "command", commandLine: loop("second") },
	]);
	const { app, page, errors } = await launchWith(folder);
	const pane = await installRunner(app, page);
	for (const name of ["First", "Second"]) {
		await pane.locator("#selected").selectOption(name);
		await pane.getByRole("button", { name: "Run", exact: true }).click();
		await expect(pane.locator(".tab").filter({ hasText: name }).locator(".dot")).toHaveAttribute(
			"data-status",
			"running",
		);
	}
	await pane.locator("#selected").selectOption("Second");
	await pane.locator(".tab").filter({ hasText: "First" }).click();
	await expect(pane.locator(".session-head")).toContainText("First");
	await pane.getByRole("button", { name: "Stop", exact: true }).click();
	await expect(pane.locator(".tab").filter({ hasText: "First" }).locator(".dot")).toHaveAttribute(
		"data-status",
		"stopped",
	);
	await expect(pane.locator(".tab").filter({ hasText: "Second" }).locator(".dot")).toHaveAttribute(
		"data-status",
		"running",
	);
	await expect(pane.getByRole("button", { name: "Stop", exact: true })).toBeDisabled();

	await pane.getByRole("button", { name: "Stop Second" }).click();
	await expect(pane.locator(".tab").filter({ hasText: "Second" }).locator(".dot")).toHaveAttribute(
		"data-status",
		"stopped",
	);

	// Docked at the left or right, the pane is narrow: nothing goes past its edge.
	await page.locator('iframe.ext-pane-frame[title="Run"]').evaluate((frame) => {
		Object.assign((frame as HTMLElement).style, {
			position: "fixed",
			left: "0",
			top: "0",
			width: "320px",
			height: "700px",
		});
	});
	const overflow = () =>
		pane.locator("body").evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
	await expect.poll(overflow).toBeLessThanOrEqual(0);
	await expect(pane.getByRole("button", { name: "Edit Configurations…" })).toBeVisible();
	await pane.getByRole("button", { name: "Edit Configurations…" }).click();
	await pane.locator("#add").selectOption({ label: "Tomcat Server (local)" });
	await expect(pane.getByRole("tab", { name: "Server" })).toBeVisible();
	await expect.poll(overflow).toBeLessThanOrEqual(0);
	const form = await pane
		.locator(".form-wrap")
		.evaluate((node) => node.scrollWidth - node.clientWidth);
	expect(form).toBeLessThanOrEqual(0);
	await pane.getByRole("button", { name: "Cancel" }).click();
	expect(errors).toEqual([]);
});

test("hot swap reloads a changed class in the running application, without a restart", async () => {
	test.setTimeout(240_000);
	const folder = await tempDir("hotswap");
	const source = (word: string) =>
		`public class Greeter { public String hello() { return "${word}"; } }\n`;
	await mkdir(join(folder, "src"), { recursive: true });
	await writeFile(
		join(folder, "src", "Main.java"),
		'public class Main { public static void main(String[] a) throws Exception { Greeter g = new Greeter(); while (true) { System.out.println("says " + g.hello()); Thread.sleep(300); } } }\n',
	);
	await writeFile(join(folder, "src", "Greeter.java"), source("first"));
	const classes = join(folder, "target", "classes");
	const compile = () =>
		execFileSync("javac", [
			"-d",
			classes,
			join(folder, "src", "Main.java"),
			join(folder, "src", "Greeter.java"),
		]);
	compile();
	await writeConfigs(folder, [
		{
			name: "Greeter",
			type: "application",
			mainClass: "Main",
			classpath: "target/classes",
			mavenClasspath: false,
			hotSwap: true,
			hotSwapAuto: true,
		},
	]);
	const { app, page, errors } = await launchWith(folder);
	const pane = await installRunner(app, page);
	await pane.getByRole("button", { name: "Run", exact: true }).click();
	const output = pane.locator(".output");
	await expect(output).toContainText("says first", { timeout: 180_000 });
	await expect(output).toContainText("Hot swap is on");
	await expect(pane.locator(".hot-chip")).toContainText("on save", { timeout: 30_000 });
	await expect(statusItemNamed(page, "⚡ Hot swap")).toBeVisible();

	await writeFile(join(folder, "src", "Greeter.java"), source("second"));
	compile();
	await expect(output).toContainText("says second", { timeout: 30_000 });
	await expect(output).toContainText("changed files are reloaded");
	await expect(pane.locator(".tab").filter({ hasText: "Greeter" }).locator(".dot")).toHaveAttribute(
		"data-status",
		"running",
	);
	await expect(output).not.toContainText("Process finished");

	await pane.getByRole("button", { name: "Stop", exact: true }).click();
	await expect(output).toContainText("Stopped");
	expect(errors).toEqual([]);
});

test("Tomcat hot swaps a saved servlet and web file into its exploded artifact, without a restart", async () => {
	test.skip(
		TOMCAT === "" || !existsSync(join(TOMCAT, "bin", "catalina.sh")) || !hasMaven(),
		"KALEM_TEST_TOMCAT is not set, or there is no mvn.",
	);
	test.setTimeout(300_000);
	const folder = await tempDir("tomcat-hotswap");
	const java = join(folder, "src", "main", "java", "acme");
	const web = join(folder, "src", "main", "webapp");
	await mkdir(java, { recursive: true });
	await mkdir(join(web, "WEB-INF"), { recursive: true });
	await writeFile(
		join(folder, "pom.xml"),
		`<project><modelVersion>4.0.0</modelVersion><groupId>acme</groupId><artifactId>hello</artifactId><version>1.0</version><packaging>war</packaging>
<properties><maven.compiler.release>17</maven.compiler.release><project.build.sourceEncoding>UTF-8</project.build.sourceEncoding></properties>
<dependencies><dependency><groupId>jakarta.servlet</groupId><artifactId>jakarta.servlet-api</artifactId><version>6.0.0</version><scope>provided</scope></dependency></dependencies>
<build><finalName>hello</finalName></build></project>`,
	);
	const servlet = (word: string) =>
		`package acme;
public class Hello extends jakarta.servlet.http.HttpServlet {
	@Override
	protected void doGet(jakarta.servlet.http.HttpServletRequest request, jakarta.servlet.http.HttpServletResponse response) throws java.io.IOException {
		response.getWriter().print("${word}");
	}
}
`;
	await writeFile(join(java, "Hello.java"), servlet("first"));
	await writeFile(join(web, "index.html"), "<h1>first</h1>");
	await writeFile(
		join(web, "WEB-INF", "web.xml"),
		'<web-app xmlns="https://jakarta.ee/xml/ns/jakartaee" version="6.0"><servlet><servlet-name>hello</servlet-name><servlet-class>acme.Hello</servlet-class></servlet><servlet-mapping><servlet-name>hello</servlet-name><url-pattern>/hello</url-pattern></servlet-mapping></web-app>',
	);
	const port = await freePort();
	await writeConfigs(folder, [
		{
			name: "Tomcat",
			type: "tomcat",
			tomcatHome: TOMCAT,
			httpPort: port,
			openBrowser: false,
			buildArtifacts: true,
			hotSwap: true,
			hotSwapAuto: true,
			deployments: [
				{
					artifact: "target/hello",
					id: "hello:war exploded",
					kind: "exploded",
					module: "",
					build: "maven",
					context: "/hello",
				},
			],
		},
	]);
	const { app, page, errors } = await launchWith(folder);
	const pane = await installRunner(app, page);
	await pane.getByRole("button", { name: "Run", exact: true }).click();
	const output = pane.locator(".output");
	await expect(output).toContainText("Server startup in", { timeout: 200_000 });
	await expect(output).toContainText("Hot swap is on");
	const get = async (path: string) =>
		(await fetch(`http://localhost:${port}/hello/${path}`)).text();
	expect(await get("hello")).toBe("first");
	await expect(pane.locator(".hot-chip")).toContainText("on save", { timeout: 30_000 });

	await writeFile(join(java, "Hello.java"), servlet("second"));
	await writeFile(join(web, "index.html"), "<h1>second</h1>");
	await expect(output).toContainText("changed files are reloaded", { timeout: 120_000 });
	await expect.poll(() => get("hello"), { timeout: 30_000 }).toBe("second");
	expect(await get("")).toBe("<h1>second</h1>");
	await expect(output).not.toContainText("Process finished");

	await pane.getByRole("button", { name: "Stop", exact: true }).click();
	await expect(output).toContainText("Stopped");
	expect(errors).toEqual([]);
});

test("the projects of an opened folder are offered as configurations and added with a click", async () => {
	const folder = await tempDir("found");
	await writeFile(join(folder, "package.json"), JSON.stringify({ scripts: { dev: "node -e 0", lint: "true" } }));
	await mkdir(join(folder, "api"));
	await writeFile(join(folder, "api", "pom.xml"), "<project><artifactId>spring-boot-maven-plugin</artifactId></project>");
	const { app, page } = await launchWith(folder);
	const pane = await installRunner(app, page);
	await expect(pane.locator(".suggestion .k-grow")).toHaveText(["npm dev", "api: mvn spring-boot:run"]);
	await pane.locator(".suggestion", { hasText: "api:" }).click();
	await expect(pane.locator(".suggestion")).toHaveCount(0);
	await expect.poll(async () => JSON.parse(await readFile(join(folder, ".kalem", "run.json"), "utf8")).configurations).toMatchObject([
		{ type: "maven", name: "api: mvn spring-boot:run", goals: "spring-boot:run", workingDir: "api" },
	]);
});

test("a rerun waits for the run before it to end, a run.json in conflict is not written over, and a long output is trimmed", async () => {
	test.setTimeout(120_000);
	const folder = await tempDir("runs");
	const file = join(folder, ".kalem", "run.json");
	const port = await freePort();
	await writeConfigs(folder, [
		{ name: "Server", type: "command", commandLine: "node server.js" },
		{ name: "Noisy", type: "command", commandLine: "node noisy.js" },
	]);
	const store = await readFile(file, "utf8");
	await writeFile(
		join(folder, "server.js"),
		`const server = require("node:http").createServer((_, answer) => answer.end("ok"));
server.on("error", (error) => { console.log("FAILED " + error.code); process.exit(1); });
server.listen(${port}, () => console.log("UP " + process.pid));
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 1500));`,
	);
	await writeFile(join(folder, "noisy.js"), `for (let i = 1; i <= 30000; i++) console.log("\\u001b[32morder\\u001b[39m " + i);`);
	const { app, page, errors } = await launchWith(folder);
	await page.setViewportSize({ width: 1400, height: 900 });
	const pane = await installRunner(app, page);
	const output = pane.locator("#output");
	await pane.locator("#selected").selectOption("Server");
	await pane.locator("#run").click();
	await expect(output).toContainText("UP ");
	const first = await output.textContent();
	await pane.locator("#rerun").click();
	await expect(output).not.toHaveText(first ?? "");
	await expect(output).toContainText(/UP \d+|FAILED/, { timeout: 15_000 });
	await expect(pane.locator(".tab")).toHaveCount(2);
	await expect(output).not.toContainText("FAILED");
	await pane.locator("#stop").click();
	await expect(output).toContainText("Stopped", { timeout: 15_000 });

	await pane.locator("#selected").selectOption("Noisy");
	await pane.locator("#run").click();
	await expect(output).toContainText("order 30000", { timeout: 30_000 });
	await expect(output).toContainText("The output before this is not shown any more.");
	expect(await output.evaluate((box) => box.childElementCount)).toBeLessThan(14_000);

	const conflict = `<<<<<<< HEAD\n${store}=======\n${store}>>>>>>> feature\n`;
	await pane.locator("#edit").click();
	await pane.locator("#form input").first().fill("Renamed");
	await writeFile(file, conflict);
	await pane.locator("#save").click();
	await expect(pane.locator("#problems")).toContainText("run.json is not valid JSON");
	expect(await readFile(file, "utf8")).toBe(conflict);
	expect(errors).toEqual([]);
});
