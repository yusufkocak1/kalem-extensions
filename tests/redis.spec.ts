import { expect } from "@playwright/test";
import { fakeClaude } from "./fake-claude.js";
import { fakeRedis } from "./fake-redis.js";
import { editorFrame, installExtension, openPane, showAssistant } from "./install.js";
import { launch, tempDir } from "./launch.js";
import { expectReadable } from "./readable.js";
import { PANE, expectFitsSidePanel } from "./narrow.js";
import { cleanup, test } from "./test.js";

test("the Redis extension browses keys by prefix, changes values of each type and runs commands in a console", async () => {
	const redis = await fakeRedis({ password: "secret" });
	cleanup.push(redis.close);
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	await installExtension(app, page, "redis", { permissions: ["Run programs on this computer"] });
	const pane = await openPane(page, "redis", "keys", "Redis");

	await expect(pane.locator(".k-empty")).toContainText("Connect to Redis");
	await pane.getByRole("button", { name: "New connection" }).last().click();
	await pane.getByLabel("Connection name").fill("Cache");
	await pane.getByLabel("Host").fill("127.0.0.1");
	await pane.getByLabel("Port").fill(String(redis.port));
	await pane.getByLabel("Password", { exact: true }).fill("wrong");
	await expectFitsSidePanel(pane, "Redis form", PANE);
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result")).toContainText("WRONGPASS", { timeout: 40_000 });
	await pane.getByLabel("Password", { exact: true }).fill("secret");
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result")).toContainText("Connected: Redis 7.2.0 (standalone)");
	await pane.getByRole("button", { name: "Save", exact: true }).click();

	const connection = pane.locator(".rd-connection");
	await connection.click();
	await expect(connection).toHaveAttribute("data-connected", "true");
	await expect(pane.locator(".rd-footer")).toContainText("8 of 8 keys");
	await expect(pane.locator(".rd-folder")).toHaveText(["queue1", "session1", "user2"]);
	await expect(pane.locator(".rd-db")).toContainText("db3 (1)");
	await pane.locator(".rd-folder", { hasText: "user" }).click();
	await expect(pane.locator('.rd-key[data-key="user:1"] .rd-type')).toHaveText("hash");
	for (const folder of await pane.locator(".rd-folder").filter({ hasNotText: "user" }).all()) await folder.click();
	await expectReadable(app, pane, ".rd-type");
	for (const folder of await pane.locator(".rd-folder").filter({ hasNotText: "user" }).all()) await folder.click();

	await pane.getByLabel("Filter keys", { exact: true }).fill("session:*");
	await pane.getByLabel("Filter keys", { exact: true }).press("Enter");
	await expect(pane.locator(".rd-key")).toHaveCount(1);
	await expect(pane.locator('.rd-key[data-key="session:abc"]')).toContainText("1h");
	await pane.locator('.rd-key[data-key="session:abc"]').focus();
	await page.keyboard.press("Enter");
	const session = editorFrame(page, "session:abc");
	await expect(session.locator(".rd-value")).toHaveValue('{\n  "user": 1,\n  "roles": [\n    "admin"\n  ]\n}');
	await expect(session.locator(".rd-ttl")).toContainText("Expires in 1h");
	await session.locator(".rd-value").fill('{"user": 2}');
	await session.getByRole("button", { name: "Save", exact: true }).click();
	await expect(session.locator(".k-badge.ok")).toHaveText("Saved");
	expect(redis.commands).toContainEqual(["SET", "session:abc", '{"user":2}', "KEEPTTL"]);
	// What is typed outlives the page being drawn again, and no digit of a large number is lost.
	await session.locator(".rd-value").fill('{"id": 9007199254740993123, "total": 1.10}');
	await session.getByRole("button", { name: "Copy", exact: true }).click();
	await expect(session.locator(".k-badge.ok")).toHaveText("Copied");
	await session.getByRole("button", { name: "Persist" }).click();
	await expect(session.locator(".rd-ttl")).toContainText("No expiry");
	await expect(session.locator(".rd-value")).toHaveValue('{"id": 9007199254740993123, "total": 1.10}');
	await session.getByRole("button", { name: "Save", exact: true }).click();
	await expect(session.locator(".rd-value")).toHaveValue('{\n  "id": 9007199254740993123,\n  "total": 1.10\n}');
	expect(redis.commands).toContainEqual(["SET", "session:abc", '{"id":9007199254740993123,"total":1.10}']);

	await pane.getByLabel("Filter keys", { exact: true }).fill("");
	await pane.getByLabel("Filter keys", { exact: true }).press("Enter");
	await pane.locator('.rd-key[data-key="user:1"]').click();
	const user = editorFrame(page, "user:1");
	await expect(user.locator("tbody tr")).toHaveCount(2);
	await user.locator("tbody tr", { hasText: "city" }).click();
	await user.getByLabel("Value", { exact: true }).fill("Paris");
	await user.getByRole("button", { name: "Save", exact: true }).click();
	await expect(user.locator("tbody tr", { hasText: "city" })).toContainText("Paris");
	await user.getByRole("button", { name: "Add", exact: true }).click();
	await user.getByLabel("Field", { exact: true }).fill("born");
	await user.getByLabel("Value", { exact: true }).fill("1815");
	await user.locator(".rd-item-editor").getByRole("button", { name: "Add", exact: true }).click();
	await expect(user.locator("tbody tr")).toHaveCount(3);
	await user.locator("tbody tr", { hasText: "born" }).click();
	await user.getByRole("button", { name: "Delete", exact: true }).click();
	await user.getByRole("button", { name: "Delete?" }).click();
	await expect(user.locator("tbody tr")).toHaveCount(2);

	await pane.locator(".rd-folder", { hasText: "queue" }).click();
	await pane.locator('.rd-key[data-key="queue:jobs"]').click();
	const queue = editorFrame(page, "queue:jobs");
	await expect(queue.locator("tbody tr")).toHaveCount(3);
	await queue.locator("tbody tr", { hasText: "b" }).click();
	await queue.getByRole("button", { name: "Delete", exact: true }).click();
	await queue.getByRole("button", { name: "Delete?" }).click();
	await expect(queue.locator("tbody tr")).toHaveText(["0a", "1c"]);

	await pane.getByRole("button", { name: "New key" }).click();
	await pane.getByLabel("Key name").fill("counter");
	await pane.locator(".rd-create").getByLabel("Value").fill("0");
	await pane.getByRole("button", { name: "Create" }).click();
	await expect(pane.locator(".rd-create .k-notice")).toHaveText("There is already a key named counter.");
	expect(redis.value("counter")).toMatchObject({ value: "41" });
	await pane.getByLabel("Key name").fill("visits");
	await pane.locator(".rd-create").getByLabel("Type").selectOption("zset");
	await pane.getByLabel("Score").fill("3");
	await pane.getByLabel("Member").fill("home");
	await pane.getByRole("button", { name: "Create" }).click();
	const visits = editorFrame(page, "visits");
	await expect(visits.locator("tbody tr")).toHaveText(["home3"]);

	await visits.getByRole("button", { name: "Rename" }).click();
	await visits.getByLabel("New name").fill("user:1");
	await visits.getByRole("button", { name: "Rename", exact: true }).click();
	await expect(visits.locator(".k-notice.error")).toHaveText("There is already a key named user:1.");
	await visits.getByLabel("New name").fill("page:visits");
	await visits.getByRole("button", { name: "Rename", exact: true }).click();
	const renamed = editorFrame(page, "page:visits");
	await expect(renamed.locator("tbody tr")).toHaveText(["home3"]);
	expect(redis.value("visits")).toBeUndefined();
	await expect(pane.locator('.rd-key[data-key="visits"]')).toHaveCount(0);
	await expect(pane.locator(".rd-folder", { hasText: "page" })).toHaveCount(1);
	await expect(page.locator(".doc-tab", { hasText: /^visits/ })).toHaveCount(0);

	await connection.getByRole("button", { name: "Open a console" }).click();
	const console = editorFrame(page, "Cache — Redis");
	const input = console.getByLabel("Redis command");
	await input.fill("INCR counter");
	await input.press("Enter");
	await expect(console.locator(".rd-reply").last()).toHaveText("(integer) 42");
	await input.fill("SET fromconsole 1");
	await input.press("Enter");
	await expect(pane.locator('.rd-key[data-key="fromconsole"]')).toHaveCount(1);
	await input.fill("DEL fromconsole");
	await input.press("Enter");
	await expect(pane.locator('.rd-key[data-key="fromconsole"]')).toHaveCount(0);
	await input.fill('HGETALL "user:1"');
	await input.press("Enter");
	await expect(console.locator(".rd-reply").last()).toHaveText('1) "name"\n2) "Ada Lovelace"\n3) "city"\n4) "Paris"');
	await input.fill("SUBSCRIBE news");
	await input.press("Enter");
	await expect(console.locator(".rd-reply").last()).toHaveText("(error) This command is not supported in Kalem's console.");
	await input.fill("SELECT 3");
	await input.press("Enter");
	await expect(console.locator(".rd-input-line .rd-prompt")).toHaveText(`127.0.0.1:${redis.port}[3]>`);
	await input.press("ArrowUp");
	await expect(input).toHaveValue("SELECT 3");

	// The pane follows the console to db3; the tab opened from db0 stays there.
	await expect(pane.locator(".rd-db")).toHaveValue("3");
	await expect(pane.locator(".rd-footer")).toContainText("1 of 1 key");
	await page.locator(".doc-tab", { hasText: "session:abc" }).click();
	await expect(session.locator(".rd-key-db")).toHaveText("db0");
	await session.locator(".rd-value").fill('{"user": 3}');
	await session.getByRole("button", { name: "Save", exact: true }).click();
	await expect(session.locator(".k-badge.ok")).toHaveText("Saved");
	expect(redis.value("session:abc")).toMatchObject({ value: '{"user":3}' });
	expect(redis.value("session:abc", 3)).toBeUndefined();
	await expect(pane.locator(".rd-db")).toHaveValue("3");
	expect(errors).toEqual([]);
});

