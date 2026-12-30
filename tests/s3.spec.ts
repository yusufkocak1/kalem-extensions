import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { fakeClaude } from "./fake-claude.js";
import { fakeS3 } from "./fake-s3.js";
import { editorFrame, installExtension, openPane, showAssistant } from "./install.js";
import { launch, stubOpenDialog, tempDir } from "./launch.js";
import { PANE, expectFitsSidePanel } from "./narrow.js";
import { cleanup, test } from "./test.js";

async function newConnection(pane: import("@playwright/test").FrameLocator, s3: Awaited<ReturnType<typeof fakeS3>>, { name, secret, readOnly = false }: { name: string; secret: string; readOnly?: boolean }) {
	await pane.getByRole("button", { name: "New connection" }).last().click();
	await pane.getByLabel("Connection name").fill(name);
	await pane.getByLabel("Endpoint (empty for AWS)").fill(s3.url);
	await pane.getByLabel("Region").fill(s3.region);
	await pane.getByLabel("Access key").fill(s3.accessKey);
	await pane.getByLabel("Secret key", { exact: true }).fill(secret);
	if (readOnly) await pane.getByText("Read-only: uploads").click();
}

test("the S3 extension browses buckets like folders, edits text files, renames, uploads, downloads and deletes", async () => {
	const s3 = await fakeS3();
	cleanup.push(s3.close);
	const { app, page, errors } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	await installExtension(app, page, "s3", { permissions: ["Run programs on this computer"] });
	const pane = await openPane(page, "s3", "buckets", "S3");
	await expect(pane.locator(".k-empty")).toContainText("Connect to S3");

	await newConnection(pane, s3, { name: "Reports", secret: "wrong" });
	await expectFitsSidePanel(pane, "S3 form", PANE);
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result")).toContainText("SignatureDoesNotMatch", { timeout: 40_000 });
	await pane.getByLabel("Secret key", { exact: true }).fill(s3.secretKey);
	await pane.getByRole("button", { name: "Test" }).click();
	await expect(pane.locator(".x-test-result")).toContainText("Connected: 2 buckets");
	await pane.getByRole("button", { name: "Save", exact: true }).click();

	await pane.locator(".s3-connection").click();
	await expect(pane.locator(".s3-bucket")).toHaveText(["reports2026-01-01", "archive2026-01-01"]);
	await pane.locator('.s3-bucket[data-bucket="reports"]').click();
	const bucket = editorFrame(page, "reports");
	const rows = bucket.locator(".fb-entry");
	await expect(rows.locator(".fb-name")).toHaveText(["2026", "logo.bin", "readme.txt"]);
	await rows.filter({ hasText: "2026" }).dblclick();
	await expect(rows.locator(".fb-name")).toHaveText(["10", "11"]);
	await rows.filter({ hasText: "11" }).dblclick();
	await expect(bucket.locator(".fb-crumb")).toHaveText(["reports", "2026", "11"]);
	await expect(rows.locator(".fb-name")).toHaveText(["raw.csv", "summary.json"]);

	await rows.filter({ hasText: "summary.json" }).dblclick();
	const file = editorFrame(page, "summary.json");
	await expect(file.getByLabel("Contents")).toHaveValue('{"total":42,"ok":true}');
	await file.getByRole("button", { name: "Format JSON" }).click();
	await file.getByRole("button", { name: "Save", exact: true }).click();
	await expect(file.locator(".k-badge.ok")).toHaveText("Saved");
	expect(s3.object("reports", "2026/11/summary.json")?.body.toString()).toBe('{\n  "total": 42,\n  "ok": true\n}');
	await page.locator(".doc-tab", { hasText: "reports" }).click();

	await rows.filter({ hasText: "raw.csv" }).click();
	await bucket.getByRole("button", { name: "Rename" }).click();
	await bucket.getByLabel("New name").fill("data.csv");
	await bucket.getByLabel("New name").press("Enter");
	await expect(rows.locator(".fb-name")).toHaveText(["data.csv", "summary.json"]);
	expect(s3.object("reports", "2026/11/raw.csv")).toBeUndefined();

	await rows.filter({ hasText: "summary.json" }).click();
	await bucket.getByRole("button", { name: "Properties" }).click();
	await expect(bucket.locator(".fb-details")).toContainText("x-amz-meta-owner");
	await expect(bucket.locator(".fb-details")).toContainText("finance");
	await bucket.getByRole("button", { name: "Copy a link" }).click();
	await expect(bucket.locator(".fb-status")).toHaveText("A link valid for 7 days was copied");

	const downloads = await tempDir("s3-down");
	await stubOpenDialog(app, [downloads]);
	await bucket.getByRole("button", { name: "Download to…" }).click();
	await expect(bucket.locator(".fb-status")).toContainText("Downloaded 1 file to");
	expect(await readFile(join(downloads, "summary.json"), "utf8")).toContain('"total": 42');

	const local = join(await tempDir("s3-up"), "notes.md");
	await writeFile(local, "# Notes\n");
	await stubOpenDialog(app, [local]);
	await bucket.getByRole("button", { name: "Upload files…" }).click();
	await expect(rows.locator(".fb-name")).toHaveText(["data.csv", "notes.md", "summary.json"]);
	expect(s3.object("reports", "2026/11/notes.md")?.body.toString()).toBe("# Notes\n");

	await writeFile(local, "# Other notes\n");
	await bucket.getByRole("button", { name: "Upload files…" }).click();
	const question = bucket.getByRole("alertdialog");
	await expect(question).toContainText("notes.md is already here. Replace it?");
	expect(s3.object("reports", "2026/11/notes.md")?.body.toString()).toBe("# Notes\n");
	await question.getByRole("button", { name: "Replace" }).click();
	await expect.poll(() => s3.object("reports", "2026/11/notes.md")?.body.toString()).toBe("# Other notes\n");
	// The list is read again after the upload, with nothing chosen in it.
	await expect(bucket.locator(".fb-status")).toContainText("Uploaded notes.md");
	await rows.filter({ hasText: "notes.md" }).click();
	await bucket.getByRole("button", { name: "Rename" }).click();
	await bucket.getByLabel("New name").fill("data.csv");
	await bucket.getByLabel("New name").press("Enter");
	await expect(bucket.locator(".k-notice.error")).toContainText("data.csv is already here.");
	expect(s3.object("reports", "2026/11/data.csv")?.body.toString()).toContain("amount");

	await bucket.getByRole("button", { name: "New folder" }).click();
	expect((await bucket.locator(".fb-create").boundingBox())?.height).toBeLessThan(60);
	await bucket.getByLabel("Folder name").fill("drafts");
	await bucket.getByLabel("Folder name").press("Enter");
	await expect(rows.locator(".fb-name")).toHaveText(["drafts", "data.csv", "notes.md", "summary.json"]);

	// The list is drawn again between the press and the release: the click is not lost.
	await bucket.getByRole("button", { name: "Up", exact: true }).hover();
	await page.mouse.down();
	await rows.first().evaluate((row) => row.dispatchEvent(new MouseEvent("click", { bubbles: true })));
	await page.mouse.up();
	await bucket.locator('.fb-entry[data-name="10"]').click();
	await bucket.getByRole("button", { name: "Delete", exact: true }).click();
	await bucket.getByRole("button", { name: "Delete with their contents?" }).click();
	await expect(rows.locator(".fb-name")).toHaveText(["11"]);
	expect(s3.object("reports", "2026/10/summary.json")).toBeUndefined();
	expect(errors).toEqual([]);
});

