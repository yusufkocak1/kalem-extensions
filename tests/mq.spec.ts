import { type FrameLocator, expect } from "@playwright/test";
// @ts-expect-error: the extension is plain JavaScript
import { broker } from "../extensions/mq/brokers.js";
import { fakeClaude } from "./fake-claude.js";
import { fakeMq } from "./fake-mq.js";
import { editorFrame, installExtension, openPane, showAssistant } from "./install.js";
import { launch, tempDir } from "./launch.js";
import { PANE, expectFitsSidePanel } from "./narrow.js";
import { cleanup, test } from "./test.js";

async function newConnection(pane: FrameLocator, { name, kind, url, broker = "", user, password, save = true, readOnly = false }: { name: string; kind: string; url: string; broker?: string; user: string; password: string; save?: boolean; readOnly?: boolean }) {
	await pane.getByRole("button", { name: "New connection" }).last().click();
	await pane.getByLabel("Connection name").fill(name);
	await pane.getByLabel("Broker", { exact: true }).selectOption(kind);
	await pane.getByLabel("Address").fill(url);
	if (broker) await pane.getByLabel("Queue manager").fill(broker);
	await pane.getByLabel("User", { exact: true }).fill(user);
	await pane.getByLabel("Password", { exact: true }).fill(password);
	if (save) await pane.getByText("Save the password").click();
	if (readOnly) await pane.getByText("Read-only: messages").click();
}

test("the MQ extension shows RabbitMQ queues, their messages, sends one, replays a dead-letter queue and purges", async () => {
	const mq = await fakeMq();
	cleanup.push(mq.close);
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	await installExtension(app, page, "mq", { permissions: ["any address"] });
	const pane = await openPane(page, "mq", "brokers", "Message Queues");
	await expect(pane.locator(".k-empty")).toContainText("Connect to a message broker");
	await newConnection(pane, { name: "Rabbit", kind: "rabbitmq", url: `${mq.url}/rabbit`, user: "guest", password: "nope" });
	await expectFitsSidePanel(pane, "MQ form", PANE);
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result")).toContainText("401: the user or password was not accepted.");
	await pane.getByLabel("Password", { exact: true }).fill("guest");
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result")).toContainText("Connected: RabbitMQ 3.13.7, rabbit@local, 2 queues");
	await pane.getByRole("button", { name: "Save", exact: true }).click();

	await pane.locator(".mq-connection").click();
	await expect(pane.locator(".mq-queue")).toHaveText(["orders2", "orders.dlq1no consumer"]);
	await expectFitsSidePanel(pane, "MQ queues");
	await pane.locator('.mq-queue[data-queue="orders"]').click();
	const orders = editorFrame(page, "orders");
	await expect(orders.locator(".mq-message")).toHaveCount(2);
	await expect(orders.locator(".k-notice.warn")).toContainText("RabbitMQ has no browsing");
	await orders.locator(".mq-message").first().click();
	await expect(orders.locator(".mq-body")).toHaveText('{\n  "order": 1,\n  "total": 42\n}');
	await expect(orders.locator(".mq-detail")).toContainText("source");
	await expectFitsSidePanel(orders, "MQ messages");
	await orders.getByLabel("Filter by body or header").fill('"total":7');
	await expect(orders.locator(".mq-message")).toHaveCount(1);
	await orders.getByLabel("Filter by body or header").fill("");

	await orders.getByRole("button", { name: "Send a message" }).click();
	await orders.getByLabel("Message", { exact: true }).fill('{"order":3}');
	await orders.getByLabel("Headers, one name=value per line").fill("tenant=tr");
	await expectFitsSidePanel(orders, "MQ send");
	await orders.getByRole("button", { name: "Send", exact: true }).click();
	await expect(orders.locator(".k-badge.ok")).toHaveText("Sent");
	await expect(orders.locator(".mq-message")).toHaveCount(3);
	expect(mq.queue("rabbit", "orders")?.at(-1)?.headers).toEqual({ tenant: "tr" });

	await pane.locator('.mq-queue[data-queue="orders.dlq"]').click();
	const dlq = editorFrame(page, "orders.dlq");
	await dlq.getByRole("button", { name: "Move…" }).click();
	await dlq.getByLabel("Move to the queue").fill("orders");
	await expectFitsSidePanel(dlq, "MQ move");
	await dlq.getByRole("button", { name: "Move all" }).click();
	expect(mq.queue("rabbit", "orders")).toHaveLength(3);
	await dlq.getByRole("button", { name: "Move every message?" }).click();
	await expect(dlq.locator(".k-badge.ok")).toHaveText("Moved 1 message to orders");
	await expect(dlq.locator(".x-empty-small")).toHaveText("The queue is empty.");
	expect(mq.queue("rabbit", "orders")).toHaveLength(4);
	await expect(pane.locator(".mq-queue")).toHaveText(["orders4", "orders.dlq0no consumer"]);

	await page.locator(".doc-tab", { hasText: "orders" }).first().click();
	await orders.getByRole("button", { name: "Purge the queue" }).click();
	await orders.getByRole("button", { name: "Delete every message?" }).click();
	await expect(orders.locator(".x-empty-small")).toHaveText("The queue is empty.");
	expect(mq.queue("rabbit", "orders")).toHaveLength(0);
	expect(errors).toEqual([]);
});