test("a read-only Redis connection refuses changes and the assistant reads keys, asking before it writes", async () => {
	test.skip(process.platform === "win32", "The stand-in CLI is a Unix script.");
	const redis = await fakeRedis();
	cleanup.push(redis.close);
	const claude = await fakeClaude(await tempDir("redis-agent"), "Anahtarlar okundu.", [
		{ name: "redis_connections", input: {} },
		{ name: "redis_keys", input: { connection: "Prod", pattern: "user:*" } },
		{ name: "redis_get", input: { connection: "Prod", key: "user:1" } },
		{ name: "redis_command", input: { connection: "Prod", command: "ZRANGE scores 0 -1 WITHSCORES" } },
		{ name: "redis_command", input: { connection: "Prod", command: "DEL user:1" } },
		{ name: "redis_write", input: { connection: "Prod", command: "DEL user:1" } },
	]);
	const { app, page } = await launch({ settings: { assistant: true }, env: { KALEM_CLAUDE: claude.path } });
	await page.setViewportSize({ width: 1500, height: 950 });
	await installExtension(app, page, "redis");
	const pane = await openPane(page, "redis", "keys", "Redis");
	await pane.getByRole("button", { name: "New connection" }).last().click();
	await pane.getByLabel("Connection name").fill("Prod");
	await pane.getByLabel("Host").fill("127.0.0.1");
	await pane.getByLabel("Port").fill(String(redis.port));
	await pane.getByText("Read-only: commands that change").click();
	await pane.getByRole("button", { name: "Save", exact: true }).click();
	const connection = pane.locator(".rd-connection");
	await expect(connection).toContainText("read-only");
	await connection.click();
	await expect(pane.getByRole("button", { name: "New key" })).toHaveCount(0);
	await pane.locator(".rd-folder", { hasText: "user" }).click();
	await pane.locator('.rd-key[data-key="user:1"]').click();
	const user = editorFrame(page, "user:1");
	await expect(user.locator("tbody tr")).toHaveCount(2);
	await expect(user.getByRole("button", { name: "Add", exact: true })).toHaveCount(0);
	await expect(user.getByRole("button", { name: "Delete the key" })).toHaveCount(0);

	await connection.getByRole("button", { name: "Open a console" }).click();
	const console = editorFrame(page, "Prod — Redis");
	await console.getByLabel("Redis command").fill("FLUSHALL");
	await console.getByLabel("Redis command").press("Enter");
	await expect(console.locator(".rd-reply").last()).toHaveText("(error) Prod is read-only: FLUSHALL changes data.");

	const assistant = await showAssistant(page);
	await assistant.locator(".assistant-input").fill("Prod'daki kullanıcılara bak");
	await assistant.locator(".assistant-input").press("Enter");
	const card = assistant.locator(".assistant-approval").last();
	await expect(card).toContainText("Redis: run redis_write?");
	await card.getByRole("button", { name: "Allow" }).click();
	await expect(assistant.locator(".assistant-assistant").last().locator(".assistant-markdown")).toContainText("Anahtarlar okundu.", { timeout: 40_000 });
	const [call] = await claude.calls();
	const [list, keys, get, read, refused, write] = call?.tools ?? [];
	expect(list?.text).toBe(`- Prod: 127.0.0.1:${redis.port} db 0, read-only, connected (Redis 7.2.0)`);
	expect(keys?.text).toBe("user:1 (hash)\nuser:2 (hash)");
	expect(get?.text).toContain('"name": "Ada Lovelace"');
	expect(read?.text).toBe('1) "alan"\n2) "7"\n3) "ada"\n4) "10"');
	expect(refused?.text).toContain("Prod is read-only: DEL changes data. Use redis_write");
	expect(write?.text).toContain("Prod is read-only: DEL changes data.");
	expect(redis.value("user:1")).toBeDefined();
});
