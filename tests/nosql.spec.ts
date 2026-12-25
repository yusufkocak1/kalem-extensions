import { type FrameLocator, type Page, expect } from "@playwright/test";
import { COUCHBASE_PASSWORD, COUCHBASE_USER, fakeCouchbase } from "./fake-couchbase.js";
import { fakeClaude } from "./fake-claude.js";
import { Long, fakeMongo, oid } from "./fake-mongo.js";
import { editorFrame, installExtension, openPane, showAssistant } from "./install.js";
import { launch, tempDir } from "./launch.js";
import { centralJars, fakeMaven } from "./maven.js";
import { PANE, expectFitsSidePanel } from "./narrow.js";
import { cleanup, test } from "./test.js";

const MONGO_LIBRARIES = [
	"org.mongodb:mongodb-driver-sync:5.15.0",
	"org.mongodb:mongodb-driver-core:5.15.0",
	"org.mongodb:bson:5.15.0",
	"org.mongodb:bson-record-codec:5.15.0",
	"org.slf4j:slf4j-api:1.7.36",
	"org.slf4j:slf4j-nop:1.7.36",
];

function shop() {
	return {
		shop: {
			orders: [
				{ _id: oid(1), number: "ORD-1", status: "NEW", total: 120.5, customerNo: new Long(9007199254740993n), items: new Long(5n), customer: { name: "Ayşe" }, createdAt: new Date("2026-11-20T10:00:00Z") },
				{ _id: oid(2), number: "ORD-2", status: "PAID", total: 89, customer: { name: "Mehmet" }, createdAt: new Date("2026-11-21T10:00:00Z") },
				{ _id: oid(3), number: "ORD-3", status: "NEW", total: 15, customer: { name: "Zeynep" }, createdAt: new Date("2026-11-22T10:00:00Z") },
			],
			customers: [{ _id: oid(9), name: "Ayşe" }],
		},
		analytics: { events: [{ _id: oid(20), kind: "view" }] },
	};
}

function travel() {
	return {
		"travel-sample": {
			_default: { _default: {} },
			inventory: {
				airline: {
					airline_10: { type: "airline", name: "40-Mile Air", country: "United States" },
					airline_137: { type: "airline", name: "Air France", country: "France" },
					airline_1191: { type: "airline", name: "Air Austral", country: "France" },
				},
				hotel: {},
			},
		},
	};
}

async function start(page: Page, app: Parameters<typeof installExtension>[0], settings: Record<string, string> = {}) {
	await page.setViewportSize({ width: 1500, height: 950 });
	await installExtension(app, page, "nosql", { permissions: ["Run programs on this computer"], settings });
	return openPane(page, "nosql", "nosql", "NoSQL");
}

async function mongoConnection(pane: FrameLocator, uri: string, name = "Local Mongo") {
	await pane.getByRole("button", { name: "New connection" }).last().click();
	await pane.getByLabel("Connection name").fill(name);
	await pane.getByLabel("Connection string").fill(uri);
}

async function couchbaseConnection(pane: FrameLocator, port: number, { name = "Couchbase dev", readOnly = false } = {}) {
	await pane.getByRole("button", { name: "New connection" }).last().click();
	await pane.getByLabel("Database", { exact: true }).selectOption("couchbase");
	await pane.getByLabel("Connection name").fill(name);
	await pane.getByLabel("Host").fill("127.0.0.1");
	await pane.getByLabel("Management port").fill(String(port));
	await pane.getByLabel("Query port").fill(String(port));
	await pane.getByLabel("User").fill(COUCHBASE_USER);
	await pane.getByLabel("Password", { exact: true }).fill(COUCHBASE_PASSWORD);
	if (readOnly) await pane.getByText("Read-only: nothing is inserted").click();
}

async function mongoSetUp() {
	test.setTimeout(180_000);
	const jars = await centralJars(MONGO_LIBRARIES);
	test.skip(jars === null, "Maven Central cannot be reached for the MongoDB driver.");
	const maven = await fakeMaven(jars as Map<string, string>);
	cleanup.push(maven.close);
	const mongo = await fakeMongo(shop());
	cleanup.push(mongo.close);
	return { maven, mongo };
}