test("a read-only S3 connection offers no changes, the secret key is asked when not saved, and the assistant reads objects", async () => {
	test.skip(process.platform === "win32", "The stand-in CLI is a Unix script.");
	const s3 = await fakeS3();
	cleanup.push(s3.close);
	const claude = await fakeClaude(await tempDir("s3-agent"), "Raporlar okundu.", [
		{ name: "s3_buckets", input: {} },
		{ name: "s3_list", input: { bucket: "reports", prefix: "2026/11" } },
		{ name: "s3_read", input: { bucket: "reports", key: "2026/11/raw.csv" } },
		{ name: "s3_write", input: { bucket: "reports", key: "x.txt", text: "x" } },
	]);
	const { app, page } = await launch({ settings: { assistant: true }, env: { KALEM_CLAUDE: claude.path } });
	await page.setViewportSize({ width: 1500, height: 950 });
	await installExtension(app, page, "s3");
	const pane = await openPane(page, "s3", "buckets", "S3");
	await newConnection(pane, s3, { name: "Prod", secret: "", readOnly: true });
	await pane.getByRole("button", { name: "Save", exact: true }).click();
	await pane.locator(".s3-connection").click();
	await pane.locator(".x-ask").getByLabel("Secret key").fill(s3.secretKey);
	await pane.locator(".x-ask").getByLabel("Secret key").press("Enter");
	await pane.locator('.s3-bucket[data-bucket="reports"]').click();
	const bucket = editorFrame(page, "reports");
	await expect(bucket.locator(".fb-entry")).toHaveCount(3);
	await expect(bucket.locator(".x-status .k-badge")).toHaveText("read-only");
	await expect(bucket.getByRole("button", { name: "Upload files…" })).toHaveCount(0);
	await bucket.locator(".fb-entry", { hasText: "readme.txt" }).click();
	await expect(bucket.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
	await bucket.locator(".fb-entry", { hasText: "readme.txt" }).dblclick();
	const file = editorFrame(page, "readme.txt");
	await expect(file.getByLabel("Contents")).toHaveValue("Monthly reports.");
	await expect(file.getByLabel("Contents")).not.toBeEditable();

	const assistant = await showAssistant(page);
	await assistant.locator(".assistant-input").fill("Kasım raporlarına bak");
	await assistant.locator(".assistant-input").press("Enter");
	const card = assistant.locator(".assistant-approval").last();
	await expect(card).toContainText("S3: run s3_write?");
	await card.getByRole("button", { name: "Allow" }).click();
	await expect(assistant.locator(".assistant-assistant").last().locator(".assistant-markdown")).toContainText("Raporlar okundu.", { timeout: 40_000 });
	const [call] = await claude.calls();
	const [buckets, list, read, write] = call?.tools ?? [];
	expect(buckets?.text).toBe(`Prod (${s3.url}, read-only): reports, archive`);
	expect(list?.text).toMatch(/^2026\/11\/raw\.csv 20 bytes, .+\n2026\/11\/summary\.json 22 bytes, .+$/);
	expect(read?.text).toBe("id,amount\n1,10\n2,32\n");
	expect(write?.text).toContain("Prod is read-only.");
});

test("a folder that answers late does not replace the one opened after it", async () => {
	const s3 = await fakeS3();
	cleanup.push(s3.close);
	const { app, page } = await launch();
	await page.setViewportSize({ width: 1500, height: 950 });
	await installExtension(app, page, "s3");
	const pane = await openPane(page, "s3", "buckets", "S3");
	await newConnection(pane, s3, { name: "Reports", secret: s3.secretKey });
	await pane.getByRole("button", { name: "Save", exact: true }).click();
	await pane.locator(".s3-connection").click();
	await pane.locator('.s3-bucket[data-bucket="reports"]').click();
	const bucket = editorFrame(page, "reports");
	const names = bucket.locator(".fb-entry .fb-name");
	await expect(names).toHaveText(["2026", "logo.bin", "readme.txt"]);

	const release = s3.hold("2026/");
	const asked = s3.requests.length;
	await names.filter({ hasText: "2026" }).dblclick();
	await expect.poll(() => s3.requests.slice(asked).some((each) => each.url.includes("prefix=2026%2F"))).toBe(true);
	await bucket.getByLabel("Path").fill("2026/11/");
	await bucket.getByLabel("Path").press("Enter");
	await expect(names).toHaveText(["raw.csv", "summary.json"]);
	const late = page.waitForTimeout(500);
	release();
	await late;
	await expect(names).toHaveText(["raw.csv", "summary.json"]);
	await expect(bucket.locator(".fb-crumb")).toHaveText(["reports", "2026", "11"]);
});
