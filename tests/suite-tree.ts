import { type ElectronApplication, type FrameLocator, type Locator, type Page, expect } from "@playwright/test";
import { fakeClaude } from "./fake-claude.js";
import { installSample } from "./install.js";
import { type Launched, clickMenu, launch, tempDir } from "./launch.js";
import { expectFitsSidePanel } from "./narrow.js";
import { expectReadable } from "./readable.js";

interface Client {
	readonly name: "soap-client" | "rest-client";
	readonly title: "SOAP" | "REST";
	/** Starts the client's class names. */
	readonly css: "soap" | "rt";
	readonly tools: "soap" | "rest";
}
interface Suite {
	readonly name: string;
	readonly group?: string;
	readonly links?: readonly object[];
	readonly cases: readonly { readonly name: string; readonly links?: readonly object[]; readonly steps: readonly object[] }[];
}
declare global {
	interface Window {
		kalem: { call(name: string, input?: unknown): Promise<unknown> };
	}
}

/** From this one on Kalem picks and opens links itself, and shows an extension's references. */
const LINKS_FROM = [3, 63];
async function hasLinks(app: ElectronApplication): Promise<boolean> {
	const [major = 0, minor = 0] = (await app.evaluate(({ app: electron }) => electron.getVersion())).split(".").map(Number);
	return major > LINKS_FROM[0]! || (major === LINKS_FROM[0] && minor >= LINKS_FROM[1]!);
}

const groovy = (id: string, name: string) => ({ id, type: "groovy", name, script: "log.info 'x'" });
const SUITES: readonly Suite[] = [
	{ name: "createReservation", cases: [{ name: "Oneway", steps: [groovy("s1", "Search"), groovy("s2", "Book"), { id: "s3", type: "transfer", name: "Pass", transfers: [{ id: "t", source: "s1", property: "Result", expression: "$.a", target: "Properties", targetProperty: "a" }] }] }, { name: "Roundtrip", steps: [] }] },
	{ name: "purchaseEmd", cases: [{ name: "Emd", steps: [] }] },
	{ name: "Reissue", cases: [{ name: "Oneway", steps: [groovy("s4", "Fare")] }] },
	{ name: "cancelBooking", cases: [] },
	{ name: "ping", cases: [] },
];

/** The dock takes most of the window, so that the whole tree is in sight while a row is dragged. */
const tall = (page: Page) =>
	page.evaluate(() => {
		(document.querySelector(".tool-dock.dock-bottom") as HTMLElement).style.height = "720px";
	});

async function open({ name, title }: Client, launched: Launched): Promise<FrameLocator> {
	const { app, page } = launched;
	await page.setViewportSize({ width: 1500, height: 950 });
	const client = await installSample(app, page, name, "client", title);
	await tall(page);
	const suites = SUITES.map((suite) => ({ id: `suite-${suite.name}`, properties: [], ...suite, cases: suite.cases.map((each, index) => ({ id: `${suite.name}-${index}`, properties: [], ...each })) }));
	await expect(client.getByRole("button", { name: "Tests", exact: true })).toBeVisible();
	await client.locator("body").evaluate(async (_, changed) => {
		await window.kalem.call("saveSuites", { order: changed.map((each) => each.id), changed });
		setTimeout(() => location.reload(), 0);
	}, suites);
	await client.getByRole("button", { name: "Tests", exact: true }).click();
	await expect(client.locator('[data-suite="ping"]')).toBeVisible();
	return client;
}

const shots = process.env.SHOTS;

/** Drops a row at a part of another's height; `at` 0.1 is just above it, 0.9 just below. */
async function drag(from: Locator, to: Locator, at = 0.5): Promise<void> {
	const box = await to.boundingBox();
	await from.dragTo(to, { targetPosition: { x: 40, y: (box?.height ?? 0) * at } });
}