test("MongoDB: the driver is fetched, databases and collections are browsed, documents found, inserted, edited and deleted, aggregated and indexed", async () => {
	const { maven, mongo } = await mongoSetUp();
	const { app, page, errors } = await launch();
	const pane = await start(page, app, { "Maven repository": maven.url });

	await mongoConnection(pane, mongo.uri);
	await expectFitsSidePanel(pane, "MongoDB form", PANE);
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result")).toHaveText("Connected: MongoDB 7.0.12", { timeout: 120_000 });
	await pane.getByRole("button", { name: "Save", exact: true }).click();

	await pane.locator(".ns-connection").click();
	await expect(pane.locator(".ns-connection")).toHaveAttribute("data-connected", "true");
	await expect(pane.locator(".ns-database")).toHaveText([/analytics/, /shop/]);
	await pane.locator('.ns-database[data-database="shop"]').click();
	await expect(pane.locator(".ns-collection")).toHaveText([/customers/, /orders/]);
	await pane.locator('.ns-collection[data-collection="orders"]').click();

	const tab = editorFrame(page, "orders");
	const cards = tab.locator(".ns-doc");
	await expect(cards).toHaveCount(3);
	await expect(tab.locator(".ns-head")).toContainText("3 documents");
	await expect(cards.first().locator(".ns-doc-id")).toHaveText("000000000000000000000001");
	await expect(cards.first().locator(".ns-json")).toContainText('ObjectId("000000000000000000000001")');
	await expect(cards.first().locator(".ns-json")).toContainText('ISODate("2026-11-20T10:00:00Z")');
	await expect(cards.first().locator(".ns-json")).toContainText('"name": "Ayşe"');

	await tab.getByLabel("Filter", { exact: true }).fill('{ "status": "NEW" }');
	await tab.getByLabel("Filter", { exact: true }).press("Enter");
	await expect(cards).toHaveCount(2);
	await expect(tab.locator(".ns-count")).toHaveText("1–2 of 2");
	await tab.getByLabel("Sort").fill('{ "total": 1 }');
	await tab.getByRole("button", { name: "Find" }).click();
	await expect(cards.first().locator(".ns-doc-id")).toHaveText("000000000000000000000003");
	await tab.getByRole("button", { name: "Table" }).click();
	await expect(tab.locator(".ns-table thead")).toContainText("number");
	await expect(tab.locator(".ns-table tbody tr").first()).toContainText("ORD-3");
	await tab.getByRole("button", { name: "Documents", exact: true }).last().click();

	await tab.getByRole("button", { name: "Insert a document" }).click();
	await tab.getByLabel("Document", { exact: true }).fill('{ "number": "ORD-4", "status": "NEW", "total": 42, "createdAt": ISODate("2026-12-01T00:00:00Z") }');
	await tab.getByRole("button", { name: "Insert", exact: true }).click();
	await expect(tab.locator(".ns-notice")).toContainText("Inserted");
	await expect(cards).toHaveCount(3);
	const inserted = mongo.databases.shop.orders.find((each) => each.number === "ORD-4");
	expect(inserted?.createdAt).toEqual(new Date("2026-12-01T00:00:00Z"));

	await tab.getByLabel("Sort").fill("");
	await tab.getByLabel("Filter", { exact: true }).fill("");
	await expect(cards.filter({ hasText: "ORD-1" }).locator(".ns-json")).toContainText('"customerNo": 9007199254740993');
	// The list shows one field of it, the edited document is the whole one.
	await tab.getByLabel("Projection").fill('{ "status": 1 }');
	const first = tab.locator('.ns-doc[data-id="000000000000000000000001"]');
	// Edit is pressed before the search answers: what is saved is the document that was opened, wherever the new list has it.
	await tab.locator("body").evaluate((body) => {
		([...body.querySelectorAll("button")].find((each) => each.textContent?.trim() === "Find") as HTMLElement).click();
		(body.querySelector('.ns-doc[data-id="000000000000000000000001"] button[aria-label="Edit"]') as HTMLElement).click();
	});
	await expect(first.locator(".ns-json")).toBeVisible();
	await expect(cards).toHaveCount(4);
	await expect(first.locator(".ns-json")).not.toContainText("ORD-1");
	const editor = tab.getByLabel("Document", { exact: true });
	await editor.fill((await editor.inputValue()).replace('"NEW"', '"SHIPPED"'));
	await tab.getByRole("button", { name: "Save" }).click();
	await expect(tab.locator(".ns-error")).toHaveCount(0);
	await expect(tab.locator(".ns-notice")).toHaveText("Saved.");
	expect(mongo.databases.shop.orders.find((each) => each.number === "ORD-1")?.status).toBe("SHIPPED");
	expect(mongo.databases.shop.orders.find((each) => each.number === "ORD-1")).toEqual({
		...shop().shop.orders[0],
		status: "SHIPPED",
	});

	// The list is read again after a save; a click before that is lost with the old rows.
	await expect(first.locator(".ns-json")).toContainText("SHIPPED");
	await tab.getByLabel("Projection").fill("");
	await tab.getByRole("button", { name: "Find" }).click();
	const fourth = tab.locator(".ns-doc", { hasText: "ORD-4" });
	await fourth.getByRole("button", { name: "Delete" }).click();
	await fourth.getByRole("button", { name: "Delete?" }).click();
	await expect(tab.locator(".ns-notice")).toHaveText("Deleted.");
	expect(mongo.databases.shop.orders).toHaveLength(3);

	await tab.locator('[data-tab="aggregate"]').click();
	await tab.getByRole("button", { name: "Run" }).click();
	await expect(tab.locator(".ns-count")).toHaveText("3 results");
	await expect(tab.locator(".ns-doc").first().locator(".ns-json")).toContainText('"count": 1');

	await tab.locator('[data-tab="indexes"]').click();
	await expect(tab.locator('tr[data-index="_id_"]')).toBeVisible();
	await tab.getByLabel("Index keys").fill('{ "status": 1, "createdAt": -1 }');
	await tab.getByRole("button", { name: "Create index" }).click();
	await expect(tab.locator(".ns-notice")).toHaveText("Index status_1_createdAt_-1 created.");
	await tab.locator('tr[data-index="status_1_createdAt_-1"]').getByRole("button", { name: "Drop" }).click();
	await tab.locator('tr[data-index="status_1_createdAt_-1"]').getByRole("button", { name: "Drop?" }).click();
	await expect(tab.locator('tr[data-index="status_1_createdAt_-1"]')).toHaveCount(0);
	expect(errors).toEqual([]);
});

