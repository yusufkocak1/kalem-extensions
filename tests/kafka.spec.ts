import { type FrameLocator, expect, test } from "@playwright/test";
import { fakeClaude } from "./fake-claude.js";
import { editorFrame, installExtension, openPane, showAssistant } from "./install.js";
import { brokerJars, kafkaBroker } from "./kafka-broker.js";
import { launch, tempDir } from "./launch.js";
import { centralJars, fakeMaven } from "./maven.js";

const LIBRARIES = [
	"org.apache.kafka:kafka-clients:4.4.0",
	"org.slf4j:slf4j-api:1.7.36",
	"org.slf4j:slf4j-nop:1.7.36",
	"at.yawk.lz4:lz4-java:1.11.2",
	"org.xerial.snappy:snappy-java:1.1.10.7",
	"com.github.luben:zstd-jni:1.5.7-17",
];

const cleanup: (() => Promise<void>)[] = [];
test.afterEach(async () => {
	for (const close of cleanup.splice(0)) await close();
});

async function setUp(options: Parameters<typeof launch>[0] = {}) {
	test.setTimeout(180_000);
	const jars = brokerJars();
	test.skip(jars === null, "Maven is needed to gather a Kafka broker.");
	const clients = await centralJars(LIBRARIES);
	test.skip(clients === null, "Maven Central cannot be reached for the Kafka client.");
	const broker = await kafkaBroker(jars as string);
	cleanup.push(broker.close);
	const maven = await fakeMaven(clients as Map<string, string>);
	cleanup.push(maven.close);
	const launched = await launch(options);
	await launched.page.setViewportSize({ width: 1500, height: 950 });
	await installExtension(launched.app, launched.page, "kafka", { permissions: ["Run programs on this computer"], settings: { "Maven repository": maven.url } });
	const pane = await openPane(launched.page, "kafka", "clusters", "Kafka");
	return { ...launched, broker, pane };
}

async function newConnection(pane: FrameLocator, bootstrap: string, name: string, readOnly = false) {
	await pane.getByRole("button", { name: "New connection" }).last().click();
	await pane.getByLabel("Connection name").fill(name);
	await pane.getByLabel("Bootstrap servers").fill(bootstrap);
	if (readOnly) await pane.getByText("Read-only: no messages").click();
}

test("the Kafka extension creates a topic, sends and reads messages, shows partitions, settings and a group's lag, and moves its offsets", async () => {
	const { page, errors, broker, pane } = await setUp();
	await expect(pane.locator(".k-empty")).toContainText("Connect to Kafka");
	await newConnection(pane, "127.0.0.1:1", "Nowhere");
	await pane.getByLabel("More client properties").fill("default.api.timeout.ms=3000\nrequest.timeout.ms=2000");
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result.error")).toBeVisible({ timeout: 120_000 });
	await pane.getByLabel("Bootstrap servers").fill(broker.bootstrap);
	await pane.getByLabel("Connection name").fill("Local");
	await pane.getByLabel("More client properties").fill("");
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result")).toContainText("Connected: cluster kalemTestCluster00000A, 1 brokers", { timeout: 30_000 });
	await pane.getByRole("button", { name: "Save", exact: true }).click();

	const connection = pane.locator(".kf-connection");
	await connection.click();
	await expect(connection).toHaveAttribute("data-connected", "true");
	await expect(pane.locator('.kf-section[data-section="topics"]')).toContainText("0");
	await connection.getByRole("button", { name: "New topic" }).click();
	await pane.getByLabel("Topic name").fill("orders");
	await pane.locator(".kf-create").getByLabel("Partitions").fill("2");
	await pane.getByRole("button", { name: "Create" }).click();
	await expect(pane.locator(".kf-topic")).toHaveText(["orders2p · 0"]);

	const topic = editorFrame(page, "orders");
	await expect(topic.locator(".x-empty-small")).toHaveText("No messages here.");
	await topic.getByRole("button", { name: "Send a message" }).click();
	await topic.getByLabel("Key (optional)").fill("o-1");
	await topic.getByLabel("Partition to send to").selectOption("0");
	await topic.getByLabel("Value", { exact: true }).fill('{"id":1,"total":42}');
	await topic.getByLabel("Headers, one name=value per line").fill("source=kalem");
	await topic.getByRole("button", { name: "Send", exact: true }).click();
	await expect(topic.locator(".k-badge.ok")).toHaveText("Sent to partition 0 at offset 0");
	await topic.getByLabel("Key (optional)").fill("o-2");
	await topic.getByLabel("Value", { exact: true }).fill("ikinci sipariş");
	await topic.getByRole("button", { name: "Send", exact: true }).click();
	await expect(topic.locator(".k-badge.ok")).toHaveText("Sent to partition 0 at offset 1");
	await topic.getByRole("button", { name: "Read", exact: true }).click();
	const rows = topic.locator(".kf-record");
	await expect(rows).toHaveCount(2);
	await rows.filter({ hasText: "o-1" }).click();
	await expect(topic.locator(".kf-value")).toHaveText('{\n  "id": 1,\n  "total": 42\n}');
	await expect(topic.locator(".kf-detail")).toContainText("source");
	await topic.getByLabel("Filter by key, value or header").fill("sipariş");
	await expect(rows).toHaveCount(1);
	await expect(rows).toContainText("o-2");
	await topic.getByLabel("Filter by key, value or header").fill("");
	await topic.getByLabel("Read from").selectOption("offset");
	await topic.getByLabel("Offset", { exact: true }).fill("1");
	await topic.getByLabel("Partition", { exact: true }).selectOption("0");
	await topic.getByRole("button", { name: "Read", exact: true }).click();
	await expect(rows).toHaveCount(1);
	await expect(rows).toContainText("ikinci sipariş");

	await topic.getByRole("tab", { name: "Partitions" }).click();
	await expect(topic.locator("tbody tr")).toHaveText(["0111022", "1111000"]);
	await topic.getByRole("tab", { name: "Settings" }).click();
	await topic.getByLabel("Setting", { exact: true }).fill("retention.ms");
	await topic.getByLabel("New value").fill("3600000");
	await topic.getByRole("button", { name: "Set", exact: true }).click();
	await expect(topic.locator("tbody tr", { hasText: "retention.ms" })).toContainText("3600000");

	broker.commit("billing", "orders", 0, 1);
	await connection.getByRole("button", { name: "Refresh" }).click();
	await pane.locator('.kf-section[data-section="groups"]').click();
	await expect(pane.locator(".kf-group")).toContainText("billing");
	await expect(pane.locator(".kf-group")).toContainText("lag 1");
	await pane.locator(".kf-group").click();
	const group = editorFrame(page, "billing");
	await expect(group.locator(".kf-offsets tbody tr")).toHaveText(["orders0121"]);
	await expect(group.locator(".x-empty-small")).toHaveText("No consumer is running in this group.");
	await group.getByLabel("To", { exact: true }).selectOption("latest");
	await group.getByRole("button", { name: "Move", exact: true }).click();
	await expect(group.locator(".kf-offsets tbody tr")).toHaveText(["orders0220", "orders1000"]);
	await expect(group.locator(".x-toolbar")).toContainText("Total lag 0");

	await page.locator(".doc-tab", { hasText: "orders" }).click();
	await topic.getByRole("tab", { name: "Partitions" }).click();
	await topic.getByRole("button", { name: "Delete the topic" }).click();
	await topic.getByRole("button", { name: "Delete the topic?" }).click();
	await expect(page.locator(".doc-tab", { hasText: "orders" })).toHaveCount(0);
	expect(errors).toEqual([]);
});

