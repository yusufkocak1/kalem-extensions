import { type FrameLocator, expect } from "@playwright/test";
import { fakeClaude } from "./fake-claude.js";
import { editorFrame, installExtension, openPane, showAssistant } from "./install.js";
import { fakeKafkaServices } from "./fake-kafka-services.js";
import { brokerJars, kafkaBroker } from "./kafka-broker.js";
import { launch, tempDir } from "./launch.js";
import { centralJars, fakeMaven } from "./maven.js";
import { PANE, expectFitsSidePanel } from "./narrow.js";
import { cleanup, test } from "./test.js";

const LIBRARIES = [
	"org.apache.kafka:kafka-clients:4.4.0",
	"org.slf4j:slf4j-api:1.7.36",
	"org.slf4j:slf4j-nop:1.7.36",
	"at.yawk.lz4:lz4-java:1.11.2",
	"org.xerial.snappy:snappy-java:1.1.10.7",
	"com.github.luben:zstd-jni:1.5.7-17",
];

async function setUp(options: Parameters<typeof launch>[0] = {}, brokerOptions: Parameters<typeof kafkaBroker>[1] = {}) {
	test.setTimeout(180_000);
	const jars = brokerJars();
	test.skip(jars === null, "Maven is needed to gather a Kafka broker.");
	const clients = await centralJars(LIBRARIES);
	test.skip(clients === null, "Maven Central cannot be reached for the Kafka client.");
	const broker = await kafkaBroker(jars as string, brokerOptions);
	cleanup.push(broker.close);
	const maven = await fakeMaven(clients as Map<string, string>);
	cleanup.push(maven.close);
	const launched = await launch(options);
	await launched.page.setViewportSize({ width: 1500, height: 950 });
	await installExtension(launched.app, launched.page, "kafka", { permissions: ["Run programs on this computer", "any address"], settings: { "Maven repository": maven.url } });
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
	await expectFitsSidePanel(pane, "Kafka form", PANE);
	await pane.getByLabel("More client properties").fill("default.api.timeout.ms=3000\nrequest.timeout.ms=2000");
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result.error")).toBeVisible({ timeout: 120_000 });
	await pane.getByLabel("Bootstrap servers").fill(broker.bootstrap);
	await pane.getByLabel("Connection name").fill("Local");
	await pane.getByLabel("More client properties").fill("");
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result")).toContainText("Connected: cluster kalemTestCluster00000A, 1 broker", { timeout: 30_000 });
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
	await topic.getByLabel("Value", { exact: true }).fill('{"id":9007199254740993,"total":1.10}');
	await topic.getByLabel("Headers, one name=value per line").fill("source=kalem");
	await topic.getByRole("button", { name: "Send", exact: true }).click();
	await expect(topic.locator(".k-badge.ok")).toHaveText("Sent to partition 0 at offset 0");
	await topic.getByLabel("Key (optional)").fill("o-2");
	await topic.getByLabel("Value", { exact: true }).fill("ikinci sipariş");
	await topic.getByRole("button", { name: "Send", exact: true }).click();
	await expect(topic.locator(".k-badge.ok")).toHaveText("Sent to partition 0 at offset 1");
	await expect(pane.locator(".kf-topic")).toHaveText(["orders2p · 2"]);
	await expectFitsSidePanel(pane, "Kafka topics");
	await topic.getByRole("button", { name: "Read", exact: true }).click();
	const rows = topic.locator(".kf-record");
	await expect(rows).toHaveCount(2);
	await rows.filter({ hasText: "o-1" }).click();
	await expect(topic.locator(".kf-value")).toHaveText('{\n  "id": 9007199254740993,\n  "total": 1.10\n}');
	await expect(topic.locator(".kf-detail")).toContainText("source");
	await expectFitsSidePanel(topic, "Kafka messages");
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
	await expectFitsSidePanel(topic, "Kafka partitions");
	await topic.getByRole("tab", { name: "Settings" }).click();
	await topic.getByLabel("Setting", { exact: true }).fill("retention.ms");
	await topic.getByLabel("New value").fill("3600000");
	// What is typed stays when the tab is drawn again.
	await topic.getByRole("tab", { name: "Settings" }).click();
	await expect(topic.getByLabel("New value")).toHaveValue("3600000");
	// Drawn again under a pressed mouse that took the focus from a field: the click is not lost.
	await topic.getByLabel("New value").pressSequentially("0");
	await topic.getByRole("tab", { name: "Partitions" }).hover();
	await page.mouse.down();
	await topic.getByRole("tab", { name: "Settings" }).dispatchEvent("click");
	await page.mouse.up();
	await expect(topic.getByRole("tab", { name: "Partitions" })).toHaveAttribute("aria-selected", "true");
	await topic.getByRole("tab", { name: "Settings" }).click();
	await topic.getByLabel("New value").fill("3600000");
	await topic.getByRole("button", { name: "Set", exact: true }).click();
	await expect(topic.locator("tbody tr", { hasText: "retention.ms" })).toContainText("3600000");
	await expectFitsSidePanel(topic, "Kafka topic settings");

	broker.commit("billing", "orders", 0, 1);
	await connection.getByRole("button", { name: "Refresh" }).click();
	await pane.locator('.kf-section[data-section="groups"]').click();
	await expect(pane.locator(".kf-group")).toContainText("billing");
	await expect(pane.locator(".kf-group")).toContainText("lag 1");
	await pane.locator(".kf-group").click();
	const group = editorFrame(page, "billing");
	await expect(group.locator(".kf-offsets tbody tr")).toHaveText(["orders0121"]);
	await expect(group.locator(".x-empty-small")).toHaveText("No consumer is running in this group.");
	await expectFitsSidePanel(group, "Kafka group");
	// A time not given yet would be 1970: the beginning.
	const move = group.getByRole("button", { name: "Move", exact: true });
	await group.getByLabel("To", { exact: true }).selectOption("timestamp");
	await expect(move).toBeDisabled();
	await group.getByLabel("Time", { exact: true }).fill("2026-11-20T10:00:01");
	await expect(move).toBeEnabled();
	await group.getByLabel("To", { exact: true }).selectOption("latest");
	await group.getByRole("button", { name: "Move", exact: true }).click();
	await expect(group.locator(".x-toolbar")).toContainText("Total lag 1");
	await group.getByRole("button", { name: "Skip the unread messages?" }).click();
	await expect(group.locator(".kf-offsets tbody tr")).toHaveText(["orders0220", "orders1000"]);
	await expect(group.locator(".x-toolbar")).toContainText("Total lag 0");
	await expect(pane.locator(".kf-group")).toContainText("lag 0");

	await page.locator(".doc-tab", { hasText: "orders" }).click();
	await topic.getByRole("tab", { name: "Messages" }).click();
	await rows.first().click();
	await expect(topic.locator(".kf-detail")).toBeVisible();
	await topic.getByRole("tab", { name: "Partitions" }).click();
	await topic.getByRole("button", { name: "Delete all messages" }).click();
	await topic.getByRole("button", { name: "Delete all messages?" }).click();
	await topic.getByRole("tab", { name: "Messages" }).click();
	await expect(topic.locator(".x-empty-small")).toHaveText("No messages here.");
	await topic.getByRole("tab", { name: "Partitions" }).click();
	await topic.getByRole("button", { name: "Delete the topic" }).click();
	await topic.getByRole("button", { name: "Delete the topic?" }).click();
	await expect(page.locator(".doc-tab", { hasText: "orders" })).toHaveCount(0);
	await expect(pane.locator(".kf-topic")).toHaveCount(0);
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

test("the Kafka extension shows the cluster, its brokers and ACLs, reads and writes Avro with Schema Registry, and drives Kafka Connect and ksqlDB", async () => {
	test.skip(process.platform === "win32", "The stand-in CLI is a Unix script.");
	const services = await fakeKafkaServices();
	cleanup.push(services.close);
	const claude = await fakeClaude(await tempDir("kafka-services"), "Bakıldı.", [
		{ name: "kafka_cluster", input: {} },
		{ name: "kafka_schemas", input: {} },
		{ name: "kafka_schemas", input: { subject: "payments-value", version: "1" } },
		{ name: "kafka_connectors", input: {} },
		{ name: "kafka_ksql", input: { statement: "SELECT * FROM PAGEVIEWS;" } },
		{ name: "kafka_consume", input: { topic: "payments" } },
	]);
	const { page, errors, broker, pane } = await setUp({ settings: { assistant: true }, env: { KALEM_CLAUDE: claude.path } }, { acls: true });
	await newConnection(pane, broker.bootstrap, "Shop");
	await pane.getByLabel("Schema Registry", { exact: true }).check();
	await pane.getByLabel("Schema Registry address").fill(services.registry);
	await pane.getByLabel("User or API key (optional)").fill("sr");
	await pane.getByLabel("Password or API secret").fill("wrong");
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result.error")).toContainText("Schema Registry refused the credentials (401)", { timeout: 60_000 });
	await pane.getByLabel("Password or API secret").fill("secret");
	await pane.getByLabel("Kafka Connect", { exact: true }).check();
	await pane.getByLabel("Kafka Connect address").fill(services.connect);
	await pane.getByLabel("ksqlDB", { exact: true }).check();
	await pane.getByLabel("ksqlDB address").fill(services.ksql);
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result")).toContainText("Connected: cluster kalemTestCluster00000A, 1 broker", { timeout: 30_000 });
	await pane.getByRole("button", { name: "Save", exact: true }).click();

	const connection = pane.locator(".kf-connection");
	await connection.click();
	await expect(pane.locator(".kf-view")).toHaveCount(6);
	await connection.getByRole("button", { name: "New topic" }).click();
	await pane.getByLabel("Topic name").fill("payments");
	await pane.locator(".kf-create").getByLabel("Partitions").fill("1");
	await pane.getByRole("button", { name: "Create" }).click();
	await page.locator(".doc-tab", { hasText: "payments" }).locator(".doc-tab-close").click();

	await pane.locator('.kf-view[data-view="overview"]').click();
	const cluster = editorFrame(page, "Shop");
	await expect(cluster.locator(".kf-facts")).toContainText("kalemTestCluster00000A");
	await expect(cluster.locator(".kf-card").first()).toHaveText("1Brokers");
	await expect(cluster.locator(".x-section")).toHaveText("Every partition has its leader and all its replicas in sync.");
	await cluster.getByRole("tab", { name: "Brokers" }).click();
	await expect(cluster.locator(".kf-broker")).toContainText("controller");
	await cluster.locator(".kf-broker").click();
	await cluster.getByLabel("Show the defaults too").check();
	await cluster.getByLabel("Filter settings").fill("offsets.topic.num");
	await expect(cluster.locator(".kf-broker-configs tbody tr")).toHaveText(["offsets.topic.num.partitions1static broker config"]);
	await cluster.getByLabel("Setting", { exact: true }).fill("message.max.bytes");
	await cluster.getByLabel("New value").fill("2000000");
	await cluster.getByRole("button", { name: "Set", exact: true }).click();
	await cluster.getByLabel("Filter settings").fill("message.max.bytes");
	await expect(cluster.locator(".kf-broker-configs tbody tr")).toHaveText(["message.max.bytes2000000dynamic broker config"]);
	await expectFitsSidePanel(cluster, "Kafka brokers");

	await pane.locator('.kf-view[data-view="acls"]').click();
	await expect(cluster.getByRole("tab", { name: "ACLs" })).toHaveAttribute("aria-selected", "true");
	await expect(cluster.locator(".x-empty-small")).toHaveText("No ACL yet.");
	await cluster.getByLabel("Principal (User:alice)").fill("billing");
	await cluster.getByLabel("Resource name (* for all)").fill("payments");
	await cluster.getByRole("button", { name: "Add", exact: true }).click();
	await expect(cluster.locator(".kf-acls tbody tr")).toHaveText(["User:billingallowREADTOPICpaymentsliteral*"]);
	await expectFitsSidePanel(cluster, "Kafka ACLs");
	await cluster.getByRole("button", { name: "Delete the ACL" }).click();
	await cluster.getByRole("button", { name: "Delete?" }).click();
	await expect(cluster.locator(".x-empty-small")).toHaveText("No ACL yet.");

	await pane.locator('.kf-view[data-view="registry"]').click();
	const registry = editorFrame(page, "Shop · Schemas");
	await expect(registry.locator(".kf-subject")).toHaveText(["payments-value1AVRO1BACKWARD"]);
	await registry.locator(".kf-subject").click();
	await expect(registry.locator(".kf-schema-text")).toContainText('"name": "Payment"');
	await expectFitsSidePanel(registry, "Kafka Schema Registry");
	await registry.getByRole("button", { name: "New version" }).click();
	const withCurrency = (extra: string) => JSON.stringify({ type: "record", name: "Payment", namespace: "com.example.billing", fields: [{ name: "id", type: "string" }, { name: "amount", type: "double" }, { name: "note", type: ["null", "string"], default: null }, { name: "currency", type: "string", ...(extra ? { default: extra } : {}) }] }, null, 2);
	await registry.getByLabel("Schema", { exact: true }).fill(withCurrency(""));
	await registry.getByRole("button", { name: "Check compatibility" }).click();
	await expect(registry.locator(".kf-writer .x-test-result.error")).toContainText("READER_FIELD_MISSING_DEFAULT_VALUE: currency");
	await registry.getByLabel("Schema", { exact: true }).fill(withCurrency("TRY"));
	await registry.getByRole("button", { name: "Check compatibility" }).click();
	await expect(registry.locator(".kf-writer .x-test-result.ok")).toHaveText("Compatible with the latest version.");
	await expectFitsSidePanel(registry, "Kafka new schema");
	await registry.getByRole("button", { name: "Register" }).click();
	await expect(registry.locator(".k-badge.ok")).toHaveText("Registered as schema 2");
	await expect(registry.locator(".kf-subject")).toHaveText(["payments-value2AVRO2BACKWARD"]);
	await registry.getByLabel("Compatibility of the subject").selectOption("FULL");
	await expect(registry.locator(".kf-subject")).toHaveText(["payments-value2AVRO2FULL"]);
	await registry.getByRole("tab", { name: "All versions" }).click();
	await registry.getByLabel("Version", { exact: true }).selectOption("1");
	await expect(registry.locator(".kf-schema-text")).not.toContainText("currency");

	await pane.locator('.kf-topic[data-topic="payments"]').click();
	const topic = editorFrame(page, "payments");
	await topic.getByRole("button", { name: "Send a message" }).click();
	await topic.getByLabel("Write the value as").selectOption("schema");
	await expect(topic.getByLabel("Subject")).toHaveValue("payments-value");
	await topic.getByLabel("Value", { exact: true }).fill('{"id":7,"amount":1}');
	await topic.getByRole("button", { name: "Send", exact: true }).click();
	await expect(topic.locator(".k-notice.error")).toContainText("id: should be a text");
	await topic.locator(".k-notice").getByRole("button", { name: "Close" }).click();
	await topic.getByLabel("Value", { exact: true }).fill('{"id":"p-1","amount":12.5,"note":"ilk ödeme"}');
	await topic.getByRole("button", { name: "Send", exact: true }).click();
	await expect(topic.locator(".k-badge.ok")).toHaveText("Sent to partition 0 at offset 0");
	await topic.getByRole("button", { name: "Read", exact: true }).click();
	await expect(topic.locator(".kf-record .kf-cell")).toHaveText(['AVRO{"id":"p-1","amount":12.5,"note":"ilk ödeme","currency":"TRY"}']);
	await topic.locator(".kf-record").click();
	await expect(topic.locator(".kf-schema")).toHaveText("Value: AVRO · schema 2 · payments-value");
	await expect(topic.locator(".kf-value")).toContainText('"currency": "TRY"');
	await topic.getByRole("tab", { name: "Consumers" }).click();
	await expect(topic.locator(".x-empty-small")).toHaveText("No consumer group reads this topic.");
	broker.commit("ledger", "payments", 0, 0);
	await topic.getByRole("button", { name: "Refresh" }).click();
	await expect(topic.locator(".kf-consumers tbody tr")).toHaveText(["ledgerempty011"]);
	await topic.getByRole("tab", { name: "Partitions" }).click();
	await topic.getByLabel("New number of partitions").fill("3");
	await topic.getByRole("button", { name: "Add partitions" }).click();
	await topic.getByRole("button", { name: "It cannot be undone. Add?" }).click();
	await expect(topic.locator(".x-toolbar")).toContainText("3 partitions");

	await pane.locator('.kf-view[data-view="connect"]').click();
	const connect = editorFrame(page, "Shop · Connect");
	await expect(connect.locator(".kf-connector")).toHaveText(["orders-sinksinkrunning1/2 runningJdbcSinkConnectorconnect-1:8083"]);
	await connect.locator(".kf-connector").click();
	await expect(connect.locator(".kf-trace")).toContainText("The database is not there");
	await expectFitsSidePanel(connect, "Kafka Connect");
	await connect.getByRole("button", { name: "Restart task 1" }).click();
	await expect(connect.locator(".kf-connector")).toContainText("2/2 running");
	await connect.getByRole("button", { name: "Pause" }).click();
	await expect(connect.locator(".kf-connector")).toContainText("paused");
	await connect.getByRole("button", { name: "Resume" }).click();
	await expect(connect.locator(".kf-connector")).toContainText("running");
	await connect.getByRole("button", { name: "New connector" }).click();
	await connect.getByLabel("Connector name").fill("mirror");
	await connect.getByLabel("Plugin").selectOption("org.apache.kafka.connect.mirror.MirrorSourceConnector");
	await connect.locator(".kf-writer").getByRole("button", { name: "Validate" }).click();
	await expect(connect.locator(".kf-problems")).toContainText("topics: Must configure one of topics or topics.regex");
	await connect.getByRole("button", { name: "Create", exact: true }).click();
	await expect(connect.locator(".kf-connector")).toHaveCount(2);
	await expect(connect.locator(".kf-connector-detail")).toContainText("MirrorSourceConnector");

	await pane.locator('.kf-view[data-view="ksql"]').click();
	const ksql = editorFrame(page, "Shop · ksqlDB");
	await expect(ksql.locator(".kf-ksql-item")).toHaveText(["PAGEVIEWSpageviews"]);
	await ksql.getByRole("button", { name: "Run" }).click();
	await expect(ksql.locator(".kf-ksql-result tbody tr")).toHaveCount(1);
	await ksql.locator(".kf-ksql-item").click();
	await expect(ksql.getByLabel("Statement")).toHaveValue("SELECT * FROM PAGEVIEWS EMIT CHANGES LIMIT 20;");
	await ksql.getByLabel("Statement").fill("SELECT * FROM PAGEVIEWS EMIT CHANGES;");
	await ksql.getByLabel("Statement").press("Control+Enter");
	await expect(ksql.locator(".kf-ksql-result thead th")).toHaveText(["PAGE", "USERID", "VIEWS"]);
	await expect(ksql.locator(".kf-ksql-result tbody tr")).toHaveText(["/homeada3", "/cartlinus1"]);
	await expect(ksql.locator(".kf-ksql-rows")).toContainText("LIMIT 100 was added");
	await expectFitsSidePanel(ksql, "Kafka ksqlDB");
	await ksql.getByLabel("Statement").fill("CREATE STREAM orders (id STRING) WITH (kafka_topic='orders', value_format='JSON');");
	await ksql.getByRole("button", { name: "Run" }).click();
	await expect(ksql.locator(".kf-ksql-entities")).toHaveText("Stream created");
	await expect(ksql.locator(".kf-ksql-item")).toHaveCount(2);
	await ksql.getByLabel("Statement").fill("SELEKT 1;");
	await ksql.getByRole("button", { name: "Run" }).click();
	await expect(ksql.locator(".k-notice.error")).toContainText("Syntax Error");

	const assistant = await showAssistant(page);
	await assistant.locator(".assistant-input").fill("cluster'a bak");
	await assistant.locator(".assistant-input").press("Enter");
	await expect(assistant.locator(".assistant-assistant").last().locator(".assistant-markdown")).toContainText("Bakıldı.", { timeout: 60_000 });
	const [call] = await claude.calls();
	const [overview, subjects, subject, connectors, query, consumed] = call?.tools ?? [];
	expect(overview?.text).toMatch(/^Shop: cluster kalemTestCluster00000A, controller 1, 1 topics, \d+ partitions, 0 under-replicated, 0 offline, \d+ groups\nbroker 1 127\.0\.0\.1:\d+ \(controller\): leads \d+, \d+ replicas/);
	expect(subjects?.text).toBe("Global compatibility BACKWARD\npayments-value: id 2, AVRO, version 2, FULL");
	expect(subject?.text).toContain("payments-value: versions 1, 2, compatibility FULL\nversion 1, id 1, AVRO:");
	expect(connectors?.text).toBe("mirror (source): RUNNING, 1/1 tasks running, org.apache.kafka.connect.mirror.MirrorSourceConnector\norders-sink (sink): RUNNING, 2/2 tasks running, io.confluent.connect.jdbc.JdbcSinkConnector");
	expect(query?.text).toBe("PAGE | USERID | VIEWS\n/home | ada | 3\n/cart | linus | 1");
	expect(consumed?.text).toMatch(/^\[p0 @0 \S+\] key=null\n\{"id":"p-1","amount":12\.5,"note":"ilk ödeme","currency":"TRY"\}$/);
	expect(errors).toEqual([]);
});