/** Groups, what is dragged among them and links, all kept when Kalem is started again. */
export async function organizesSuites(client: Client): Promise<void> {
	const { css } = client;
	const launched = await launch();
	const { app, page, errors, userData } = launched;
	const pane = await open(client, launched);
	const main = pane.locator(`.${css}-tests-main`);
	const tree = pane.locator(`.${css}-test-tree`);
	const row = (kind: string, name: string) => tree.locator(`[data-${kind}="${name}"]`);
	const rows = () => tree.locator("li").evaluateAll((items) => items.map((item) => [item.dataset.group && `/${item.dataset.group}`, item.dataset.suite, item.dataset.case && `-${item.dataset.case}`, item.dataset.step && `--${item.dataset.step}`].find(Boolean)));
	const fold = async (name: string) => row("suite", name).getByRole("button", { name: "Collapse" }).click();
	for (const name of ["createReservation", "purchaseEmd", "Reissue"]) await fold(name);
	expect(await rows()).toEqual(["createReservation", "purchaseEmd", "Reissue", "cancelBooking", "ping"]);

	// Groups are made and named; suites are dragged into them.
	const addGroup = async (name: string) => {
		await pane.locator(`.${css}-tests-head`).getByRole("button", { name: "New group" }).click();
		await expect(main.getByLabel("Group name")).toBeFocused();
		await page.keyboard.type(name);
		await expect(row("group", name)).toBeVisible();
	};
	await addGroup("Booking");
	await expect(main).toContainText("It is empty");
	await row("suite", "ping").click();
	await addGroup("After sales");
	await drag(row("suite", "createReservation"), row("group", "Booking"));
	await drag(row("suite", "cancelBooking"), row("group", "Booking"));
	await drag(row("suite", "Reissue"), row("group", "After sales"));
	await expect.poll(rows).toEqual(["/Booking", "createReservation", "cancelBooking", "/After sales", "Reissue", "purchaseEmd", "ping"]);
	await drag(row("suite", "ping"), row("suite", "createReservation"), 0.1);
	await expect.poll(rows).toEqual(["/Booking", "ping", "createReservation", "cancelBooking", "/After sales", "Reissue", "purchaseEmd"]);
	await drag(row("suite", "ping"), row("suite", "purchaseEmd"), 0.9);
	await expect(row("group", "Booking").locator(".st-count")).toHaveText("2");

	// A group goes into another, but not into what is inside it.
	await drag(row("group", "After sales"), row("group", "Booking"));
	await expect.poll(rows).toEqual(["/Booking", "/After sales", "Reissue", "createReservation", "cancelBooking", "purchaseEmd", "ping"]);
	await drag(row("group", "Booking"), row("group", "After sales"));
	await expect.poll(rows).toEqual(["/Booking", "/After sales", "Reissue", "createReservation", "cancelBooking", "purchaseEmd", "ping"]);
	await row("suite", "ping").click();
	await main.getByLabel("Group", { exact: true }).selectOption("Booking / After sales");
	await expect.poll(rows).toEqual(["/Booking", "/After sales", "Reissue", "ping", "createReservation", "cancelBooking", "purchaseEmd"]);
	await row("suite", "ping").press("Alt+ArrowUp");
	await expect.poll(async () => (await rows()).slice(2, 4)).toEqual(["ping", "Reissue"]);

	// Test cases go to other suites, and steps to other cases unless something is passed between them.
	await row("suite", "createReservation").getByRole("button", { name: "Expand" }).click();
	await drag(row("case", "Oneway").first(), row("suite", "Reissue"));
	await row("suite", "Reissue").getByRole("button", { name: "Expand" }).click();
	await expect.poll(rows).toEqual(["/Booking", "/After sales", "ping", "Reissue", "-Oneway", "--Fare", "-Oneway 2", "--Search", "--Book", "--Pass", "createReservation", "-Roundtrip", "cancelBooking", "purchaseEmd"]);
	await drag(row("step", "Book"), row("step", "Fare"), 0.1);
	await drag(row("step", "Search"), row("case", "Roundtrip"));
	await expect(pane.locator(`.${css === "rt" ? "rest-notice" : "soap-toast"}`).last()).toContainText("is tied to");
	await expect.poll(rows).toEqual(["/Booking", "/After sales", "ping", "Reissue", "-Oneway", "--Book", "--Fare", "-Oneway 2", "--Search", "--Pass", "createReservation", "-Roundtrip", "cancelBooking", "purchaseEmd"]);
	await row("case", "Roundtrip").click();
	await main.getByLabel("Test suite", { exact: true }).selectOption("purchaseEmd");
	await expect(row("case", "Roundtrip")).toHaveAttribute("aria-selected", "true");
	await expect.poll(async () => (await rows()).slice(-3)).toEqual(["purchaseEmd", "-Emd", "-Roundtrip"]);

	// An issue and a page are linked by their addresses: in Kalem's own picker, or typed in where there is none.
	const canPick = await hasLinks(app);
	const link = async (address: string) => {
		await main.getByRole("button", { name: "Link Jira or Confluence" }).click({ noWaitAfter: true });
		if (canPick) {
			await page.locator(".link-picker").getByRole("searchbox").fill(address);
			await page.locator(".link-picker .quick-open-item").click();
			return;
		}
		const input = main.getByLabel("Jira issue or Confluence page");
		await input.fill("nothing");
		await input.press("Enter");
		await expect(main.getByRole("alert")).toContainText("Give an issue key");
		await input.fill(address);
		await input.press("Enter");
	};
	const linked = main.locator(".st-link");
	const page42 = "https://acme.atlassian.net/wiki/spaces/OPS/pages/42/Emd+rules";
	await link("https://acme.atlassian.net/browse/OPS-7");
	await expect(linked.locator(".st-link-text")).toHaveText(["OPS-7"]);
	await link(page42);
	await expect(linked).toHaveCount(2);
	await expect(linked.last()).toContainText("Emd rules");
	await app.evaluate(({ shell }) => {
		const opened: string[] = [];
		Object.assign(globalThis, { opened });
		shell.openExternal = async (url) => void opened.push(url);
	});
	await linked.last().locator(".st-link-name").click();
	await expect.poll(() => app.evaluate(() => (globalThis as { opened?: string[] }).opened)).toEqual([page42]);
	await expectReadable(app, pane, ".st-place *, .st-group-icon, .st-count");
	await expectFitsSidePanel(pane, `${client.title} test case`);
	if (shots) await page.screenshot({ path: `${shots}/${client.name}.png` });
	await linked.last().getByRole("button", { name: /^Remove the link/ }).click();
	await expect(linked).toHaveCount(1);
	await expect(row("case", "Roundtrip").locator(".st-linked")).toHaveAttribute("title", "OPS-7");

	// The filter finds what is in closed groups, too.
	await row("group", "Booking").getByRole("button", { name: "Collapse" }).click();
	await expect.poll(async () => (await rows()).slice(0, 2)).toEqual(["/Booking", "purchaseEmd"]);
	const filter = pane.getByLabel("Search the test suites");
	await filter.fill("REISSUE");
	await expect.poll(rows).toEqual(["/Booking", "/After sales", "Reissue", "-Oneway", "--Book", "--Fare", "-Oneway 2", "--Search", "--Pass"]);
	await filter.fill("ops-7");
	await expect.poll(rows).toEqual(["purchaseEmd", "-Roundtrip"]);
	await filter.fill("");

	// All of it is there at the next start; a removed group leaves its suites.
	await page.waitForTimeout(1_000);
	await app.close();
	const again = await launch({ userData });
	await again.page.setViewportSize({ width: 1500, height: 950 });
	await clickMenu(again.app, "Extensions", `${client.title} Client`, `Open ${client.title} Client`);
	const back = again.page.frameLocator(`iframe.ext-pane-frame[title="${client.title}"]`);
	const tree2 = back.locator(`.${css}-test-tree`);
	await expect(tree2.locator('[data-group="Booking"]')).toHaveAttribute("aria-expanded", "false");
	await expect(tree2.locator('[data-case="Roundtrip"]')).toHaveAttribute("aria-selected", "true");
	await tree2.locator('[data-group="Booking"]').click();
	const main2 = back.locator(`.${css}-tests-main`);
	await expect(main2.getByLabel("Group name")).toHaveValue("Booking");
	await expectFitsSidePanel(back, `${client.title} group`);
	await main2.getByRole("button", { name: "Delete" }).click();
	await back.getByRole("button", { name: "Delete the group? Its suites stay." }).click();
	await expect(tree2.locator("[data-group]")).toHaveCount(1);
	await expect(tree2.locator('[data-suite="createReservation"]')).toBeVisible();
	expect([...errors, ...again.errors]).toEqual([]);
}

