import { chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ElectronApplication, FrameLocator, Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { installSample } from "./install.js";
import { fakeClaude } from "./fake-claude.js";
import { launch, tempDir } from "./launch.js";
import { expectFitsSidePanel } from "./narrow.js";
import { test } from "./test.js";

const TEMPLATE = [
	"apiVersion: apps/v1",
	"kind: Deployment",
	"metadata:",
	"  name: {{ .Release.Name }}",
	"spec:",
	"  replicas: {{ .Values.replicaCount }}",
	"  template:",
	"    spec:",
	"      containers:",
	"        - name: app",
	"          image: {{ .Values.image.repository }}:{{ .Values.image.tag }}",
].join("\n");

const manifest = (tag: string, replicas = 2) => TEMPLATE.replace("{{ .Release.Name }}", "orders").replace("{{ .Values.replicaCount }}", String(replicas)).replace("{{ .Values.image.repository }}:{{ .Values.image.tag }}", `acme/orders:${tag}`);
const revision = (n: number, tag: string, status: string) => ({ revision: n, updated: "2026-12-0" + n + " 09:00:00.000000 +0000 UTC", status, chart: `orders-${tag}`, app_version: tag, description: n === 1 ? "Install complete" : "Upgrade complete", manifest: manifest(tag), values: `image:\n  tag: ${tag}\n` });

function helmState() {
	return {
		repos: [] as { name: string; url: string }[],
		charts: [
			{ name: "acme/orders", version: "1.6.0", appVersion: "1.6.0", description: "Orders service", values: "replicaCount: 2\nimage:\n  repository: acme/orders\n  tag: 1.6.0\n", template: TEMPLATE, readme: "# Orders\nThe orders service." },
			{ name: "acme/orders", version: "1.4.2", appVersion: "1.4.2", description: "Orders service", values: "replicaCount: 2\nimage:\n  repository: acme/orders\n  tag: 1.4.2\n", template: TEMPLATE, readme: "# Orders" },
			{ name: "acme/payments", version: "0.3.1", appVersion: "2.0.0", description: "Payments gateway", values: "replicaCount: 1\nimage:\n  repository: acme/payments\n  tag: 2.0.0\n", template: TEMPLATE, readme: "# Payments\nTakes payments." },
		],
		releases: {
			"dev-cluster": {
				shop: {
					orders: { notes: "Orders is at http://orders.shop.svc", defaults: "replicaCount: 2\nimage:\n  repository: acme/orders\n", revisions: [revision(1, "1.3.0", "superseded"), revision(2, "1.4.0", "superseded"), revision(3, "1.4.2", "deployed")] },
					cache: { notes: "", revisions: [{ ...revision(1, "7.0.0", "failed"), chart: "redis-7.0.0", description: "Install failed: timed out waiting for the condition" }] },
				},
			},
			"prod-eu": { payments: { payments: { notes: "", revisions: [{ ...revision(1, "2.0.0", "deployed"), chart: "payments-0.3.1" }] } } },
		},
	};
}

const kubeState = {
	current: "dev-cluster",
	clusters: {
		"dev-cluster": { server: "https://dev.example.com:6443", namespace: "shop", namespaces: { shop: {}, "kube-system": {} } },
		"prod-eu": { server: "https://api.prod-eu.example.com:6443", namespace: "payments", namespaces: { payments: {} } },
	},
};

async function setUp() {
	const folder = await tempDir("helm");
	const tools = join(folder, "bin");
	await mkdir(tools);
	for (const [name, source] of [["helm", "fake-helm.mjs"], ["kubectl", "fake-kubectl.mjs"]]) {
		await copyFile(join(import.meta.dirname, source), join(tools, name));
		await chmod(join(tools, name), 0o755);
	}
	await writeFile(join(folder, "helm.json"), JSON.stringify(helmState()));
	await writeFile(join(folder, "kube.json"), JSON.stringify(kubeState));
	const project = join(folder, "project");
	const chart = join(project, "deploy", "orders");
	await mkdir(join(chart, "templates"), { recursive: true });
	await writeFile(join(chart, "Chart.yaml"), "apiVersion: v2\nname: orders\ndescription: The orders service\nversion: 0.9.0\nappVersion: \"1.7.0\"\ndependencies:\n  - name: postgresql\n");
	await writeFile(join(chart, "values.yaml"), "replicaCount: 1\nimage:\n  repository: acme/orders\n  tag: 1.7.0\n");
	await writeFile(join(chart, "values-prod.yaml"), "replicaCount: 5\n");
	await writeFile(join(chart, "templates", "deployment.yaml"), TEMPLATE);
	const broken = join(project, "deploy", "broken");
	await mkdir(join(broken, "templates"), { recursive: true });
	await writeFile(join(broken, "Chart.yaml"), "apiVersion: v2\nname: broken\nversion: 0.1.0\n");
	await writeFile(join(broken, "values.yaml"), "replicaCount: 1\n");
	await writeFile(join(broken, "templates", "deployment.yaml"), "kind: Deployment\nspec:\n  image: {{ .Values.image.tag }}\n");
	return {
		folder,
		project,
		helm: join(tools, "helm"),
		kubectl: join(tools, "kubectl"),
		env: { FAKE_HELM_STATE: join(folder, "helm.json"), FAKE_KUBE_STATE: join(folder, "kube.json") },
		state: async () => JSON.parse(await readFile(join(folder, "helm.json"), "utf8")),
	};
}

async function launchIn(setup: Awaited<ReturnType<typeof setUp>>, extra: { settings?: Record<string, unknown>; env?: Record<string, string> } = {}) {
	const userData = await tempDir("profile");
	await writeFile(join(userData, "settings.json"), JSON.stringify({ settings: { language: "en", theme: "light", restoreSession: false, kalemCatalog: false, ...extra.settings }, welcomed: true, workspaces: [setup.project] }));
	return launch({ userData, env: { ...setup.env, ...extra.env } });
}

async function install(app: ElectronApplication, page: Page, setup: Awaited<ReturnType<typeof setUp>>): Promise<FrameLocator> {
	return installSample(app, page, "helm", "helm", "Helm", "en", async (card) => {
		const helm = card.locator("label", { hasText: "helm: the program" }).locator("input");
		if (!(await helm.isVisible())) await card.getByRole("button", { name: "Settings", exact: true }).click();
		await helm.fill(setup.helm);
		await helm.press("Tab");
		const kubectl = card.locator("label", { hasText: "kubectl (or oc)" }).locator("input");
		await kubectl.fill(setup.kubectl);
		await kubectl.press("Tab");
	});
}

const row = (pane: FrameLocator, name: string) => pane.locator(`.hm-row[data-release="${name}"]`);

test.skip(process.platform === "win32", "The stand-in helm is a Unix script.");

test("the Helm pane lists releases; a release's tab shows notes, values and history, compares and rolls back revisions, and upgrades after showing what changes", async () => {
	const setup = await setUp();
	const { app, page, errors } = await launchIn(setup);
	await page.setViewportSize({ width: 1500, height: 950 });
	const pane = await install(app, page, setup);

	await expect(pane.getByLabel("Context")).toHaveValue("dev-cluster");
	await expect(pane.getByLabel("Namespace")).toHaveValue("shop");
	await expect(pane.locator(".hm-row")).toHaveCount(2);
	await expect(row(pane, "orders").locator('[data-column="status"]')).toHaveText("deployed");
	await expect(row(pane, "orders").locator('[data-column="revision"]')).toHaveText("3");
	await expect(row(pane, "cache")).toHaveAttribute("data-health", "error");
	await expect(pane.locator(".hm-toolbar")).toContainText("helm 3.16.2");
	await expectFitsSidePanel(pane, "Helm releases");

	await row(pane, "orders").locator(".hm-name").click();
	const release = page.frameLocator('iframe.ext-pane-frame[title="orders"]');
	await expect(release.locator(".hm-kv")).toContainText("orders 1.4.2");
	await expect(release.locator(".hm-notes")).toHaveText("Orders is at http://orders.shop.svc");
	await expectFitsSidePanel(release, "Helm release");

	await release.locator('[data-tab="values"]').click();
	await expect(release.locator(".hm-yaml")).toContainText("tag: 1.4.2");
	await release.getByRole("button", { name: "All, with the chart's defaults" }).click();
	await expect(release.locator(".hm-yaml")).toContainText("repository: acme/orders");

	await release.locator('[data-tab="history"]').click();
	await expect(release.locator(".hm-revision")).toHaveCount(3);
	await expect(release.locator('.hm-revision[data-revision="3"]')).toContainText("current");
	await release.locator('.hm-revision[data-revision="1"]').getByRole("button", { name: "Compare" }).click();
	await expect(release.locator(".hm-compare")).toContainText("Revision 1 → current (3)");
	await expect(release.locator(".hm-line.remove")).toContainText("image: acme/orders:1.3.0");
	await expect(release.locator(".hm-line.add")).toContainText("image: acme/orders:1.4.2");
	await expectFitsSidePanel(release, "Helm history");
	await release.locator('.hm-revision[data-revision="2"]').getByRole("button", { name: "Roll back to revision 2" }).click();
	await release.locator('.hm-revision[data-revision="2"]').getByRole("button", { name: "Roll back?" }).click();
	await expect(release.locator(".hm-notice")).toHaveText("Rollback was a success! Happy Helming!");
	await expect(release.locator(".hm-revision")).toHaveCount(4);
	await expect(release.locator('.hm-revision[data-revision="4"]')).toContainText("Rollback to 2");
	await expect(row(pane, "orders").locator('[data-column="revision"]')).toHaveText("4");

	await pane.getByRole("button", { name: "Charts" }).click();
	await pane.getByRole("button", { name: "Add a repository" }).click();
	await pane.getByLabel("Name", { exact: true }).fill("acme");
	await pane.getByLabel("Address").fill("https://charts.acme.example.com");
	await pane.getByLabel("User").fill("ada");
	await pane.getByLabel("Password").fill("wrong");
	await pane.getByRole("button", { name: "Add", exact: true }).click();
	await expect(pane.locator("body")).toContainText("401 Unauthorized");
	await expect(pane.getByLabel("Address")).toHaveValue("https://charts.acme.example.com");
	await pane.getByLabel("Password").fill("right");
	await pane.getByRole("button", { name: "Add", exact: true }).click();
	await expect(pane.locator('.hm-repo[data-repo="acme"]')).toBeVisible();
	await expectFitsSidePanel(pane, "Helm charts");

	await release.locator('[data-tab="values"]').click();
	await release.getByRole("button", { name: "Set at install" }).click();
	await release.getByRole("button", { name: "Edit and upgrade…" }).click();
	await expect(release.getByLabel("Chart to upgrade with")).toHaveValue("acme/orders");
	await expect(release.getByLabel("Chart version")).toHaveValue("1.6.0");
	const values = release.getByLabel("Values to upgrade with");
	await expect(values).toHaveValue("image:\n  tag: 1.4.0\n");
	await values.fill("image:\n  tag: 1.6.1\nreplicaCount: 3\n");
	await release.getByRole("button", { name: "Preview changes" }).click();
	await expect(release.locator(".hm-line.add")).toContainText(["  replicas: 3", "image: acme/orders:1.6.1"]);
	await expect(release.locator(".hm-line.remove")).toContainText(["  replicas: 2", "image: acme/orders:1.4.0"]);
	await expectFitsSidePanel(release, "Helm upgrade");
	expect((await setup.state()).releases["dev-cluster"].shop.orders.revisions).toHaveLength(4);
	await release.getByRole("button", { name: "Upgrade", exact: true }).click();
	await release.getByRole("button", { name: "Upgrade?" }).click();
	await expect(release.locator(".hm-notice")).toHaveText("Upgraded: revision 5, deployed.");
	const stored = (await setup.state()).releases["dev-cluster"].shop.orders.revisions.at(-1);
	expect(stored.manifest).toContain("image: acme/orders:1.6.1");
	expect(stored.chart).toBe("orders-1.6.0");

	await pane.getByRole("button", { name: "Releases" }).click();
	await row(pane, "cache").hover();
	await row(pane, "cache").getByRole("button", { name: "Uninstall" }).click();
	await row(pane, "cache").getByRole("button", { name: "Uninstall?" }).click();
	await expect(pane.locator(".hm-notice")).toHaveText('release "cache" uninstalled');
	await expect(pane.locator(".hm-row")).toHaveCount(1);
	expect(errors).toEqual([]);
});

test("charts from a repository are searched and installed after a dry run, and the charts in the folder are linted, rendered and installed", async () => {
	const setup = await setUp();
	const state = helmState();
	state.repos.push({ name: "acme", url: "https://charts.acme.example.com" });
	await writeFile(setup.env.FAKE_HELM_STATE, JSON.stringify(state));
	const { app, page, errors } = await launchIn(setup);
	await page.setViewportSize({ width: 1500, height: 950 });
	const pane = await install(app, page, setup);

	await pane.getByRole("button", { name: "Charts" }).click();
	await expect(pane.locator(".hm-chart")).toHaveCount(2);
	await pane.getByLabel("Search charts").press("p");
	// The pane is drawn again while typing: what is typed, the focus and the caret stay.
	await pane.getByRole("button", { name: "Add a repository" }).evaluate((button: HTMLElement) => button.click());
	await page.keyboard.type("ay");
	await expect(pane.getByLabel("Search charts")).toHaveValue("pay");
	await pane.getByRole("button", { name: "Cancel" }).click();
	await pane.getByLabel("Search charts").press("Enter");
	await expect(pane.locator(".hm-chart")).toHaveCount(1);
	await pane.locator('.hm-chart[data-chart="acme/payments"]').getByRole("button", { name: "Install…" }).click();
	const installer = page.frameLocator('iframe.ext-pane-frame[title="Install payments"]');
	await expect(installer.getByLabel("Release name")).toHaveValue("payments");
	await expect(installer.getByLabel("Values", { exact: true })).toHaveValue(/repository: acme\/payments/);
	await expect(installer.locator(".hm-readme summary")).toHaveText("README");
	await expectFitsSidePanel(installer, "Helm install");
	await installer.getByRole("button", { name: "Preview" }).click();
	await expect(installer.locator(".hm-yaml")).toContainText("image: acme/payments:2.0.0");
	expect((await setup.state()).releases["dev-cluster"].shop.payments).toBeUndefined();
	await installer.getByRole("button", { name: "Install", exact: true }).click();
	await installer.getByRole("button", { name: "Install?" }).click();
	const opened = page.frameLocator('iframe.ext-pane-frame[title="payments"]');
	await expect(opened.locator(".hm-kv")).toContainText("payments");
	await pane.getByRole("button", { name: "Releases" }).click();
	await expect(row(pane, "payments")).toBeVisible();

	await pane.getByRole("button", { name: "In this folder" }).click();
	const orders = pane.locator('.hm-local-chart[data-chart="orders"]');
	await expect(orders).toContainText("0.9.0");
	await orders.getByRole("button", { name: "Lint" }).click();
	await expect(orders.locator(".hm-check.ok")).toContainText("Lint passed");
	const broken = pane.locator('.hm-local-chart[data-chart="broken"]');
	await broken.getByRole("button", { name: "Lint" }).click();
	await expect(broken.locator(".hm-check.error")).toContainText("nil pointer evaluating interface {}.tag");
	await orders.getByRole("button", { name: "Update dependencies" }).click();
	await expect(orders.locator(".hm-check.ok")).toContainText("Saving 1 charts");
	await expectFitsSidePanel(pane, "Helm local charts");

	await orders.getByRole("button", { name: "Template" }).click();
	const template = page.frameLocator('iframe.ext-pane-frame[title="Template: orders"]');
	await expect(template.locator(".hm-rendered")).toContainText("replicas: 1");
	await expect(template.locator(".hm-rendered")).toContainText("name: preview");
	await template.getByLabel("Values file").selectOption("values-prod.yaml");
	await expect(template.locator(".hm-rendered")).toContainText("replicas: 5");
	await expect(template.locator(".hm-lint")).toContainText("Lint passed");
	expect(errors).toEqual([]);
});

test("a production context is read-only, and the assistant reads releases and their history, checks a chart and cannot roll back there", async () => {
	const setup = await setUp();
	const claude = await fakeClaude(setup.folder, "orders 1.4.2 ile çalışıyor.", [
		{ name: "helm_releases", input: {} },
		{ name: "helm_release", input: { name: "orders", what: "history" } },
		{ name: "helm_release", input: { name: "orders", what: "values" } },
		{ name: "helm_check_chart", input: {} },
		{ name: "helm_check_chart", input: { path: "broken" } },
		{ name: "helm_rollback", input: { name: "payments", revision: 1, context: "prod-eu", namespace: "payments" } },
	]);
	const { app, page } = await launchIn(setup, { settings: { assistant: true }, env: { KALEM_CLAUDE: claude.path } });
	await page.setViewportSize({ width: 1500, height: 950 });
	const pane = await install(app, page, setup);
	await expect(pane.locator(".hm-row")).toHaveCount(2);

	await pane.getByLabel("Context").selectOption("prod-eu");
	await expect(pane.getByLabel("Namespace")).toHaveValue("payments");
	await expect(pane.getByRole("button", { name: "Read-only" })).toHaveAttribute("aria-pressed", "true");
	await row(pane, "payments").hover();
	await expect(row(pane, "payments").getByRole("button", { name: "Uninstall" })).toHaveCount(0);
	await row(pane, "payments").locator(".hm-name").click();
	const release = page.frameLocator('iframe.ext-pane-frame[title="payments"]');
	await release.locator('[data-tab="values"]').click();
	await expect(release.getByRole("button", { name: "Edit and upgrade…" })).toBeDisabled();
	await pane.getByLabel("Context").selectOption("dev-cluster");
	await expect(pane.locator(".hm-row")).toHaveCount(2);

	// A cluster that does not answer shows no release of the one before it.
	await writeFile(join(setup.folder, "helm.json"), JSON.stringify({ ...helmState(), unreachable: "prod-eu" }));
	await pane.getByLabel("Context").selectOption("prod-eu");
	await expect(pane.locator(".hm-error")).toContainText("unreachable");
	await expect(pane.locator(".hm-row")).toHaveCount(0);
	await writeFile(join(setup.folder, "helm.json"), JSON.stringify(helmState()));
	await pane.getByLabel("Context").selectOption("dev-cluster");
	await expect(pane.locator(".hm-row")).toHaveCount(2);

	const assistant = page.locator(".assistant");
	await assistant.locator(".assistant-input").fill("orders hangi sürümde?");
	await assistant.locator(".assistant-input").press("Enter");
	const card = assistant.locator(".assistant-approval").last();
	await expect(card).toContainText("Helm: run helm_rollback?");
	await card.getByRole("button", { name: "Allow" }).click();
	await expect(assistant.locator(".assistant-assistant").last().locator(".assistant-markdown")).toContainText("orders 1.4.2 ile çalışıyor.", { timeout: 40_000 });
	const [call] = await claude.calls();
	const [list, history, values, charts, broken, refused] = call?.tools ?? [];
	expect(list?.text).toContain("2 releases in shop (dev-cluster):");
	expect(list?.text).toContain("- orders: orders-1.4.2, app 1.4.2, revision 3, deployed");
	expect(list?.text).toContain("- cache: redis-7.0.0, app 7.0.0, revision 1, failed");
	expect(history?.text).toContain("revision 3: deployed, orders-1.4.2 (app 1.4.2)");
	expect(history?.text).toContain("revision 1: superseded, orders-1.3.0");
	expect(values?.text).toBe("image:\n  tag: 1.4.2\n");
	expect(charts?.text).toContain("/deploy/orders: orders 0.9.0 (app 1.7.0)");
	expect(charts?.text).toContain("/deploy/broken: broken 0.1.0");
	expect(broken?.text).toContain("helm lint FAILED");
	expect(broken?.text).toContain("helm template FAILED");
	expect(refused?.text).toContain("prod-eu is read-only in Kalem");
	expect((await setup.state()).releases["prod-eu"].payments.payments.revisions).toHaveLength(1);
});
