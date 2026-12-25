import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { ElectronApplication, FrameLocator, Page } from "@playwright/test";
import { type Locator, expect } from "@playwright/test";
// @ts-expect-error: the extension is plain JavaScript
import { isReadOnly } from "../extensions/database/sql.js";
import { fakeClaude } from "./fake-claude.js";
import { clickMenu, launch, stubOpenDialog, tempDir } from "./launch.js";
import { EXTENSIONS, PACK } from "./paths.js";
import { cleanup, test } from "./test.js";

/** The stand-in driver (tests/fake-jdbc) built into a jar, as a JDBC driver is. */
async function fakeDriverJar(): Promise<string> {
	const dir = await tempDir("fake-jdbc");
	const out = join(dir, "classes");
	await mkdir(join(out, "META-INF", "services"), { recursive: true });
	execFileSync("javac", ["-d", out, join(import.meta.dirname, "fake-jdbc", "FakeDriver.java")], { stdio: "pipe" });
	await writeFile(join(out, "META-INF", "services", "java.sql.Driver"), "fake.FakeDriver\n");
	const jar = join(dir, "shop-driver-1.0.jar");
	execFileSync("jar", ["cf", jar, "-C", out, "."], { stdio: "pipe" });
	return jar;
}

/** A Maven repository with only the stand-in driver, as acme:shop-driver:1.0. */
async function fakeMaven(jar: string) {
	const bytes = await readFile(jar);
	const sha1 = createHash("sha1").update(bytes).digest("hex");
	const seen: string[] = [];
	const server = createServer((request, response) => {
		seen.push(request.url ?? "");
		if (request.url === "/repo/acme/shop-driver/1.0/shop-driver-1.0.jar") {
			response.writeHead(200, { "Content-Type": "application/java-archive" });
			response.end(bytes);
		} else if (request.url === "/repo/acme/shop-driver/1.0/shop-driver-1.0.jar.sha1") {
			response.end(sha1);
		} else {
			response.writeHead(404);
			response.end();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/repo`,
		seen,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

async function installDatabase(app: ElectronApplication, page: Page, repository: string): Promise<FrameLocator> {
	const drivers = await tempDir("drivers");
	const packagePath = join(await tempDir("database"), "database.kalem-ext");
	execFileSync(process.execPath, [PACK, join(EXTENSIONS, "database"), packagePath]);
	await stubOpenDialog(app, [packagePath]);
	await clickMenu(app, "Extensions", "Manage Extensions…");
	const settings = page.locator('[data-block="extensions"]');
	await settings.locator(".ext-intro").getByRole("button", { name: "Install from File…" }).click();
	const preview = settings.locator(".ext-preview");
	await expect(preview).toContainText("Run programs on this computer");
	await preview.getByRole("button", { name: "Install", exact: true }).click();
	const card = settings.locator('.ext-card[data-extension="kalem.database"]');
	await expect(card.locator(".ext-badge")).toHaveText("Running");
	const field = card.locator("label", { hasText: "Maven repository" }).locator("input");
	if (!(await field.isVisible())) await card.getByRole("button", { name: "Settings", exact: true }).click();
	await field.fill(repository);
	await field.press("Tab");
	const folder = card.locator("label", { hasText: "Folder the drivers" }).locator("input");
	await folder.fill(drivers);
	await folder.press("Tab");
	await page.locator('.dock-stripe [data-pane="ext:kalem.database/databases"]').click();
	return page.frameLocator('iframe.ext-pane-frame[title="Database"]');
}

async function newConnection(pane: FrameLocator, { name, readOnly = false, savePassword = true }: { name: string; readOnly?: boolean; savePassword?: boolean }) {
	await pane.getByRole("button", { name: "New connection" }).first().click();
	await pane.getByLabel("Database type").selectOption("custom");
	await pane.getByLabel("Connection name").fill(name);
	await pane.getByLabel("JDBC URL", { exact: true }).fill("jdbc:fake:shop");
	await pane.getByLabel("User", { exact: true }).fill("app");
	if (savePassword) {
		await pane.getByLabel("Password", { exact: true }).fill("secret");
		await pane.getByText("Save the password").click();
	}
	if (readOnly) await pane.getByText("Read-only: only statements").click();
	await pane.getByLabel("Driver from Maven").fill("acme:shop-driver:1.0");
}

/** Replaces the console's text as a person does: selected by the keyboard, then typed over. */
async function write(sql: Locator, text: string) {
	await sql.press("ControlOrMeta+a");
	await sql.fill(text);
}

test("the Database extension downloads the driver, browses the schema, runs SQL in a console tab, copies the rows and keeps transactions", async () => {
	const jar = await fakeDriverJar();
	const maven = await fakeMaven(jar);
	cleanup.push(maven.close);
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	const pane = await installDatabase(app, page, maven.url);

	await expect(pane.locator(".k-empty")).toContainText("Connect to a database");
	await newConnection(pane, { name: "Shop" });
	await pane.getByLabel("Password", { exact: true }).fill("wrong");
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".db-test-result")).toContainText('password authentication failed for user "app"', { timeout: 40_000 });
	expect(maven.seen).toContain("/repo/acme/shop-driver/1.0/shop-driver-1.0.jar");
	await pane.getByLabel("Password", { exact: true }).fill("secret");
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".db-test-result")).toContainText("FakeDB 4.2 (test)");
	await pane.getByRole("button", { name: "Save", exact: true }).click();

	const connection = pane.locator(".db-connection");
	await expect(connection).toContainText("Shop");
	await connection.click();
	await expect(connection).toHaveAttribute("data-connected", "true");
	await expect(pane.locator(".db-schema")).toHaveCount(2);
	await expect(pane.locator(".db-schema").first()).toContainText("PUBLIC");
	await expect(pane.locator(".db-schema").first()).toContainText("default");
	await expect(pane.locator(".db-table")).toHaveCount(3);
	await pane.getByRole("button", { name: "1 system schema" }).click();
	await expect(pane.locator(".db-schema")).toHaveCount(3);
	await pane.locator('.db-table[data-table="ORDERS"]').click();
	await expect(pane.locator(".db-column")).toHaveCount(4);
	await expect(pane.locator(".db-column").first()).toContainText("ID");
	await expect(pane.locator(".db-column").nth(2)).toContainText("DECIMAL?");

	await pane.locator('.db-table[data-table="ORDERS"]').dblclick();
	const tab = page.locator('.doc-tab[data-page^="ext-editor:kalem.database:"]');
	await expect(tab).toContainText("Shop");
	const console = page.frameLocator('iframe.ext-pane-frame[title="Shop"]');
	const sql = console.getByLabel("SQL", { exact: true });
	await expect(sql).toHaveValue("SELECT * FROM ORDERS;\n");
	const rows = console.locator(".dc-table tbody tr");
	await expect(rows).toHaveCount(3);
	await expect(console.locator(".dc-table thead")).toContainText("CUSTOMER");
	await expect(rows.nth(0).locator("td").nth(3)).toHaveText("1250.50");
	await expect(rows.nth(2).locator("td.dc-null")).toHaveText("NULL");
	await expect(console.locator(".dc-count")).toContainText("3 rows");

	await console.locator(".dc-table th", { hasText: "AMOUNT" }).click();
	await expect(rows.nth(0).locator("td").nth(3)).toHaveText("89.90");
	await console.locator(".dc-table th", { hasText: "AMOUNT" }).click();
	await expect(rows.nth(0).locator("td").nth(3)).toHaveText("1250.50");

	await app.evaluate(({ clipboard }) => clipboard.clear());
	await console.getByRole("button", { name: "Markdown" }).click();
	await expect(console.locator(".dc-copied")).toHaveText("Markdown copied");
	expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe(
		[
			"| ID | CUSTOMER | AMOUNT | STATUS |",
			"| ---: | --- | ---: | --- |",
			"| 1 | Ayşe Yılmaz | 1250.50 | PAID |",
			"| 2 | Mehmet Kaya | 89.90 | NEW |",
			"| 3 | O'Brien | NULL | NEW |",
		].join("\n"),
	);
	await console.getByRole("button", { name: "INSERT" }).click();
	expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toContain(
		`INSERT INTO ORDERS (ID, CUSTOMER, AMOUNT, STATUS) VALUES (3, 'O''Brien', NULL, 'NEW');`,
	);
	await console.getByRole("button", { name: "JSON" }).click();
	expect(JSON.parse(await app.evaluate(({ clipboard }) => clipboard.readText()))[0]).toEqual({
		ID: 1,
		CUSTOMER: "Ayşe Yılmaz",
		AMOUNT: 1250.5,
		STATUS: "PAID",
	});

	await write(sql, "update orders set status = 'SENT' where id = 2;\nselect * from nope;\nselect * from audit;");
	await console.getByRole("button", { name: "Run all" }).click();
	await expect(console.locator(".dc-tabs .k-tab")).toHaveCount(2);
	await expect(console.locator(".dc-tabs .k-tab").first()).toContainText("2 rows affected");
	await expect(console.locator(".dc-error")).toContainText('Table "NOPE" not found');

	await console.getByRole("button", { name: "Manual" }).click();
	await expect(console.getByRole("button", { name: "Commit", exact: true })).toBeVisible();
	await write(sql, "delete from orders where id = 3");
	await sql.press("Control+Enter");
	await expect(console.locator(".dc-update")).toContainText("1 row affected");
	await expect(console.locator(".dc-update")).toContainText("Not committed yet");
	await console.getByRole("button", { name: "Rollback" }).click();
	await write(sql, "select * from audit");
	await sql.press("Control+Enter");
	await expect(rows).toHaveCount(1);
	await expect(rows.first()).toContainText("update orders set status = 'SENT' where id = 2");

	await write(sql, "insert into orders values (4, 'Zeynep', 10, 'NEW')");
	await sql.press("Control+Enter");
	await console.getByRole("button", { name: "Commit", exact: true }).click();
	await write(sql, "select * from audit");
	await sql.press("Control+Enter");
	await expect(rows).toHaveCount(2);
	await expect(rows.nth(1)).toContainText("insert into orders values (4, 'Zeynep', 10, 'NEW')");

	await write(sql, "kill sessions");
	await sql.press("Control+Enter");
	await expect(console.locator(".dc-update")).toContainText("Not committed yet");
	await write(sql, "select * from audit");
	await sql.press("Control+Enter");
	await expect(console.locator(".dc-error")).toContainText("Connection reset");
	await sql.press("Control+Enter");
	await expect(rows).toHaveCount(2);

	await console.getByRole("button", { name: "Auto-commit" }).click();
	await write(sql, "kill sessions");
	await sql.press("Control+Enter");
	await expect(console.locator(".dc-update")).toContainText("0 rows affected");
	await write(sql, "select * from audit");
	await sql.press("Control+Enter");
	await expect(rows).toHaveCount(2);
	await expect(console.locator(".dc-error")).toHaveCount(0);

	// Typed right after a run, while its statement is still marked: it is not typed over.
	await sql.press("Control+Enter");
	await page.keyboard.type(" -- same");
	await expect(sql).toHaveValue("select * from audit -- same");
	await expect(rows).toHaveCount(2);

	await write(sql, "select sleep(30)");
	await sql.press("Control+Enter");
	await console.getByRole("button", { name: "Stop" }).click();
	await expect(console.locator(".dc-error")).toContainText("Query cancelled");

	await console.getByRole("button", { name: "History" }).click();
	await expect(console.locator(".dc-history-item").first()).toContainText("select sleep(30)");
	await expect(console.locator(".dc-history-item")).toHaveCount(14);

	// Deleting a connection takes its consoles with it: it is asked first.
	await connection.hover();
	await connection.getByRole("button", { name: "Edit" }).click();
	await pane.getByRole("button", { name: "Delete", exact: true }).click();
	await expect(pane.getByLabel("Connection name")).toBeVisible();
	await pane.getByRole("button", { name: "Delete it with its consoles?" }).click();
	await expect(connection).toHaveCount(0);
	expect(errors).toEqual([]);
});

test("a read-only connection refuses changes, a password that is not saved is asked, and the assistant reads the schema and runs queries", async () => {
	test.skip(process.platform === "win32", "The stand-in CLI is a Unix script.");
	const jar = await fakeDriverJar();
	const maven = await fakeMaven(jar);
	cleanup.push(maven.close);
	const folder = await tempDir("db-agent");
	const claude = await fakeClaude(folder, "Siparişler okundu.", [
		{ name: "db_connections", input: {} },
		{ name: "db_schema", input: { connection: "Prod", table: "ORDERS" } },
		{ name: "db_query", input: { connection: "Prod", sql: "select * from orders", maxRows: 2 } },
		{ name: "db_query", input: { connection: "Prod", sql: "delete from orders" } },
		{ name: "db_execute", input: { connection: "Prod", sql: "delete from orders" } },
	]);
	const { app, page } = await launch({
		settings: { assistant: true },
		env: { KALEM_CLAUDE: claude.path },
	});
	await page.setViewportSize({ width: 1500, height: 950 });
	const pane = await installDatabase(app, page, maven.url);
	await newConnection(pane, { name: "Prod", readOnly: true, savePassword: false });
	await pane.getByRole("button", { name: "Save", exact: true }).click();

	const connection = pane.locator(".db-connection");
	await expect(connection.locator(".db-lock")).toBeVisible();
	await connection.click();
	await pane.getByLabel("Password", { exact: true }).fill("wrong");
	await pane.getByLabel("Password", { exact: true }).press("Enter");
	await expect(pane.locator(".db-notice")).toContainText("password authentication failed", { timeout: 40_000 });
	await pane.getByLabel("Password", { exact: true }).fill("secret");
	await pane.getByLabel("Password", { exact: true }).press("Enter");
	await expect(connection).toHaveAttribute("data-connected", "true");
	await expect(pane.locator(".db-table")).toHaveCount(3);

	await connection.hover();
	await connection.getByRole("button", { name: "Open a console" }).click();
	const console = page.frameLocator('iframe.ext-pane-frame[title="Prod"]');
	await expect(console.locator(".dc-conn")).toContainText("Read-only");
	const sql = console.getByLabel("SQL", { exact: true });
	await write(sql, "delete from orders where id = 1");
	await sql.press("Control+Enter");
	await expect(console.locator(".dc-error")).toContainText("Prod is read-only: only statements that read can run on it.");
	await write(sql, "select * from orders");
	await sql.press("Control+Enter");
	await expect(console.locator(".dc-table tbody tr")).toHaveCount(3);
	await expect(console.locator(".dc-error")).toHaveCount(0);
	await write(sql, "select * from orders;\ndelete from orders where id = 1");
	await sql.press("ControlOrMeta+a");
	await sql.press("Control+Enter");
	await expect(console.locator(".dc-error")).toContainText("Prod is read-only: only statements that read can run on it.");

	await page.locator(".assistant-rail-button").click();
	const assistant = page.locator(".assistant");
	await assistant.locator(".assistant-input").fill("Prod'daki siparişlere bak");
	await assistant.locator(".assistant-input").press("Enter");
	const card = assistant.locator(".assistant-approval").last();
	await expect(card).toContainText("Database: run db_execute?");
	await card.getByRole("button", { name: "Allow" }).click();
	await expect(assistant.locator(".assistant-assistant").last().locator(".assistant-markdown")).toContainText("Siparişler okundu.", { timeout: 40_000 });
	const [call] = await claude.calls();
	const [list, schema, query, refused, executed] = call?.tools ?? [];
	expect(list?.text).toBe("- Prod (Other (JDBC URL)): jdbc:fake:shop, user app, read-only, connected to FakeDB 4.2 (test)");
	expect(schema?.text).toBe(
		["ID INTEGER(10) PRIMARY KEY NOT NULL", "CUSTOMER VARCHAR(100) NOT NULL -- Who ordered", "AMOUNT DECIMAL(12)", "STATUS VARCHAR(10) NOT NULL DEFAULT 'NEW'"].join("\n"),
	);
	expect(query?.text).toBe(
		["2+ rows (more not shown):", "ID | CUSTOMER | AMOUNT | STATUS", "--- | --- | --- | ---", "1 | Ayşe Yılmaz | 1250.50 | PAID", "2 | Mehmet Kaya | 89.90 | NEW"].join("\n"),
	);
	expect(refused?.text).toContain("Only statements that read run with db_query");
	expect(executed?.text).toContain("Prod is read-only");
});

const READING = ["select 1","select * from t;","-- c\nselect 'a;b' from t","select 'it''s; delete from x'","with a as (select replace(n,'a','b') x from t) select * from a","explain select 1","explain plan for select 1 from dual","show tables","desc t","pragma table_info(t)","pragma user_version","select a, updated from t where x = 'C:\\'","(select 1) union (select 2)","select 1; select 2","values (1)","table t","select \"delete\" from t","select * from t where note = 'drop table x'","select count(*) into @n from t","/* x */ select `a;b` from t","select insert('abc',1,1,'x')","select * from orders where status='x' -- it's\n and id=1"];
const CHANGING = ["","select 1; delete from t","select * from a\ndelete from a","select * from t into outfile '/x'","select * into b from a","pragma user_version = 5","pragma user_version(5)","table x; drop table y","select pg_terminate_backend(1)","select setval('s',1)","with a as (delete from t returning *) select * from a","explain analyze delete from t","explain (analyze) delete from t","select 1 /*! into outfile 'x' */","select '\\'; delete from t; --'","select $$'$$; delete from t; --'","select 1 # '\n; delete from t #'","select 1--1; delete from t","select * from t for update","begin delete from t; end;","update t set a=1","select 1 update t set a=1","exec sp_x","select 1; exec sp_x"];

test("only statements that read pass as read-only, also behind another one, a comment or a quote", () => {
	for (const sql of READING) expect(isReadOnly(sql), sql).toBe(true);
	for (const sql of CHANGING) expect(isReadOnly(sql), sql).toBe(false);
});