/** A suite goes to the assistant from the pane and from its "@" list. */
export async function refersToSuites(client: Client): Promise<void> {
	const claude = await fakeClaude(await tempDir("claude"), "Bitti.");
	const launched = await launch({ settings: { assistant: true }, env: { KALEM_CLAUDE: claude.path } });
	const { app, page, errors } = launched;
	const pane = await open(client, launched);
	const main = pane.locator(`.${client.css}-tests-main`);
	await pane.locator('[data-suite="Reissue"]').click();
	if (!(await hasLinks(app))) {
		await expect(main.getByRole("button", { name: "Refer to it in the assistant" })).toHaveCount(0);
		return;
	}
	await main.getByRole("button", { name: "Refer to it in the assistant" }).click();
	const assistant = page.locator(".assistant");
	await expect(assistant.locator(".assistant-mention")).toHaveText(["@ Reissue"]);
	const input = assistant.locator(".assistant-input");
	await input.pressSequentially("Why does @purch");
	await assistant.locator(".assistant-mention-menu .assistant-command", { hasText: "purchaseEmd" }).first().click();
	await input.pressSequentially("fail?");
	await input.press("Enter");
	await expect.poll(async () => (await claude.calls())[0]?.prompt).toContain(`A test suite of the ${client.title} client:\n\nReissue\n  Oneway\n    - Fare [groovy]`);
	const prompt = (await claude.calls())[0]?.prompt;
	expect(prompt).toContain('name="purchaseEmd"');
	expect(prompt).toContain(`${client.tools}_edit_tests`);
	expect(errors).toEqual([]);
}
