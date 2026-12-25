import { createHmac, createSign, generateKeyPairSync } from "node:crypto";
import { expect } from "@playwright/test";
import { installSample } from "./install.js";
import { fakeClaude } from "./fake-claude.js";
import { launch, showPane, tempDir } from "./launch.js";
import { test } from "./test.js";

const b64url = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

function hs256(payload: object, secret: string): string {
	const head = `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(payload)}`;
	return `${head}.${createHmac("sha256", secret).update(head).digest("base64url")}`;
}

function rs256(payload: object) {
	const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const head = `${b64url({ alg: "RS256", typ: "JWT", kid: "key-1" })}.${b64url(payload)}`;
	const signature = createSign("RSA-SHA256").update(head).sign(privateKey).toString("base64url");
	return { token: `${head}.${signature}`, pem: publicKey.export({ type: "spki", format: "pem" }).toString() };
}

test("the Developer Tools decode and check JWTs, encode and decode Base64, convert JSON and XML, timestamps and UUIDs", async () => {
	const { app, page, errors, userData } = await launch();
	await page.setViewportSize({ width: 1400, height: 950 });
	const tools = await installSample(app, page, "dev-tools", "tools", "Developer Tools");

	// JWT
	const now = Math.floor(Date.now() / 1000);
	const token = hs256({ sub: "42", name: "Ayşe Yılmaz", roles: ["admin"], iat: now - 60, exp: now + 3600 }, "s3cret");
	await tools.getByLabel("Token", { exact: true }).fill(`Bearer ${token}`);
	await expect(tools.locator(".dt-badges")).toContainText("Valid, expires in 1 hour");
	await expect(tools.locator(".dt-badges")).toContainText("HS256");
	await expect(tools.locator('.dt-panel:has(h3:text-is("Payload")) .dt-code')).toContainText('"name": "Ayşe Yılmaz"');
	await expect(tools.locator('.dt-kv tr[data-row="exp"] .dt-extra')).toContainText("Expires");
	await expect(tools.locator('.dt-kv tr[data-row="roles"] .dt-value')).toHaveText('["admin"]');
	await tools.getByLabel("Secret or public key").fill("wrong");
	await expect(tools.locator(".dt-signature")).toHaveText("Signature is not valid for this key");
	await tools.getByLabel("Secret or public key").fill("s3cret");
	await expect(tools.locator(".dt-signature")).toHaveAttribute("data-valid", "true");

	const expired = hs256({ sub: "1", exp: now - 7200 }, "x");
	await tools.getByLabel("Token", { exact: true }).fill(expired);
	await expect(tools.locator(".dt-badges .k-badge.error")).toHaveText("Expired 2 hours ago");

	const rsa = rs256({ sub: "svc", iss: "https://login.example.com" });
	await tools.getByLabel("Token", { exact: true }).fill(rsa.token);
	await tools.getByLabel("Secret or public key").fill(rsa.pem);
	await expect(tools.locator(".dt-signature")).toHaveAttribute("data-valid", "true");
	await expect(tools.locator(".dt-badges")).toContainText("kid key-1");
	await expect(tools.locator(".dt-badges")).toContainText("Does not expire");
	await tools.getByLabel("Token", { exact: true }).fill("abc.def");
	await expect(tools.locator(".dt-error")).toHaveText("A JWT has three parts separated by dots; this has 2.");

	// Base64
	await tools.locator('.dt-tab[data-tool="base64"]').click();
	const input = tools.getByLabel("Input", { exact: true });
	await input.fill("Merhaba dünya ✓ ?>");
	await expect(tools.locator(".dt-result")).toHaveText("TWVyaGFiYSBkw7xueWEg4pyTID8+");
	await tools.getByText("URL-safe (Base64URL)").click();
	await expect(tools.locator(".dt-result")).toHaveText("TWVyaGFiYSBkw7xueWEg4pyTID8-");
	await tools.getByRole("button", { name: "Swap" }).click();
	await expect(tools.getByRole("button", { name: "Decode", exact: true })).toHaveAttribute("aria-pressed", "true");
	await expect(tools.locator(".dt-result")).toHaveText("Merhaba dünya ✓ ?>");
	await input.fill("//79");
	await expect(tools.locator(".dt-output")).toContainText("Not text: 3 bytes (hex)");
	await expect(tools.locator(".dt-result")).toHaveText("ff fe fd");
	await input.fill("abc$");
	await expect(tools.locator(".dt-error")).toContainText("This is not Base64");

	// JSON ↔ XML
	await tools.locator('.dt-tab[data-tool="convert"]').click();
	const source = tools.getByLabel("Input", { exact: true });
	await source.fill('{"order": {"@id": 7, "customer": "A & B", "item": [{"sku": 1}, {"sku": 2}], "note": null}}');
	await expect(tools.locator(".dt-result")).toHaveText(
		[
			'<?xml version="1.0" encoding="UTF-8"?>',
			'<order id="7">',
			"  <customer>A &amp; B</customer>",
			"  <item>",
			"    <sku>1</sku>",
			"  </item>",
			"  <item>",
			"    <sku>2</sku>",
			"  </item>",
			"  <note/>",
			"</order>",
			"",
		].join("\n"),
	);
	await tools.getByRole("button", { name: "Use as input" }).click();
	await expect(tools.getByRole("button", { name: "XML → JSON" })).toHaveAttribute("aria-pressed", "true");
	await tools.getByText("Numbers and true/false as such").click();
	expect(JSON.parse((await tools.locator(".dt-result").textContent()) ?? "")).toEqual({
		order: { "@id": 7, customer: "A & B", item: [{ sku: 1 }, { sku: 2 }], note: null },
	});
	await source.fill("<a><b></a>");
	await expect(tools.locator(".dt-error")).toContainText("This is not well-formed XML");
	await tools.getByRole("button", { name: "Format JSON" }).click();
	await source.fill('{"a":[9007199254740993,1.10],"b":{"c":true}}');
	await tools.getByLabel("Indent").selectOption("none");
	await expect(tools.locator(".dt-result")).toHaveText('{"a":[9007199254740993,1.10],"b":{"c":true}}');
	await source.fill('{"a": 1,}');
	await expect(tools.locator(".dt-error")).toContainText("This is not valid JSON");

	// Timestamps
	await tools.locator('.dt-tab[data-tool="time"]').click();
	await expect(tools.locator(".dt-now")).toContainText(String(Math.floor(Date.now() / 1000)).slice(0, 7));
	await tools.getByLabel("Time zone").selectOption("Europe/Istanbul");
	const moment = tools.getByLabel("Unix time or date");
	await moment.fill("1700000000");
	await expect(tools.locator(".dt-read-as")).toHaveText("Read as Unix time in seconds");
	await expect(tools.locator('.dt-kv tr[data-row="UTC"] .dt-value')).toHaveText("2023-11-14T22:13:20.000Z");
	await expect(tools.locator('.dt-kv tr[data-row="Europe/Istanbul"] .dt-value')).toHaveText("2023-11-15T01:13:20.000+03:00");
	await expect(tools.locator('.dt-kv tr[data-row="RFC 2822"] .dt-value')).toHaveText("Tue, 14 Nov 2023 22:13:20 +0000");
	await moment.fill("1700000000123");
	await expect(tools.locator(".dt-read-as")).toHaveText("Read as Unix time in milliseconds");
	await expect(tools.locator('.dt-kv tr[data-row="UTC"] .dt-value')).toHaveText("2023-11-14T22:13:20.123Z");
	await moment.fill("2026-11-29T10:00:00+03:00");
	await expect(tools.locator('.dt-kv tr[data-row="Unix seconds"] .dt-value')).toHaveText("1795935600");
	await expect(tools.locator('.dt-kv tr[data-row="Day of the year"] .dt-extra')).toHaveText("ISO week 48");
	await moment.fill("yesterday-ish");
	await expect(tools.locator(".dt-error")).toHaveText("Not a date or a Unix time: yesterday-ish");

	// UUID
	await tools.locator('.dt-tab[data-tool="uuid"]').click();
	const list = tools.getByLabel("UUIDs");
	const lines = async () => ((await list.inputValue()) ?? "").split("\n");
	expect(await lines()).toHaveLength(5);
	for (const id of await lines()) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	await tools.getByRole("button", { name: "v7 · by time" }).click();
	await tools.getByLabel("How many").fill("3");
	await tools.getByLabel("How many").press("Tab");
	await tools.getByText("Upper case").click();
	await tools.getByText("Braces").click();
	const ids = await lines();
	expect(ids).toHaveLength(3);
	for (const id of ids) expect(id).toMatch(/^\{[0-9A-F]{8}-[0-9A-F]{4}-7[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}\}$/);
	expect([...ids].sort()).toEqual(ids);
	await tools.getByLabel("UUID to look into").fill(ids[0] ?? "");
	await expect(tools.locator('.dt-kv tr[data-row="Version"]')).toContainText("Unix time, sortable");
	const made = Date.parse((await tools.locator('.dt-kv tr[data-row="Made at"] .dt-value').textContent()) ?? "");
	expect(Math.abs(made - Date.now())).toBeLessThan(60_000);
	await tools.getByLabel("UUID to look into").fill("c232ab00-9414-11ec-b3c8-9f6bdeced846");
	await expect(tools.locator('.dt-kv tr[data-row="Made at"] .dt-value')).toHaveText("2022-02-22T19:22:22.000Z");
	await tools.getByLabel("UUID to look into").fill("not-a-uuid");
	await expect(tools.locator(".dt-error")).toContainText("A UUID has 32 hexadecimal digits");

	// The tool and its options are kept for the next time.
	expect(errors).toEqual([]);
	await page.waitForTimeout(600);
	await app.close();
	const next = await launch({ userData });
	await showPane(next.page, "ext:kalem.dev-tools/tools");
	const again = next.page.frameLocator('iframe.ext-pane-frame[title="Developer Tools"]');
	await expect(again.locator('.dt-tab[data-tool="uuid"]')).toHaveAttribute("aria-selected", "true");
	await expect(again.getByRole("button", { name: "v7 · by time" })).toHaveAttribute("aria-pressed", "true");
	await next.app.close();
});