test("Couchbase: buckets, scopes and collections; a primary index when listing needs one; documents read by key and condition, written and deleted; SQL++ in a console", async () => {
	const couchbase = await fakeCouchbase(travel());
	cleanup.push(couchbase.close);
	const { app, page, errors } = await launch();
	const pane = await start(page, app);

	await couchbaseConnection(pane, couchbase.port);
	await expectFitsSidePanel(pane, "Couchbase form", PANE);
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result")).toHaveText("Connected: Couchbase 7.6.2 Enterprise");
	await pane.getByLabel("Password", { exact: true }).fill("wrong");
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result")).toHaveText("Couchbase refused the user name or password.");
	await pane.getByLabel("Password", { exact: true }).fill(COUCHBASE_PASSWORD);
	await pane.getByRole("button", { name: "Save", exact: true }).click();

	await pane.locator(".ns-connection").click();
	await expect(pane.locator('.ns-bucket[data-bucket="travel-sample"]')).toContainText("3 items");
	await pane.locator('.ns-bucket[data-bucket="travel-sample"]').click();
	await expect(pane.locator(".ns-scope")).toHaveText([/_default/, /inventory/]);
	await pane.locator('.ns-collection[data-scope="inventory"][data-collection="airline"]').click();

	const tab = editorFrame(page, "airline");
	await expect(tab.locator(".ns-error")).toContainText("No index available on keyspace");
	await tab.getByRole("button", { name: "Create a primary index" }).click();
	await expect(tab.locator(".ns-doc")).toHaveCount(3);
	expect(couchbase.primary.has("travel-sample.inventory.airline")).toBe(true);
	await expect(tab.locator(".ns-doc-id")).toHaveText(["airline_10", "airline_1191", "airline_137"]);

	await tab.getByLabel("Condition").fill('d.country = "France"');
	await tab.getByRole("button", { name: "Load", exact: true }).click();
	await expect(tab.locator(".ns-doc")).toHaveCount(2);
	await tab.getByLabel("Condition").fill("");
	await tab.getByLabel("Document key").fill("airline_10");
	await tab.getByLabel("Document key").press("Enter");
	await expect(tab.locator(".ns-doc")).toHaveCount(1);
	await expect(tab.locator(".ns-json")).toContainText('"name": "40-Mile Air"');
	await tab.getByLabel("Document key").fill("");

	await tab.getByRole("button", { name: "New document" }).click();
	await tab.getByLabel("Key", { exact: true }).fill("airline_999");
	await tab.getByLabel("Document", { exact: true }).fill('{ "type": "airline", "name": "Kalem Air", "country": "Türkiye", "code": 9007199254740993 }');
	await tab.getByRole("button", { name: "Save" }).click();
	await expect(tab.locator(".ns-notice")).toHaveText("Saved airline_999.");
	expect(JSON.stringify(couchbase.buckets["travel-sample"].inventory.airline.airline_999)).toBe('{"type":"airline","name":"Kalem Air","country":"Türkiye","code":9007199254740993}');
	const added = tab.locator('.ns-doc[data-id="airline_999"]');
	await expect(added).toContainText("9007199254740993");
	await added.getByRole("button", { name: "Delete" }).click();
	await added.getByRole("button", { name: "Delete?" }).click();
	await expect(tab.locator(".ns-notice")).toHaveText("Deleted airline_999.");
	expect(couchbase.buckets["travel-sample"].inventory.airline.airline_999).toBeUndefined();

	await tab.locator('[data-tab="query"]').click();
	await expect(tab.locator(".ns-notice")).toHaveCount(0);
	await expect(tab.getByLabel("Statement")).toHaveValue("SELECT META(d).id, d.*\nFROM `travel-sample`.`inventory`.`airline` AS d\nLIMIT 20;");
	await tab.getByRole("button", { name: "Run" }).click();
	await expect(tab.locator(".ns-table tbody tr")).toHaveCount(3);
	await expect(tab.locator(".ns-table thead")).toContainText("country");
	await tab.getByLabel("Statement").fill("SELECT d.country, COUNT(*) AS n FROM `travel-sample`.`inventory`.`airline` AS d GROUP BY d.country ORDER BY n DESC");
	await tab.getByLabel("Statement").press("Control+Enter");
	await expect(tab.locator(".ns-table tbody tr").first()).toContainText("France");
	await expect(tab.locator(".ns-count")).toContainText("2 rows · 1.2ms");

	await tab.locator('[data-tab="indexes"]').click();
	await expect(tab.locator('tr[data-index="#primary"]')).toContainText("(primary)");
	expect(errors).toEqual([]);
});