test("the MQ extension works the same with ActiveMQ Classic, ActiveMQ Artemis and IBM MQ", async () => {
	const mq = await fakeMq();
	cleanup.push(mq.close);
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	await installExtension(app, page, "mq");
	const pane = await openPane(page, "mq", "brokers", "Message Queues");

	await newConnection(pane, { name: "AMQ", kind: "activemq", url: `${mq.url}/amq`, user: "admin", password: "admin" });
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result")).toContainText("Connected: ActiveMQ Classic 6.1.4, localhost, 2 queues");
	await pane.getByRole("button", { name: "Save", exact: true }).click();
	await pane.locator(".mq-connection", { hasText: "AMQ" }).click();
	await pane.locator('.mq-queue[data-queue="invoices"]').click();
	const invoices = editorFrame(page, "invoices");
	await expect(invoices.locator(".mq-message")).toHaveCount(2);
	await invoices.locator(".mq-message").first().click();
	await invoices.getByRole("button", { name: "Delete the message" }).click();
	await invoices.getByRole("button", { name: "Delete?" }).click();
	await expect(invoices.locator(".mq-message")).toHaveText([/invoice id='2'/]);
	await invoices.locator(".mq-message").first().click();
	await invoices.getByRole("button", { name: "Move…" }).click();
	await invoices.getByLabel("Move to the queue").fill("invoices.DLQ");
	await invoices.getByRole("button", { name: "Move the selected one" }).click();
	await expect(invoices.locator(".x-empty-small")).toHaveText("The queue is empty.");
	expect(mq.queue("amq", "invoices.DLQ")?.map((each) => each.body)).toEqual(["<invoice id='2'/>"]);
	await invoices.getByRole("button", { name: "Send a message" }).click();
	await invoices.getByLabel("Message", { exact: true }).fill("<invoice id='3'/>");
	await invoices.getByLabel("Headers, one name=value per line").fill("JMSXGroupID=g1");
	await invoices.getByRole("button", { name: "Send", exact: true }).click();
	await expect(invoices.locator(".mq-message")).toHaveCount(1);
	expect(mq.queue("amq", "invoices")?.[0].headers).toEqual({ JMSXGroupID: "g1" });

	await newConnection(pane, { name: "Artemis", kind: "artemis", url: `${mq.url}/artemis`, user: "admin", password: "admin" });
	await pane.getByRole("button", { name: "Save", exact: true }).click();
	await pane.locator(".mq-connection", { hasText: "Artemis" }).click();
	await expect(pane.locator(".mq-connection", { hasText: "Artemis" })).toContainText("ActiveMQ Artemis 2.38.0");
	await pane.locator('.mq-queue[data-queue="payments"]').click();
	const payments = editorFrame(page, "payments");
	await expect(payments.locator(".mq-message")).toHaveText([/payment/]);
	await payments.getByRole("button", { name: "Send a message" }).click();
	await payments.getByLabel("Message", { exact: true }).fill('{"payment":10}');
	await payments.getByRole("button", { name: "Send", exact: true }).click();
	await expect(payments.locator(".mq-message")).toHaveCount(2);

	await newConnection(pane, { name: "IBM", kind: "ibmmq", url: `${mq.url}/ibm`, broker: "QM1", user: "mqadmin", password: "passw0rd" });
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result")).toContainText("Connected: IBM MQ 9.4.1.0, QM1 (running), 1 queue");
	await pane.getByRole("button", { name: "Save", exact: true }).click();
	await pane.locator(".mq-connection", { hasText: "IBM" }).click();
	await pane.locator('.mq-queue[data-queue="DEV.QUEUE.1"]').click();
	const dev = editorFrame(page, "DEV.QUEUE.1");
	await expect(dev.locator(".mq-message")).toHaveText([/hello from MQ/]);
	await dev.getByRole("button", { name: "Send a message" }).click();
	await dev.getByLabel("Message", { exact: true }).fill("merhaba");
	await dev.getByRole("button", { name: "Send", exact: true }).click();
	await expect(dev.locator(".mq-message")).toHaveCount(2);
	await dev.getByRole("button", { name: "Purge the queue" }).click();
	await dev.getByRole("button", { name: "Delete every message?" }).click();
	await expect(dev.locator(".x-empty-small")).toHaveText("The queue is empty.");
	expect(mq.requests).toContain("POST /ibm/ibmmq/rest/v2/admin/action/qmgr/QM1/mqsc");
	expect(errors).toEqual([]);
});