test("a read-only Kafka connection sends nothing, and the assistant lists topics, reads messages and checks lag", async () => {
	test.skip(process.platform === "win32", "The stand-in CLI is a Unix script.");
	const claude = await fakeClaude(await tempDir("kafka-agent"), "Mesajlar okundu.", [
		{ name: "kafka_topics", input: {} },
		{ name: "kafka_consume", input: { topic: "events", contains: "login" } },
		{ name: "kafka_groups", input: {} },
		{ name: "kafka_produce", input: { topic: "events", value: "x" } },
	]);
	const { page, broker, pane, app } = await setUp({ settings: { assistant: true }, env: { KALEM_CLAUDE: claude.path } });
	await newConnection(pane, broker.bootstrap, "Writer");
	await pane.getByRole("button", { name: "Save", exact: true }).click();
	await pane.locator(".kf-connection").click();
	await pane.locator(".kf-connection").getByRole("button", { name: "New topic" }).click();
	await pane.getByLabel("Topic name").fill("events");
	await pane.locator(".kf-create").getByLabel("Partitions").fill("1");
	await pane.getByRole("button", { name: "Create" }).click();
	const writer = editorFrame(page, "events");
	await writer.getByRole("button", { name: "Send a message" }).click();
	for (const value of ['{"kind":"login","user":"ada"}', '{"kind":"logout","user":"ada"}']) {
		await writer.getByLabel("Value", { exact: true }).fill(value);
		await writer.getByRole("button", { name: "Send", exact: true }).click();
		await expect(writer.locator(".k-badge.ok")).toContainText("Sent to partition 0");
	}
	broker.commit("audit", "events", 0, 1);
	await pane.locator(".kf-connection").getByRole("button", { name: "Remove" }).click();
	await pane.locator(".kf-connection").getByRole("button", { name: "Remove?" }).click();
	await page.locator(".doc-tab", { hasText: "events" }).locator(".doc-tab-close").click();

	await newConnection(pane, broker.bootstrap, "Prod", true);
	await pane.getByRole("button", { name: "Save", exact: true }).click();
	await pane.locator(".kf-connection").click();
	await expect(pane.locator(".kf-connection")).toContainText("read-only");
	await expect(pane.locator(".kf-connection").getByRole("button", { name: "New topic" })).toHaveCount(0);
	await pane.locator('.kf-topic[data-topic="events"]').click();
	const events = editorFrame(page, "events");
	await expect(events.locator(".kf-record")).toHaveCount(2);
	await expect(events.getByRole("button", { name: "Send a message" })).toHaveCount(0);

	const assistant = await showAssistant(page);
	await assistant.locator(".assistant-input").fill("events topic'ine bak");
	await assistant.locator(".assistant-input").press("Enter");
	const card = assistant.locator(".assistant-approval").last();
	await expect(card).toContainText("Kafka: run kafka_produce?", { timeout: 60_000 });
	await card.getByRole("button", { name: "Allow" }).click();
	await expect(assistant.locator(".assistant-assistant").last().locator(".assistant-markdown")).toContainText("Mesajlar okundu.", { timeout: 60_000 });
	const [call] = await claude.calls();
	const [topics, consumed, groups, produced] = call?.tools ?? [];
	expect(topics?.text).toBe(`Prod (${broker.bootstrap}, read-only):\nevents: 1 partitions, replication 1, 2 messages`);
	expect(consumed?.text).toMatch(/^\[p0 @0 \S+\] key=null\n\{"kind":"login","user":"ada"\}$/);
	expect(groups?.text).toBe("audit: EMPTY, 0 members, lag 1, topics events");
	expect(produced?.text).toContain("Prod is read-only.");
	void app;
});