test("a read-only Couchbase connection writes nothing, and the assistant reads the structure and queries both MongoDB and Couchbase", async () => {
	const { maven, mongo } = await mongoSetUp();
	const couchbase = await fakeCouchbase(travel());
	cleanup.push(couchbase.close);
	couchbase.primary.add("travel-sample.inventory.airline");
	const claude = await fakeClaude(await tempDir("nosql-agent"), "Fransa'da iki havayolu var.", [
		{ name: "nosql_connections", input: {} },
		{ name: "nosql_structure", input: { connection: "Local Mongo" } },
		{ name: "mongo_find", input: { connection: "Local Mongo", database: "shop", collection: "orders", filter: '{ "status": "NEW" }', projection: '{ "number": 1 }' } },
		{ name: "mongo_aggregate", input: { connection: "Local Mongo", database: "shop", collection: "orders", pipeline: '[{ "$group": { "_id": "$status", "total": { "$sum": "$total" } } }]' } },
		{ name: "mongo_aggregate", input: { connection: "Local Mongo", database: "shop", collection: "orders", pipeline: '[{ "$out": "copy" }]' } },
		{ name: "nosql_structure", input: { connection: "Prod CB", database: "travel-sample" } },
		{ name: "couchbase_query", input: { connection: "Prod CB", statement: 'SELECT META(d).id AS id, d AS doc FROM `travel-sample`.`inventory`.`airline` AS d WHERE d.country = "France" ORDER BY META(d).id LIMIT 10 OFFSET 0' } },
		{ name: "couchbase_query", input: { connection: "Prod CB", statement: "DELETE FROM `travel-sample`.`inventory`.`airline` USE KEYS $1" } },
	]);
	const { app, page } = await launch({ settings: { assistant: true }, env: { KALEM_CLAUDE: claude.path } });
	const pane = await start(page, app, { "Maven repository": maven.url });
	await mongoConnection(pane, mongo.uri);
	await pane.getByRole("button", { name: "Save", exact: true }).click();
	await couchbaseConnection(pane, couchbase.port, { name: "Prod CB", readOnly: true });
	await pane.getByText("Save the password").click();
	await pane.getByRole("button", { name: "Save", exact: true }).click();

	const prod = pane.locator('.ns-connection:has-text("Prod CB")');
	await expect(prod.locator(".k-badge")).toHaveText("read-only");
	await prod.click();
	await pane.locator('.ns-bucket[data-bucket="travel-sample"]').click();
	await pane.locator('.ns-collection[data-scope="inventory"][data-collection="airline"]').click();
	const tab = editorFrame(page, "airline");
	await expect(tab.locator(".ns-doc")).toHaveCount(3);
	await expect(tab.getByRole("button", { name: "New document" })).toHaveCount(0);
	await expect(tab.locator(".ns-doc").first().getByRole("button", { name: "Edit" })).toHaveCount(0);
	await tab.locator('[data-tab="query"]').click();
	await tab.getByLabel("Statement").fill('UPSERT INTO `travel-sample`.`inventory`.`airline` (KEY, VALUE) VALUES ("x", {})');
	await tab.getByRole("button", { name: "Run" }).click();
	await expect(tab.locator(".ns-error")).toHaveText("Prod CB is read-only: nothing can be changed through it.");

	const assistant = await showAssistant(page);
	await assistant.locator(".assistant-input").fill("Fransa'da kaç havayolu var?");
	await assistant.locator(".assistant-input").press("Enter");
	await expect(assistant.locator(".assistant-assistant").last().locator(".assistant-markdown")).toContainText("Fransa'da iki havayolu var.", { timeout: 150_000 });
	const [call] = await claude.calls();
	const [connections, databases, find, grouped, refusedOut, scopes, query, refusedDelete] = call?.tools ?? [];
	expect(connections?.text).toContain(`- Local Mongo (MongoDB): ${mongo.uri}, not connected`);
	expect(connections?.text).toContain("- Prod CB (Couchbase): 127.0.0.1, user Administrator, read-only, connected (version 7.6.2)");
	expect(databases?.text).toBe("- analytics\n- shop");
	expect(find?.text).toContain("2 documents match; 2 shown:");
	expect(find?.text).toContain('{"_id": {"$oid": "000000000000000000000001"}, "number": "ORD-1"}');
	expect(grouped?.text).toContain('{"_id": "NEW", "total": 135.5}');
	expect(refusedOut?.text).toContain("$out and $merge write data");
	expect(scopes?.text).toBe("- _default: _default\n- inventory: airline, hotel");
	expect(query?.text).toContain("2 rows (1.2ms):");
	expect(query?.text).toContain('"name":"Air Austral"');
	expect(refusedDelete?.text).toContain("Only statements that read run for the assistant");
	expect(couchbase.statements.filter((each) => !each.readonly).map((each) => each.statement)).toEqual([]);
});
