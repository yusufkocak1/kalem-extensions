import { chmod, copyFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ElectronApplication, FrameLocator, Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { installSample } from "./install.js";
import { fakeClaude } from "./fake-claude.js";
import { launch, tempDir } from "./launch.js";
import { expectFitsSidePanel } from "./narrow.js";
import { test } from "./test.js";

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const pod = (name: string, labels: Record<string, string>, status: object, extra: object = {}) => ({
	kind: "Pod",
	metadata: { name, namespace: "shop", labels, creationTimestamp: ago(90), managedFields: [{ manager: "kubectl" }] },
	spec: { nodeName: "worker-1", serviceAccountName: "default", containers: [{ name: "app", image: "acme/orders:1.4.2", ports: [{ containerPort: 8080, name: "http" }] }] },
	status,
	...extra,
});

function cluster() {
	return {
		current: "dev-cluster",
		clusters: {
			"dev-cluster": {
				server: "https://dev.example.com:6443",
				namespace: "shop",
				namespaces: {
					shop: {
						pods: [
							pod("orders-7c9", { app: "orders" }, { phase: "Running", podIP: "10.1.0.7", qosClass: "Burstable", containerStatuses: [{ name: "app", ready: true, restartCount: 0, state: { running: { startedAt: ago(80) } } }] }),
							pod("orders-crash", { app: "orders" }, {
								phase: "Running",
								podIP: "10.1.0.8",
								containerStatuses: [{ name: "app", ready: false, restartCount: 7, state: { waiting: { reason: "CrashLoopBackOff", message: "back-off 5m0s restarting failed container" } }, lastState: { terminated: { reason: "OOMKilled", exitCode: 137, finishedAt: ago(2) } } }],
							}),
						],
						deployments: [
							{
								kind: "Deployment",
								metadata: { name: "orders", namespace: "shop", labels: { app: "orders" }, creationTimestamp: ago(3000) },
								spec: { replicas: 2, selector: { matchLabels: { app: "orders" } }, strategy: { type: "RollingUpdate" }, template: { spec: { containers: [{ name: "app", image: "acme/orders:1.4.2", ports: [{ containerPort: 8080 }] }] } } },
								status: { replicas: 2, readyReplicas: 1, updatedReplicas: 2, availableReplicas: 1, conditions: [{ type: "Available", status: "False", reason: "MinimumReplicasUnavailable", message: "Deployment does not have minimum availability." }] },
							},
						],
						services: [{ kind: "Service", metadata: { name: "orders", namespace: "shop", creationTimestamp: ago(3000) }, spec: { type: "ClusterIP", clusterIP: "10.96.0.12", selector: { app: "orders" }, ports: [{ name: "http", port: 80, targetPort: 8080, protocol: "TCP" }] } }],
						configmaps: [{ kind: "ConfigMap", metadata: { name: "orders-config", namespace: "shop", creationTimestamp: ago(3000) }, data: { "application.yaml": "server:\n  port: 8080\n" } }],
						secrets: [{ kind: "Secret", metadata: { name: "db-credentials", namespace: "shop", creationTimestamp: ago(3000) }, type: "Opaque", data: { username: Buffer.from("orders").toString("base64"), password: Buffer.from("s3cret!").toString("base64") } }],
						events: [
							{ kind: "Event", metadata: { name: "e1", namespace: "shop" }, type: "Warning", reason: "BackOff", message: "Back-off restarting failed container app in pod orders-crash", count: 31, lastTimestamp: ago(1), involvedObject: { kind: "Pod", name: "orders-crash" } },
							{ kind: "Event", metadata: { name: "e2", namespace: "shop" }, type: "Normal", reason: "Pulled", message: "Container image already present", count: 1, lastTimestamp: ago(5), involvedObject: { kind: "Pod", name: "orders-7c9" } },
						],
						cronjobs: [{ kind: "CronJob", metadata: { name: "nightly-report", namespace: "shop", creationTimestamp: ago(9000) }, spec: { schedule: "0 2 * * *", suspend: false }, status: {} }],
					},
					"kube-system": { pods: [pod("coredns-1", { k8s: "dns" }, { phase: "Running", containerStatuses: [{ name: "app", ready: true, restartCount: 0, state: { running: {} } }] })] },
				},
			},
			"prod-eu": {
				server: "https://api.prod-eu.example.com:6443",
				openshift: true,
				forbidNamespaces: true,
				namespace: "payments",
				namespaces: {
					payments: {
						pods: [pod("payments-1", { app: "payments" }, { phase: "Running", containerStatuses: [{ name: "app", ready: true, restartCount: 0, state: { running: {} } }] })],
						routes: [{ kind: "Route", metadata: { name: "payments", namespace: "payments", creationTimestamp: ago(500) }, spec: { host: "payments.apps.example.com", to: { name: "payments" }, tls: { termination: "edge" } } }],
					},
				},
			},
		},
		logs: {
			"orders-7c9": ["INFO Started OrderService in 3.2 s", "WARN slow query 1200 ms", "ERROR Order 7731 failed", "INFO Order 7732 placed"],
			"orders-crash": ["INFO starting"],
			"payments-1": ["INFO ok"],
		},
		previousLogs: { "orders-crash": ["INFO starting", "java.lang.OutOfMemoryError: Java heap space"] },
	};
}

async function setUp() {
	const folder = await tempDir("kube");
	const state = join(folder, "cluster.json");
	await writeFile(state, JSON.stringify(cluster()));
	const kubectl = join(folder, "kubectl");
	await copyFile(join(import.meta.dirname, "fake-kubectl.mjs"), kubectl);
	await chmod(kubectl, 0o755);
	return {
		folder,
		kubectl,
		env: { FAKE_KUBE_STATE: state },
		state: async () => JSON.parse(await readFile(state, "utf8")),
		calls: async () => (await readFile(`${state}.calls`, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]),
	};
}

async function install(app: ElectronApplication, page: Page, kubectl: string): Promise<FrameLocator> {
	return installSample(app, page, "kubernetes", "kubernetes", "Kubernetes", "en", async (card) => {
		const field = card.locator("label", { hasText: "kubectl or oc" }).locator("input");
		if (!(await field.isVisible())) await card.getByRole("button", { name: "Settings", exact: true }).click();
		await field.fill(kubectl);
		await field.press("Tab");
	});
}

const row = (pane: FrameLocator, name: string) => pane.locator(`.kb-row[data-name="${name}"]`);

test.skip(process.platform === "win32", "The stand-in kubectl is a Unix script.");

test("the Kubernetes pane lists what the context holds, marks what fails, scales, restarts and edits a deployment, and opens a resource as a tab", async () => {
	const kube = await setUp();
	const { app, page, errors } = await launch({ env: kube.env });
	await page.setViewportSize({ width: 1500, height: 950 });
	const pane = await install(app, page, kube.kubectl);

	await expect(pane.getByLabel("Context")).toHaveValue("dev-cluster");
	await expect(pane.getByLabel("Namespace")).toHaveValue("shop");
	await expect(pane.locator(".kb-row")).toHaveCount(2);
	await expect(row(pane, "orders-crash")).toHaveAttribute("data-health", "error");
	await expect(row(pane, "orders-crash").locator('[data-column="Status"]')).toHaveText("CrashLoopBackOff");
	await expect(row(pane, "orders-crash").locator('[data-column="Restarts"]')).toHaveText("7");
	await expect(row(pane, "orders-7c9")).toHaveAttribute("data-health", "ok");
	await expect(pane.locator(".kb-status")).toContainText("1 failing");
	await expectFitsSidePanel(pane, "Kubernetes pods");
	await pane.getByText("Problems", { exact: true }).click();
	await expect(pane.locator(".kb-row")).toHaveCount(1);
	await pane.getByText("Problems", { exact: true }).click();

	await pane.getByLabel("Kind").selectOption("deployments");
	await expect(row(pane, "orders").locator('[data-column="Ready"]')).toHaveText("1/2");
	await expect(row(pane, "orders")).toHaveAttribute("data-health", "warn");
	await row(pane, "orders").hover();
	await row(pane, "orders").getByRole("button", { name: "Scale" }).click();
	await pane.getByLabel("Replicas").fill("3");
	await pane.getByRole("button", { name: "Scale", exact: true }).click();
	await expect(pane.locator(".kb-notice")).toHaveText("deployment.apps/orders scaled");
	await expect(row(pane, "orders").locator('[data-column="Ready"]')).toHaveText("3/3");
	await row(pane, "orders").hover();
	await row(pane, "orders").getByRole("button", { name: "Restart" }).click();
	await row(pane, "orders").getByRole("button", { name: "Restart?" }).click();
	await expect(pane.locator(".kb-notice")).toHaveText("deployment.apps/orders restarted");
	const actions = (await kube.state()).actions.map((each: { words: string[] }) => each.words.join(" "));
	expect(actions).toEqual(["scale deployment/orders", "rollout restart deployment/orders"]);

	await row(pane, "orders").locator(".kb-name").click();
	const tab = page.locator('.doc-tab[data-page^="ext-editor:kalem.kubernetes:"]');
	await expect(tab).toContainText("orders");
	const resource = page.frameLocator('iframe.ext-pane-frame[title="orders"]');
	await expect(resource.locator(".kb-kv")).toContainText("3 wanted, 3 ready, 2 up to date, 1 available");
	await expect(resource.locator(".kb-pod")).toHaveCount(2);
	await expectFitsSidePanel(resource, "Kubernetes deployment");
	await expect(resource.locator('.kb-pod[data-name="orders-crash"]')).toHaveAttribute("data-health", "error");
	await resource.locator('[data-tab="describe"]').click();
	await expect(resource.locator(".kb-describe")).toContainText("Name:         orders");
	await resource.locator('[data-tab="yaml"]').click();
	await expect(resource.locator(".kb-yaml")).toContainText("kind: \"Deployment\"");
	await expect(resource.locator(".kb-yaml")).not.toContainText("managedFields");
	await resource.getByRole("button", { name: "Edit" }).click();
	const area = resource.getByLabel("YAML");
	await expectFitsSidePanel(resource, "Kubernetes YAML");
	await area.fill((await area.inputValue()).replace('"acme/orders:1.4.2"', '"acme/orders:1.5.0"'));
	await resource.locator('[data-tab="events"]').click();
	await expect(area).toHaveCount(0);
	await resource.locator('[data-tab="yaml"]').click();
	await resource.getByRole("button", { name: "Apply" }).click();
	await expect(resource.locator(".kb-notice")).toHaveText("deployment.apps/orders replaced");
	expect((await kube.state()).replaced).toContain('"acme/orders:1.5.0"');

	await pane.getByLabel("Kind").selectOption("secrets");
	await row(pane, "db-credentials").locator(".kb-name").click();
	const secret = page.frameLocator('iframe.ext-pane-frame[title="db-credentials"]');
	await expect(secret.locator('.kb-data[data-key="password"] .kb-data-value')).toHaveText("••••••••");
	await secret.locator('.kb-data[data-key="password"]').getByRole("button", { name: "Show" }).click();
	await expect(secret.locator('.kb-data[data-key="password"] .kb-data-value')).toHaveText("s3cret!");

	await pane.getByLabel("Kind").selectOption("cronjobs");
	await row(pane, "nightly-report").hover();
	await row(pane, "nightly-report").getByRole("button", { name: "Run now" }).click();
	await row(pane, "nightly-report").getByRole("button", { name: "Run?" }).click();
	await expect(pane.locator(".kb-notice")).toContainText(/job\.batch\/nightly-report-manual-\d+ created/);
	expect(errors).toEqual([]);
});

test("logs are followed and searched, a shell opens in a pod, and a port is forwarded to this computer", async () => {
	const kube = await setUp();
	const { app, page, errors } = await launch({ env: kube.env });
	await page.setViewportSize({ width: 1500, height: 950 });
	const pane = await install(app, page, kube.kubectl);
	await expect(pane.locator(".kb-row")).toHaveCount(2);

	await row(pane, "orders-7c9").hover();
	await row(pane, "orders-7c9").getByRole("button", { name: "Logs" }).click();
	const logs = page.frameLocator('iframe.ext-pane-frame[title="Logs: orders-7c9"]');
	await expect(logs.locator(".kb-line")).toContainText(["INFO Started OrderService in 3.2 s", "WARN slow query 1200 ms", "ERROR Order 7731 failed"]);
	await expect(logs.locator(".kb-line", { hasText: "ERROR Order 7731" })).toHaveAttribute("data-level", "error");
	await expect(logs.locator(".kb-line", { hasText: "WARN slow" })).toHaveAttribute("data-level", "warn");
	await expect(logs.locator(".kb-line", { hasText: "INFO tick 2" })).toHaveCount(1);
	await expect(logs.locator(".kb-live")).toContainText("Following orders-7c9 in shop");
	await expectFitsSidePanel(logs, "Kubernetes logs");
	await logs.getByLabel("Search the logs").fill("7731");
	await expect(logs.locator(".kb-line")).toHaveCount(1);
	await expect(logs.locator(".kb-line mark")).toHaveText("7731");
	await logs.getByRole("button", { name: "Stop" }).click();
	await expect(logs.getByRole("button", { name: "Follow" })).toBeVisible();
	expect((await kube.calls()).some((call) => call.join(" ") === "--context dev-cluster logs orders-7c9 -n shop --tail=500 -c app -f")).toBe(true);

	await row(pane, "orders-7c9").hover();
	await row(pane, "orders-7c9").getByRole("button", { name: "Shell" }).click();
	const shell = page.frameLocator('iframe.ext-pane-frame[title="Shell: orders-7c9"]');
	await expect(shell.locator(".xterm-rows")).toContainText("$", { timeout: 15_000 });
	await shell.locator(".xterm-helper-textarea").pressSequentially("hostname\r");
	await expect(shell.locator(".xterm-rows")).toContainText("orders-7c9");
	await shell.locator(".xterm-helper-textarea").pressSequentially("exit\r");
	await expect(shell.getByRole("button", { name: "Connect again" })).toBeVisible();

	await row(pane, "orders-7c9").hover();
	await row(pane, "orders-7c9").getByRole("button", { name: "Forward a port" }).click();
	await expect(pane.locator(".kb-remote")).toHaveValue("8080");
	await pane.getByRole("button", { name: "Forward", exact: true }).click();
	const link = pane.locator(".kb-forward a");
	await expect(link).toHaveText(/localhost:\d+/);
	const port = Number((await link.textContent())?.split(":")[1]);
	expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe("hello from pod/orders-7c9:8080");
	await expect(page.locator('.ext-status-item[data-extension="kalem.kubernetes"]')).toContainText(`⇄ :${port}`);
	await pane.locator(".kb-forward").getByRole("button", { name: "Stop forwarding" }).click();
	await expect(pane.locator(".kb-forward")).toHaveCount(0);
	await expect(fetch(`http://127.0.0.1:${port}`)).rejects.toThrow();
	expect(errors).toEqual([]);
});

test("a production context is read-only, OpenShift's projects and routes show, and an unreachable cluster says so", async () => {
	const kube = await setUp();
	const { app, page, errors } = await launch({ env: kube.env });
	await page.setViewportSize({ width: 1500, height: 950 });
	const pane = await install(app, page, kube.kubectl);
	await expect(pane.locator(".kb-row")).toHaveCount(2);

	await pane.getByLabel("Context").selectOption("prod-eu");
	await expect(pane.locator(".k-badge", { hasText: "OpenShift" })).toBeVisible();
	await expect(pane.getByLabel("Namespace")).toHaveValue("payments");
	await expect(pane.getByRole("button", { name: "Read-only" })).toHaveAttribute("aria-pressed", "true");
	await expect(row(pane, "payments-1")).toBeVisible();
	await row(pane, "payments-1").hover();
	await expect(row(pane, "payments-1").getByRole("button", { name: /Delete/ })).toHaveCount(0);
	await expect(row(pane, "payments-1").getByRole("button", { name: "Shell" })).toHaveCount(0);
	await expect(row(pane, "payments-1").getByRole("button", { name: "Logs" })).toBeVisible();
	await pane.getByLabel("Kind").selectOption("routes");
	await expect(row(pane, "payments").locator('[data-column="Host"]')).toHaveText("payments.apps.example.com");
	await row(pane, "payments").locator(".kb-name").click();
	const route = page.frameLocator('iframe.ext-pane-frame[title="payments"]');
	await expect(route.locator(".kb-links a")).toHaveText("https://payments.apps.example.com");
	await expect(route.getByText("read-only")).toBeVisible();

	await pane.getByRole("button", { name: "Read-only" }).click();
	await expect(pane.getByRole("button", { name: "Read-only" })).toHaveAttribute("aria-pressed", "false");
	await pane.getByLabel("Kind").selectOption("pods");
	await row(pane, "payments-1").hover();
	await expect(row(pane, "payments-1").getByRole("button", { name: /Delete/ })).toBeVisible();

	const state = await kube.state();
	state.clusters["dev-cluster"].unreachable = true;
	await writeFile(kube.env.FAKE_KUBE_STATE, JSON.stringify(state));
	await pane.getByLabel("Context").selectOption("dev-cluster");
	await expect(pane.locator(".kb-error")).toContainText("Unable to connect to the server");
	expect(errors).toEqual([]);
});

test("the assistant finds what is wrong in a namespace, reads a crashed container's logs and a secret without its values, and changes nothing on a read-only context", async () => {
	const kube = await setUp();
	const claude = await fakeClaude(kube.folder, "orders-crash bellek yetmediği için çöküyor (OOMKilled).", [
		{ name: "k8s_contexts", input: {} },
		{ name: "k8s_problems", input: {} },
		{ name: "k8s_logs", input: { name: "orders-crash", previous: true } },
		{ name: "k8s_logs", input: { kind: "deployments", name: "orders", grep: "error" } },
		{ name: "k8s_get", input: { kind: "secrets", name: "db-credentials" } },
		{ name: "k8s_get", input: { kind: "deployments" } },
		{ name: "k8s_action", input: { action: "scale", kind: "deployments", name: "payments", replicas: 0, context: "prod-eu" } },
	]);
	const { app, page } = await launch({ settings: { assistant: true }, env: { ...kube.env, KALEM_CLAUDE: claude.path } });
	await page.setViewportSize({ width: 1500, height: 950 });
	const pane = await install(app, page, kube.kubectl);
	await expect(pane.locator(".kb-row")).toHaveCount(2);

	const assistant = page.locator(".assistant");
	await assistant.locator(".assistant-input").fill("orders neden çalışmıyor?");
	await assistant.locator(".assistant-input").press("Enter");
	const card = assistant.locator(".assistant-approval").last();
	await expect(card).toContainText("Kubernetes: run k8s_action?");
	await card.getByRole("button", { name: "Allow" }).click();
	await expect(assistant.locator(".assistant-assistant").last().locator(".assistant-markdown")).toContainText("OOMKilled", { timeout: 40_000 });
	const [call] = await claude.calls();
	const [contexts, problems, previous, grep, secret, deployments, refused] = call?.tools ?? [];
	expect(contexts?.text).toContain("- dev-cluster (current) (shown in the pane, namespace shop): https://dev.example.com:6443, user dev, namespace shop");
	expect(contexts?.text).toContain("- prod-eu: https://api.prod-eu.example.com:6443, user dev, namespace payments, read-only");
	expect(problems?.text).toContain("Pods with problems (1 of 2):");
	expect(problems?.text).toContain("- orders-crash: CrashLoopBackOff, 7 restarts; app: CrashLoopBackOff (back-off 5m0s restarting failed container), last ended OOMKilled (exit 137)");
	expect(problems?.text).toContain("- deployment/orders: 1/2 ready");
	expect(problems?.text).toContain("- Pod/orders-crash: BackOff: Back-off restarting failed container app in pod orders-crash (x31)");
	expect(previous?.text).toContain("java.lang.OutOfMemoryError: Java heap space");
	expect(grep?.text).toBe("[pod/orders-7c9/app] ERROR Order 7731 failed");
	expect(secret?.text).toContain('"password": "<hidden>"');
	expect(secret?.text).not.toContain(Buffer.from("s3cret!").toString("base64"));
	expect(deployments?.text).toContain("NAME | READY | UP-TO-DATE | AVAILABLE | AGE | IMAGES");
	expect(deployments?.text).toContain("orders | 1/2 | 2 | 1 |");
	expect(refused?.text).toContain("prod-eu is read-only in Kalem");
	expect((await kube.state()).actions ?? []).toEqual([]);
});
