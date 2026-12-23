import { translator } from "./i18n.js";
import { KINDS, kindOf, podStatus, problems, selectorOf, singular, slim } from "./resources.js";

const MAX_OUTPUT = 32 * 1024 * 1024;
const RESIZE = (cols, rows) => `\u001b]7777;${cols};${rows}\u0007`;
const SHELL = "command -v bash >/dev/null 2>&1 && exec bash || exec sh";

export async function activate(kalem) {
	const t = translator(kalem.language);
	const windows = kalem.platform === "win32";
	let environment = null;
	let contexts = [];
	let current = "";
	/** context → { openshift, namespaces, namespace, version } */
	const clusters = new Map();
	/** What the pane shows; the assistant's tools default to it. */
	let selected = { context: "", namespace: "", kind: "pods", ...((await kalem.storage.get("selected")) ?? {}) };
	/** key → { pid } for logs, key → { pid, mode, alive } for shells. */
	const logs = new Map();
	const shells = new Map();
	/** id → { pid, context, namespace, target, local, remote, ready } */
	const forwards = new Map();
	let nextForward = 0;

	const kubectl = async () => String((await kalem.settings.get("kubectl")) || "kubectl").trim() || "kubectl";
	const post = (message) => kalem.ui.post(message);

	/** Runs kubectl (or oc) and gathers what it writes. */
	async function run(args, { context, timeoutMs = 60_000 } = {}) {
		const command = await kubectl();
		const full = [...(context ? ["--context", context] : []), ...args];
		return new Promise((resolve, reject) => {
			let out = "";
			let err = "";
			let pid = null;
			const timer = setTimeout(() => {
				if (pid !== null) void kalem.process.kill(pid);
				reject(new Error(t("{0} did not answer within {1} seconds.", `${command} ${args.slice(0, 3).join(" ")}`, timeoutMs / 1000)));
			}, timeoutMs);
			kalem.process
				.spawn({ command, args: full }, (event) => {
					if (event.type === "output") {
						if (event.stream === "stdout") out = out.length < MAX_OUTPUT ? out + event.text : out;
						else err += event.text;
					} else if (event.type === "exit") {
						clearTimeout(timer);
						resolve({ code: event.code, out, err });
					} else if (event.type === "error") {
						clearTimeout(timer);
						reject(new Error(/ENOENT|not found|cannot find/i.test(event.message) ? t("{0} was not found: install kubectl (or oc), or set its path in the extension's settings.", command) : event.message));
					}
				})
				.then(
					(id) => {
						pid = id;
					},
					(error) => {
						clearTimeout(timer);
						reject(error);
					},
				);
		});
	}

	const problem = (result) =>
		(result.err || result.out)
			.split("\n")
			.filter((line) => line.trim() !== "" && !/^Warning: /.test(line))
			.join("\n")
			.replace(/^error: /i, "")
			.replace(/^Error from server \(([^)]+)\): /, "$1: ")
			.trim() || t("kubectl ended with {0}.", result.code);

	async function text(args, options) {
		const result = await run(args, options);
		if (result.code !== 0) throw new Error(problem(result));
		return result.out;
	}

	async function json(args, options) {
		const out = await text([...args, "-o", "json"], options);
		try {
			return JSON.parse(out);
		} catch {
			throw new Error(t("kubectl did not answer in JSON: {0}", out.slice(0, 200)));
		}
	}

	// --- Contexts and clusters ---------------------------------------------------------------

	async function readOnlyMap() {
		return (await kalem.storage.get("readOnly")) ?? {};
	}

	const productionLike = (name) => /(^|[-_./ ])(prod|production|prd|live)([-_./ ]|$)/i.test(name);

	async function isReadOnly(context) {
		const map = await readOnlyMap();
		return map[context] ?? productionLike(context);
	}

	async function loadContexts() {
		const config = await json(["config", "view"]);
		current = config["current-context"] ?? "";
		const servers = new Map((config.clusters ?? []).map((each) => [each.name, each.cluster?.server ?? ""]));
		const map = await readOnlyMap();
		contexts = (config.contexts ?? []).map((each) => ({
			name: each.name,
			cluster: each.context?.cluster ?? "",
			server: servers.get(each.context?.cluster) ?? "",
			user: each.context?.user ?? "",
			namespace: each.context?.namespace ?? "",
			current: each.name === current,
			readOnly: map[each.name] ?? productionLike(each.name),
		}));
		return contexts;
	}

	const contextOf = (name) => {
		const wanted = String(name ?? "").trim() || selected.context || current;
		const found = contexts.find((each) => each.name === wanted);
		if (!found) throw new Error(contexts.length === 0 ? t("There is no context in the kubeconfig.") : t("No context is called {0}: {1}.", wanted, contexts.map((each) => each.name).join(", ")));
		return found;
	};

	async function cluster(name, refresh = false) {
		const context = contextOf(name);
		if (!refresh && clusters.has(context.name)) return clusters.get(context.name);
		const versions = await text(["api-versions"], { context: context.name, timeoutMs: 30_000 });
		const openshift = /route\.openshift\.io\//.test(versions);
		let namespaces = [];
		let listed = true;
		try {
			namespaces = (await json(["get", "namespaces"], { context: context.name })).items.map((each) => each.metadata.name);
		} catch (error) {
			if (openshift) {
				try {
					namespaces = (await json(["get", "projects"], { context: context.name })).items.map((each) => each.metadata.name);
				} catch {
					listed = false;
				}
			} else listed = false;
		}
		const namespace = context.namespace || (namespaces.includes("default") || !listed ? "default" : namespaces[0] ?? "default");
		if (!namespaces.includes(namespace)) namespaces = [namespace, ...namespaces];
		const info = { openshift, namespaces: namespaces.sort((a, b) => (a === namespace ? -1 : b === namespace ? 1 : a.localeCompare(b))), namespace, listed };
		clusters.set(context.name, info);
		return info;
	}

	const scope = (kind, namespace) => (kindOf(kind).cluster ? [] : namespace === "*" ? ["--all-namespaces"] : ["-n", namespace]);

	async function list({ context, namespace, kind }) {
		const reply = await json(["get", kind, ...scope(kind, namespace)], { context });
		const definition = kindOf(kind);
		const items = (reply.items ?? []).map(slim);
		if (definition.sort) items.sort(definition.sort);
		return items;
	}

	async function guard(context) {
		if (await isReadOnly(context)) throw new Error(t("{0} is read-only in Kalem: unlock it in the Kubernetes pane to change anything there.", context));
	}

	async function action({ context, namespace, kind, name, action: what, replicas }) {
		await guard(context);
		const ref = `${singular[kind] ?? kind}/${name}`;
		const ns = ["-n", namespace];
		if (what === "restart") return text(["rollout", "restart", ref, ...ns], { context });
		if (what === "scale") {
			const count = Number(replicas);
			if (!Number.isInteger(count) || count < 0) throw new Error(t("Give a number of replicas."));
			return text(["scale", ref, `--replicas=${count}`, ...ns], { context });
		}
		if (what === "delete") return text(["delete", kind, name, ...ns, "--wait=false"], { context });
		if (what === "run") {
			const stamp = new Date().toISOString().replace(/\D/g, "").slice(2, 12);
			return text(["create", "job", `${name.slice(0, 40)}-manual-${stamp}`, `--from=cronjob/${name}`, ...ns], { context });
		}
		throw new Error(`Unknown action: ${what}`);
	}

	// --- The computer: home, python for a real terminal ---------------------------------------

	async function detect() {
		if (environment) return environment;
		const probe = (command, args) =>
			new Promise((resolve) => {
				let out = "";
				kalem.process
					.spawn({ command, args }, (event) => {
						if (event.type === "output" && event.stream === "stdout") out += event.text;
						else if (event.type === "exit" || event.type === "error") resolve(out);
					})
					.catch(() => resolve(""));
			});
		if (windows) {
			environment = { home: (await probe("cmd.exe", ["/d", "/c", "echo %USERPROFILE%"])).trim(), python: null };
			return environment;
		}
		const [home, python] = (await probe("/bin/sh", ["-c", 'printf "%s\\n" "$HOME"; command -v python3 || echo'])).split("\n");
		environment = { home: home || "/tmp", python: python || null };
		return environment;
	}

	const sep = windows ? "\\" : "/";
	async function workDir() {
		const { home } = await detect();
		const dir = `${home.replace(/[\\/]+$/, "")}${sep}.kalem${sep}kubernetes`;
		await kalem.fs.mkdir(dir);
		return dir;
	}

	// --- Logs -----------------------------------------------------------------------------------

	async function logArgs({ context, namespace, kind, name, container, previous, tail, timestamps }) {
		const lines = Math.max(1, Math.min(100_000, Number(tail) || Number(await kalem.settings.get("logLines")) || 500));
		const common = ["-n", namespace, `--tail=${lines}`, ...(timestamps ? ["--timestamps"] : []), ...(previous ? ["--previous"] : [])];
		if (kind === "pods") return ["logs", name, ...common, ...(container ? ["-c", container] : ["--all-containers", "--prefix"])];
		const item = await json(["get", kind, name, "-n", namespace], { context });
		const selector = selectorOf(item);
		if (!selector) return ["logs", `${singular[kind] ?? kind}/${name}`, ...common, "--all-containers", "--prefix"];
		return ["logs", "-l", selector, ...common, "--all-containers", "--prefix", "--max-log-requests=20", ...(container ? ["-c", container] : [])].filter((arg, index, all) => !(arg === "--all-containers" && all.includes("-c")));
	}

	async function startLogs(input) {
		await stopLogs(input.key);
		const args = await logArgs(input);
		const command = await kubectl();
		const entry = { pid: null, ended: false };
		logs.set(input.key, entry);
		let err = "";
		entry.pid = await kalem.process.spawn({ command, args: ["--context", input.context, ...args, ...(input.follow === false ? [] : ["-f"])] }, (event) => {
			if (logs.get(input.key) !== entry) return;
			if (event.type === "output") {
				if (event.stream === "stderr") err += event.text;
				post({ type: "logs", key: input.key, text: event.text, stream: event.stream });
			} else if (event.type === "exit" || event.type === "error") {
				entry.ended = true;
				post({ type: "logsEnd", key: input.key, code: event.type === "exit" ? event.code : null, error: event.type === "error" ? event.message : event.code ? err.trim().replace(/^error: /i, "") : "" });
			}
		});
		return { args: [command, "--context", input.context, ...args].join(" ") };
	}

	async function stopLogs(key) {
		const entry = logs.get(key);
		logs.delete(key);
		if (entry && !entry.ended && entry.pid) await kalem.process.kill(entry.pid).catch(() => {});
	}

	// --- Shells in pods -------------------------------------------------------------------------

	async function startShell({ key, context, namespace, pod, container, cols = 100, rows = 30 }) {
		await guard(context);
		await stopShell(key);
		const env = await detect();
		const command = await kubectl();
		const wanted = String((await kalem.settings.get("python")) || "").trim();
		const python = wanted === "" || wanted === "python3" ? env.python : wanted;
		const target = ["--context", context, "exec", "-n", namespace, pod, ...(container ? ["-c", container] : [])];
		let plan;
		if (!windows && python) {
			const file = `${await workDir()}${sep}pty_host.py`;
			await kalem.fs.writeText(file, await (await fetch("/pty_host.py")).text());
			plan = { mode: "pty", command: python, args: ["-u", file, String(Math.max(20, cols)), String(Math.max(5, rows)), command, ...target, "-i", "-t", "--", "sh", "-c", SHELL] };
		} else {
			plan = { mode: "pipe", command, args: [...target, "-i", "--", "sh", "-c", SHELL] };
		}
		const entry = { pid: null, mode: plan.mode, alive: true, buffer: "" };
		shells.set(key, entry);
		entry.pid = await kalem.process.spawn({ command: plan.command, args: plan.args, env: { TERM: "xterm-256color" } }, (event) => {
			if (shells.get(key) !== entry) return;
			if (event.type === "output") {
				entry.buffer = (entry.buffer + event.text).slice(-200_000);
				post({ type: "shell", key, data: event.text });
			} else if (event.type === "exit" || event.type === "error") {
				entry.alive = false;
				post({ type: "shellEnd", key, code: event.type === "exit" ? event.code : null, error: event.type === "error" ? event.message : "" });
			}
		});
		return { mode: plan.mode };
	}

	async function stopShell(key) {
		const entry = shells.get(key);
		shells.delete(key);
		if (entry?.alive && entry.pid) await kalem.process.kill(entry.pid).catch(() => {});
	}

	// --- Port forwarding ------------------------------------------------------------------------

	const forwardList = () => [...forwards].map(([id, each]) => ({ id, context: each.context, namespace: each.namespace, target: each.target, local: each.local, remote: each.remote, ready: each.ready }));

	async function showForwards() {
		const list = forwardList().filter((each) => each.ready);
		await kalem.ui.setStatusItem(
			"forwards",
			list.length === 0
				? null
				: { text: `⇄ ${list.map((each) => `:${each.local}`).join(" ")}`, tooltip: list.map((each) => `localhost:${each.local} → ${each.target}:${each.remote} (${each.namespace})`).join("\n"), command: "open" },
		);
		post({ type: "forwards", forwards: forwardList() });
	}

	async function startForward({ context, namespace, kind, name, remote, local }) {
		const remotePort = Number(remote);
		const localPort = Number(local) || 0;
		if (!Number.isInteger(remotePort) || remotePort <= 0) throw new Error(t("Give the port to reach."));
		const command = await kubectl();
		const target = `${singular[kind] ?? kind}/${name}`;
		const id = `f${++nextForward}`;
		const entry = { pid: null, context, namespace, target, local: localPort, remote: remotePort, ready: false };
		forwards.set(id, entry);
		return new Promise((resolve, reject) => {
			let err = "";
			kalem.process
				.spawn({ command, args: ["--context", context, "port-forward", "-n", namespace, target, `${localPort || ""}:${remotePort}`, "--address", "127.0.0.1"] }, (event) => {
					if (event.type === "output") {
						const match = /Forwarding from 127\.0\.0\.1:(\d+)/.exec(event.text);
						if (match && !entry.ready) {
							entry.local = Number(match[1]);
							entry.ready = true;
							void showForwards();
							resolve({ id, local: entry.local });
						}
						if (event.stream === "stderr") err += event.text;
					} else if (event.type === "exit" || event.type === "error") {
						forwards.delete(id);
						void showForwards();
						if (!entry.ready) reject(new Error(err.trim().replace(/^error: /i, "") || (event.type === "error" ? event.message : t("kubectl ended with {0}.", event.code))));
					}
				})
				.then((pid) => {
					entry.pid = pid;
				}, reject);
		});
	}

	async function stopForward(id) {
		const entry = forwards.get(id);
		forwards.delete(id);
		if (entry?.pid) await kalem.process.kill(entry.pid).catch(() => {});
		await showForwards();
	}

	// --- The panes' calls -----------------------------------------------------------------------

	const ui = (name, handler) => kalem.ui.handle(name, handler);
	await ui("canOpenSettings", () => typeof kalem.ui.openSettings === "function");
	await ui("openSettings", () => kalem.ui.openSettings());
	await ui("state", async () => {
		try {
			await loadContexts();
			return { contexts, current, selected, forwards: forwardList(), refreshSeconds: Number(await kalem.settings.get("refreshSeconds")) || 10 };
		} catch (error) {
			return { contexts: [], current: "", selected, forwards: forwardList(), error: error.message, refreshSeconds: 10 };
		}
	});
	await ui("cluster", ({ context, refresh }) => cluster(context, refresh === true));
	await ui("select", async (next) => {
		selected = { context: String(next?.context ?? ""), namespace: String(next?.namespace ?? ""), kind: String(next?.kind ?? "pods") };
		await kalem.storage.set("selected", selected);
	});
	await ui("list", (input) => list(input));
	await ui("setReadOnly", async ({ context, value }) => {
		const map = await readOnlyMap();
		map[context] = value === true;
		await kalem.storage.set("readOnly", map);
		await loadContexts();
		post({ type: "contexts", contexts });
	});
	await ui("readOnly", ({ context }) => isReadOnly(context));
	await ui("get", ({ context, namespace, kind, name }) => json(["get", kind, name, ...scope(kind, namespace)], { context }).then(slim));
	await ui("yaml", ({ context, namespace, kind, name }) => text(["get", kind, name, ...scope(kind, namespace), "-o", "yaml"], { context }));
	await ui("describe", ({ context, namespace, kind, name }) => text(["describe", kind, name, ...scope(kind, namespace)], { context }));
	await ui("events", async ({ context, namespace, name }) => {
		const reply = await json(["get", "events", "-n", namespace, "--field-selector", `involvedObject.name=${name}`], { context });
		return (reply.items ?? []).sort(KINDS.find((kind) => kind.id === "events").sort);
	});
	await ui("pods", async ({ context, namespace, kind, name }) => {
		if (kind === "pods") return [];
		const item = await json(["get", kind, name, "-n", namespace], { context });
		const selector = selectorOf(item);
		if (!selector) return [];
		return ((await json(["get", "pods", "-n", namespace, "-l", selector], { context })).items ?? []).map(slim);
	});
	await ui("action", async (input) => {
		const out = await action(input);
		return out.trim();
	});
	await ui("replace", async ({ context, yaml }) => {
		await guard(context);
		const file = `${await workDir()}${sep}edit.yaml`;
		await kalem.fs.writeText(file, String(yaml ?? ""));
		try {
			return (await text(["replace", "-f", file], { context })).trim();
		} finally {
			await kalem.fs.writeText(file, "");
		}
	});
	await ui("open", async ({ editor, context, namespace, kind, name, container }) => {
		const key = [editor, context, namespace, kind, name, container ?? ""].join("|");
		const titles = { resource: name, logs: t("Logs: {0}", name), shell: t("Shell: {0}", container ? `${name}/${container}` : name) };
		await kalem.ui.openEditor(editor, {
			key,
			title: titles[editor] ?? name,
			tooltip: `${context} · ${namespace} · ${kindOf(kind).title}/${name}`,
			data: { key, context, namespace, kind, name, container: container ?? "" },
		});
	});
	await ui("logsStart", (input) => startLogs(input));
	await ui("logsStop", ({ key }) => stopLogs(key));
	await ui("shellStart", (input) => startShell(input));
	await ui("shellInput", async ({ key, data }) => {
		const entry = shells.get(key);
		if (!entry?.alive) throw new Error(t("The shell has ended."));
		await kalem.process.write(entry.pid, data);
	});
	await ui("shellResize", async ({ key, cols, rows }) => {
		const entry = shells.get(key);
		if (entry?.alive && entry.mode === "pty") await kalem.process.write(entry.pid, RESIZE(cols, rows));
	});
	await ui("shellStop", ({ key }) => stopShell(key));
	await ui("forwardStart", (input) => startForward(input));
	await ui("forwardStop", ({ id }) => stopForward(id));
	await ui("openUrl", (url) => kalem.ui.openExternal(String(url)));

	await kalem.commands.register("open", () => kalem.ui.showPane("kubernetes"));
	await kalem.commands.register("refresh", async () => {
		clusters.clear();
		await kalem.ui.showPane("kubernetes");
		post({ type: "refresh" });
	});

	// --- The assistant's tools ------------------------------------------------------------------

	const where = async (input) => {
		if (contexts.length === 0) await loadContexts();
		const context = contextOf(input?.context);
		const namespace = String(input?.namespace ?? "").trim() || (context.name === selected.context && selected.namespace) || (await cluster(context.name)).namespace;
		return { context: context.name, namespace };
	};
	const table = (kind, items) => {
		const definition = kindOf(kind);
		const head = ["NAME", ...definition.columns.map(([title]) => title.toUpperCase())];
		const rows = items.map((item) => [item.metadata?.name ?? "", ...definition.columns.map(([, cell]) => String(cell(item) ?? ""))]);
		return [head, ...rows].map((row) => row.join(" | ")).join("\n");
	};
	const hideSecret = (item) => (item?.kind === "Secret" ? { ...item, data: Object.fromEntries(Object.keys(item.data ?? {}).map((key) => [key, "<hidden>"])) } : item);

	await kalem.assistant.registerTool(
		{
			name: "k8s_contexts",
			description: "The Kubernetes / OpenShift contexts in the kubeconfig: their cluster, server, user and namespace, which is current, which the Kubernetes pane shows, and which are read-only in Kalem.",
			parameters: { type: "object", properties: {}, required: [] },
		},
		async () => {
			await loadContexts();
			if (contexts.length === 0) return "There is no context in the kubeconfig.";
			return contexts
				.map((each) => `- ${each.name}${each.current ? " (current)" : ""}${each.name === selected.context ? ` (shown in the pane, namespace ${selected.namespace})` : ""}: ${each.server}, user ${each.user}${each.namespace ? `, namespace ${each.namespace}` : ""}${each.readOnly ? ", read-only" : ""}`)
				.join("\n");
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "k8s_get",
			description:
				'Lists Kubernetes resources of a kind in a namespace as a table (pods, deployments, statefulsets, services, ingresses, routes, configmaps, secrets, persistentvolumeclaims, jobs, cronjobs, events, nodes, or any other resource name), or, with a name, gives that one\'s YAML (secret values are hidden). By default the context and namespace the Kubernetes pane shows; namespace "*" is every namespace.',
			parameters: {
				type: "object",
				properties: { kind: { type: "string" }, name: { type: "string" }, namespace: { type: "string" }, context: { type: "string" } },
				required: ["kind"],
			},
		},
		async (input) => {
			const { context, namespace } = await where(input);
			const kind = String(input.kind).toLowerCase();
			if (input.name) {
				const item = hideSecret(await json(["get", kind, input.name, ...scope(kind, namespace)], { context }).then(slim));
				return `${context} / ${namespace}\n${JSON.stringify(item, null, 2).slice(0, 60_000)}`;
			}
			const items = await list({ context, namespace, kind });
			if (items.length === 0) return `No ${kind} in ${namespace} (${context}).`;
			return `${items.length} ${kind} in ${namespace} (${context}):\n${table(kind, items.slice(0, 300))}`;
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "k8s_logs",
			description:
				"The last lines of the logs of a pod, or of every pod of a deployment, statefulset, daemonset or job (each line prefixed with its pod and container); optionally the previous (crashed) container's, and only the lines that contain a text.",
			parameters: {
				type: "object",
				properties: {
					kind: { type: "string", description: "pods (default), deployments, statefulsets, daemonsets, jobs" },
					name: { type: "string" },
					container: { type: "string" },
					previous: { type: "boolean" },
					lines: { type: "number", description: "How many of the last lines (default 200, at most 2000)" },
					grep: { type: "string", description: "Only the lines containing this (case-insensitive)" },
					namespace: { type: "string" },
					context: { type: "string" },
				},
				required: ["name"],
			},
		},
		async (input) => {
			const { context, namespace } = await where(input);
			const kind = String(input.kind || "pods").toLowerCase();
			const tail = Math.min(2000, Number(input.lines) || 200);
			const args = await logArgs({ context, namespace, kind, name: input.name, container: input.container, previous: input.previous === true, tail });
			let out = await text(args, { context });
			if (input.grep) {
				const needle = String(input.grep).toLowerCase();
				out = out.split("\n").filter((line) => line.toLowerCase().includes(needle)).join("\n");
			}
			return out.trim() === "" ? "No log lines." : out.slice(-80_000);
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "k8s_describe",
			description: "kubectl describe for a resource: its settings, state, conditions and recent events.",
			parameters: {
				type: "object",
				properties: { kind: { type: "string" }, name: { type: "string" }, namespace: { type: "string" }, context: { type: "string" } },
				required: ["kind", "name"],
			},
		},
		async (input) => {
			const { context, namespace } = await where(input);
			const kind = String(input.kind).toLowerCase();
			const out = await text(["describe", kind, input.name, ...scope(kind, namespace)], { context });
			return kind === "secrets" || kind === "secret" ? out : out.slice(0, 60_000);
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "k8s_problems",
			description:
				"What is wrong in a namespace: pods that are not running or not ready (CrashLoopBackOff, ImagePullBackOff, Pending, OOMKilled…) with their restarts, workloads short of replicas, and the latest warning events. Start here to find why something does not work.",
			parameters: { type: "object", properties: { namespace: { type: "string" }, context: { type: "string" } }, required: [] },
		},
		async (input) => {
			const { context, namespace } = await where(input);
			const [pods, deployments, statefulsets, events] = await Promise.all(
				["pods", "deployments", "statefulsets", "events"].map((kind) => list({ context, namespace, kind }).catch(() => [])),
			);
			const lines = [`${context} / ${namespace}`];
			const badPods = problems("pods", pods);
			lines.push(badPods.length === 0 ? `All ${pods.length} pods are running and ready.` : `Pods with problems (${badPods.length} of ${pods.length}):`);
			for (const pod of badPods) {
				const restarts = (pod.status?.containerStatuses ?? []).reduce((sum, each) => sum + (each.restartCount ?? 0), 0);
				const detail = (pod.status?.containerStatuses ?? [])
					.map((each) => {
						const waiting = each.state?.waiting;
						const last = each.lastState?.terminated;
						return `${each.name}: ${waiting ? `${waiting.reason}${waiting.message ? ` (${waiting.message.slice(0, 200)})` : ""}` : each.ready ? "ready" : "not ready"}${last ? `, last ended ${last.reason} (exit ${last.exitCode})` : ""}`;
					})
					.join("; ");
				lines.push(`- ${pod.metadata.name}: ${podStatus(pod)}, ${restarts} restarts${detail ? `; ${detail}` : ""}${pod.status?.conditions?.find((each) => each.type === "PodScheduled" && each.status === "False")?.message ? `; ${pod.status.conditions.find((each) => each.type === "PodScheduled").message}` : ""}`);
			}
			const short = [...problems("deployments", deployments).map((item) => ["deployment", item]), ...problems("statefulsets", statefulsets).map((item) => ["statefulset", item])];
			if (short.length > 0) {
				lines.push("Workloads short of replicas:");
				for (const [kind, item] of short) lines.push(`- ${kind}/${item.metadata.name}: ${item.status?.readyReplicas ?? 0}/${item.spec?.replicas ?? 0} ready`);
			}
			const warnings = events.filter((event) => event.type === "Warning").slice(0, 25);
			if (warnings.length > 0) {
				lines.push("Latest warning events:");
				for (const event of warnings) lines.push(`- ${event.involvedObject?.kind}/${event.involvedObject?.name}: ${event.reason}: ${event.message} (x${event.count ?? 1})`);
			}
			return lines.join("\n");
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "k8s_action",
			description:
				"Changes something in Kubernetes: restart (rollout restart) a deployment, statefulset or daemonset; scale a deployment or statefulset; delete a resource (a pod is made again by its owner); run a cronjob now. Refused on contexts that are read-only in Kalem. The user is asked first.",
			parameters: {
				type: "object",
				properties: {
					action: { type: "string", enum: ["restart", "scale", "delete", "run"] },
					kind: { type: "string" },
					name: { type: "string" },
					replicas: { type: "number" },
					namespace: { type: "string" },
					context: { type: "string" },
				},
				required: ["action", "kind", "name"],
			},
			writes: true,
		},
		async (input) => {
			const { context, namespace } = await where(input);
			const out = await action({ context, namespace, kind: String(input.kind).toLowerCase(), name: input.name, action: input.action, replicas: input.replicas });
			post({ type: "refresh" });
			return `${context} / ${namespace}: ${out.trim()}`;
		},
	);
}