test("a read-only broker connection sends nothing, and the assistant lists queues and looks at messages", async () => {
	test.skip(process.platform === "win32", "The stand-in CLI is a Unix script.");
	const mq = await fakeMq();
	cleanup.push(mq.close);
	const claude = await fakeClaude(await tempDir("mq-agent"), "Kuyruklar okundu.", [
		{ name: "mq_queues", input: {} },
		{ name: "mq_browse", input: { queue: "orders", contains: "42" } },
		{ name: "mq_send", input: { queue: "orders", body: "x" } },
	]);
	const { app, page } = await launch({ settings: { assistant: true }, env: { KALEM_CLAUDE: claude.path } });
	await page.setViewportSize({ width: 1500, height: 950 });
	await installExtension(app, page, "mq");
	const pane = await openPane(page, "mq", "brokers", "Message Queues");
	await newConnection(pane, { name: "Prod", kind: "rabbitmq", url: `${mq.url}/rabbit`, user: "guest", password: "guest", readOnly: true });
	await pane.getByRole("button", { name: "Save", exact: true }).click();
	await pane.locator(".mq-connection").click();
	await pane.locator('.mq-queue[data-queue="orders"]').click();
	const orders = editorFrame(page, "orders");
	await expect(orders.locator(".mq-message")).toHaveCount(2);
	await expect(orders.getByRole("button", { name: "Send a message" })).toHaveCount(0);
	await expect(orders.getByRole("button", { name: "Purge the queue" })).toHaveCount(0);

	const assistant = await showAssistant(page);
	await assistant.locator(".assistant-input").fill("Kuyruklara bak");
	await assistant.locator(".assistant-input").press("Enter");
	const card = assistant.locator(".assistant-approval").last();
	await expect(card).toContainText("Message Queues: run mq_send?");
	await card.getByRole("button", { name: "Allow" }).click();
	await expect(assistant.locator(".assistant-assistant").last().locator(".assistant-markdown")).toContainText("Kuyruklar okundu.", { timeout: 40_000 });
	const [call] = await claude.calls();
	const [queues, browse, send] = call?.tools ?? [];
	expect(queues?.text).toBe("Prod: RabbitMQ 3.13.7, read-only\norders: 2 messages, 1 consumers\norders.dlq: 1 messages, 0 consumers");
	expect(browse?.text).toMatch(/^\[ID:1\] \{.*"source":"shop".*\}\n\{"order":1,"total":42\}$/);
	expect(send?.text).toContain("Prod is read-only.");
	expect(mq.queue("rabbit", "orders")).toHaveLength(2);
});

for (const quorum of [false, true])
	test(`moving a RabbitMQ ${quorum ? "quorum" : "classic"} queue loses no message, whatever fails`, async () => {
		const mq = await fakeMq({ quorum });
		cleanup.push(mq.close);
		const kalem = {
			http: {
				fetch: async (url: string, options: RequestInit) => {
					const response = await fetch(url, options);
					return { status: response.status, ok: response.ok, body: await response.text(), headers: {} };
				},
			},
		};
		const rabbit = broker(kalem, { kind: "rabbitmq", url: `${mq.url}/rabbit`, user: "guest" }, "guest");
		const source = (await rabbit.queues()).find((each: { name: string }) => each.name === "orders");
		const target = mq.queue("rabbit", "orders.dlq") ?? [];
		target.splice(0);
		for (let index = 3; index <= 250; index++) await rabbit.send(source, { body: `m${index}`, headers: {} });
		const bodies = () => [...(mq.queue("rabbit", "orders") ?? []), ...target].map((each) => each.body).sort();
		const before = bodies();
		expect(before).toHaveLength(250);

		await expect(rabbit.move(source, "nowhere", null, 1)).rejects.toThrow("Moved 0 of 250 messages; the rest are still in orders. The message was not routed");
		expect(bodies()).toEqual(before);

		mq.accept(120);
		if (quorum) await expect(rabbit.move(source, "orders.dlq", null, 1)).rejects.toThrow(/^Moved 120 of 250 messages\. 500: disk alarm This one could not be put back in orders: ./);
		else {
			await expect(rabbit.move(source, "orders.dlq", null, 1)).rejects.toThrow("Moved 120 of 250 messages; the rest are still in orders. 500: disk alarm");
			expect(bodies()).toEqual(before);
		}
		expect(target).toHaveLength(120);

		mq.accept(Number.POSITIVE_INFINITY);
		await rabbit.move(source, "orders.dlq", null, 1);
		expect(mq.queue("rabbit", "orders")).toHaveLength(0);
		expect(new Set(target.map((each) => each.body)).size).toBe(quorum ? 249 : 250);
		expect(target).toHaveLength(quorum ? 249 : 250);
	});