test("the Developer Tools speak Turkish", async () => {
	const { app, page } = await launch({ settings: { language: "tr" } });
	await page.setViewportSize({ width: 1400, height: 950 });
	await installSample(app, page, "dev-tools", "tools", "Developer Tools", "tr");
	// Kalem 3.57 names the pane in its own language, an older one in English.
	const tools = page.frameLocator('iframe.ext-pane-frame:is([title="Geliştirici Araçları"], [title="Developer Tools"])');
	await expect(tools.locator(".k-empty")).toContainText("Bir JWT yapıştırın");
	await tools.getByLabel("Token", { exact: true }).fill("a.b");
	await expect(tools.locator(".dt-error")).toHaveText("Bir JWT noktalarla ayrılmış üç parçadan oluşur; bunda 2 parça var.");
	await tools.locator('.dt-tab[data-tool="time"]').click();
	await tools.getByLabel("Unix zamanı ya da tarih").fill("1700000000");
	await expect(tools.locator(".dt-read-as")).toHaveText("saniye cinsinden Unix zamanı olarak okundu");
});

test("the assistant decodes a JWT, converts a timestamp and makes UUIDs with the Developer Tools", async () => {
	test.skip(process.platform === "win32", "The stand-in CLI is a Unix script.");
	const folder = await tempDir("dev-tools");
	const token = hs256({ sub: "42", exp: 1700000000 }, "s3cret");
	const claude = await fakeClaude(folder, "Token'ın süresi dolmuş.", [
		{ name: "devtools_jwt_decode", input: { token, key: "s3cret" } },
		{ name: "devtools_timestamp", input: { value: "1700000000", timeZone: "Europe/Istanbul" } },
		{ name: "devtools_uuid", input: { inspect: "c232ab00-9414-11ec-b3c8-9f6bdeced846" } },
		{ name: "devtools_base64", input: { text: "eyJzdWIiOiI0MiJ9", action: "decode" } },
		{ name: "devtools_json_xml", input: { text: "<a x=\"1\"><b>2</b><b>3</b></a>", action: "xml-to-json" } },
	]);
	const { app, page } = await launch({ settings: { assistant: true }, env: { KALEM_CLAUDE: claude.path } });
	await installSample(app, page, "dev-tools", "tools", "Developer Tools");
	const assistant = page.locator(".assistant");
	await assistant.locator(".assistant-input").fill("Bu token neden reddediliyor?");
	await assistant.locator(".assistant-input").press("Enter");
	await expect(assistant.locator(".assistant-assistant").last().locator(".assistant-markdown")).toContainText("Token'ın süresi dolmuş.");
	const [call] = await claude.calls();
	const [jwt, time, uuid, base64, xml] = call?.tools ?? [];
	expect(jwt?.text).toContain('"sub": "42"');
	expect(jwt?.text).toContain("exp: 2023-11-14T22:13:20.000Z");
	expect(jwt?.text).toMatch(/Expired \d+ minutes ago\./);
	expect(jwt?.text).toContain("Signature: valid");
	expect(time?.text).toContain("Read as: seconds");
	expect(time?.text).toContain("Europe/Istanbul: 2023-11-15T01:13:20.000+03:00");
	expect(uuid?.text).toBe("c232ab00-9414-11ec-b3c8-9f6bdeced846: version 1 (time-based)\nVariant: RFC 9562\nTime: 2022-02-22T19:22:22.000Z");
	expect(base64?.text).toBe('{"sub":"42"}');
	expect(JSON.parse(xml?.text ?? "")).toEqual({ a: { "@x": "1", b: ["2", "3"] } });
});
