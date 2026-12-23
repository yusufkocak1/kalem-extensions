import { translator } from "./i18n.js";

const MAX_OUTPUT = 32 * 1024 * 1024;
const SKIP = new Set(["node_modules", ".git", "target", "build", "dist", ".idea", "vendor", "charts", ".kalem"]);

export async function activate(kalem) {
	const t = translator(kalem.language);
	const windows = kalem.platform === "win32";
	const sep = windows ? "\\" : "/";
	let contexts = [];
	let current = "";
	let home = null;
	let selected = { context: null, namespace: "", view: "releases", ...((await kalem.storage.get("selected")) ?? {}) };
	const clusters = new Map();
	let nextFile = 0;

	const setting = async (key, fallback) => String((await kalem.settings.get(key)) || fallback).trim() || fallback;
	const post = (message) => kalem.ui.post(message);

	function spawn(command, args, { timeoutMs = 120_000 } = {}) {
		return new Promise((resolve, reject) => {
			let out = "";
			let err = "";
			let pid = null;
			const timer = setTimeout(() => {
				if (pid !== null) void kalem.process.kill(pid);
				reject(new Error(t("{0} did not answer within {1} seconds.", `${command} ${args.filter((arg) => !arg.startsWith("-")).slice(0, 2).join(" ")}`, timeoutMs / 1000)));
			}, timeoutMs);
			kalem.process
				.spawn({ command, args }, (event) => {
					if (event.type === "output") {
						if (event.stream === "stdout") out = out.length < MAX_OUTPUT ? out + event.text : out;
						else err += event.text;
					} else if (event.type === "exit") {
						clearTimeout(timer);
						resolve({ code: event.code, out, err });
					} else if (event.type === "error") {
						clearTimeout(timer);
						reject(new Error(/ENOENT|not found|cannot find/i.test(event.message) ? t("{0} was not found: install it, or set its path in the extension's settings.", command) : event.message));
					}
				})
				.then((id) => (pid = id), (error) => (clearTimeout(timer), reject(error)));
		});
	}

	const problem = (result) =>
		(result.err || result.out)
			.split("\n")
			.filter((line) => line.trim() !== "" && !/^(WARNING|walk\.go|W\d{4} )/.test(line))
			.join("\n")
			.replace(/^Error: /gm, "")
			.trim() || t("It ended with {0}.", result.code);

	const kubeFlag = (context) => (context ? ["--kube-context", context] : []);

	async function helm(args, { context, timeoutMs, allowFail = false } = {}) {
		const result = await spawn(await setting("helm", "helm"), [...kubeFlag(context), ...args], { timeoutMs });
		if (result.code !== 0 && !allowFail) throw new Error(problem(result));
		return result;
	}

	const helmText = async (args, options) => (await helm(args, options)).out;
	async function helmJson(args, options) {
		const out = await helmText([...args, "-o", "json"], options);
		try {
			return JSON.parse(out || "null");
		} catch {
			throw new Error(t("helm did not answer in JSON: {0}", out.slice(0, 200)));
		}
	}

	async function kubectlJson(args, context) {
		const result = await spawn(await setting("kubectl", "kubectl"), [...(context ? ["--context", context] : []), ...args, "-o", "json"], { timeoutMs: 30_000 });
		if (result.code !== 0) throw new Error(problem(result));
		return JSON.parse(result.out);
	}

	// --- Where: contexts and namespaces --------------------------------------------------------

	const productionLike = (name) => /(^|[-_./ ])(prod|production|prd|live)([-_./ ]|$)/i.test(name);
	const readOnlyMap = async () => (await kalem.storage.get("readOnly")) ?? {};

	async function isReadOnly(context) {
		const map = await readOnlyMap();
		return map[context ?? ""] ?? productionLike(context ?? "");
	}

	async function loadContexts() {
		const map = await readOnlyMap();
		try {
			const config = await kubectlJson(["config", "view"]);
			current = config["current-context"] ?? "";
			contexts = (config.contexts ?? []).map((each) => ({
				name: each.name,
				namespace: each.context?.namespace ?? "",
				current: each.name === current,
				readOnly: map[each.name] ?? productionLike(each.name),
			}));
		} catch {
			current = "";
			contexts = [];
		}
		if (contexts.length === 0) contexts = [{ name: "", label: t("The kubeconfig's current context"), namespace: "", current: true, readOnly: map[""] ?? false }];
		return contexts;
	}

	const contextOf = (name) => {
		const wanted = name ?? selected.context ?? current;
		return contexts.find((each) => each.name === wanted) ?? contexts.find((each) => each.current) ?? contexts[0];
	};

	async function cluster(name) {
		const context = contextOf(name);
		if (clusters.has(context.name)) return clusters.get(context.name);
		let namespaces = [];
		for (const kind of ["namespaces", "projects"]) {
			try {
				namespaces = (await kubectlJson(["get", kind], context.name)).items.map((each) => each.metadata.name);
				break;
			} catch {}
		}
		const namespace = context.namespace || (namespaces.includes("default") || namespaces.length === 0 ? "default" : namespaces[0]);
		if (!namespaces.includes(namespace)) namespaces.unshift(namespace);
		const info = { namespaces: [namespace, ...namespaces.filter((each) => each !== namespace).sort()], namespace };
		clusters.set(context.name, info);
		return info;
	}

	async function guard(context) {
		if (await isReadOnly(context)) throw new Error(t("{0} is read-only in Kalem: unlock it in the Helm pane to change anything there.", context || t("This context")));
	}

	const scope = (namespace) => (namespace === "*" ? ["--all-namespaces"] : ["-n", namespace]);

	// --- Files: values written for helm, charts in the open folders -------------------------

	async function homeDir() {
		if (home) return home;
		const result = windows ? await spawn("cmd.exe", ["/d", "/c", "echo %USERPROFILE%"]) : await spawn("/bin/sh", ["-c", 'printf "%s" "$HOME"']);
		home = result.out.trim() || (windows ? "C:\\" : "/tmp");
		return home;
	}

	async function valuesFile(text) {
		const dir = `${(await homeDir()).replace(/[\\/]+$/, "")}${sep}.kalem${sep}helm`;
		await kalem.fs.mkdir(dir);
		const file = `${dir}${sep}values-${++nextFile}.yaml`;
		await kalem.fs.writeText(file, String(text ?? ""));
		return file;
	}

	const forget = (file) => kalem.fs.writeText(file, "").catch(() => {});

	async function localCharts() {
		const folders = await kalem.workspace.folders().catch(() => []);
		const found = [];
		const walk = async (dir, depth) => {
			if (found.length >= 100) return;
			const entries = await kalem.fs.list(dir).catch(() => []);
			const chart = entries.find((entry) => entry.type === "file" && entry.name === "Chart.yaml");
			if (chart) {
				const text = await kalem.fs.readText(`${dir}${sep}Chart.yaml`).catch(() => "");
				const field = (key) => new RegExp(`^${key}:\\s*["']?([^"'\\n#]+?)["']?\\s*$`, "m").exec(text)?.[1] ?? "";
				found.push({ path: dir, name: field("name"), version: field("version"), appVersion: field("appVersion"), description: field("description"), hasDependencies: /^dependencies:/m.test(text), valuesFiles: entries.filter((entry) => entry.type === "file" && /^values.*\.ya?ml$/.test(entry.name)).map((entry) => entry.name) });
			}
			if (depth >= 4) return;
			for (const entry of entries) if (entry.type === "folder" && !SKIP.has(entry.name) && !entry.name.startsWith(".")) await walk(`${dir}${sep}${entry.name}`, depth + 1);
		};
		for (const folder of folders) await walk(folder, 0);
		return found;
	}

	// --- Releases -----------------------------------------------------------------------------

	const where = (input) => ({ context: contextOf(input?.context).name, namespace: String(input?.namespace ?? "").trim() || selected.namespace || "default" });

	async function releases({ context, namespace }) {
		return (await helmJson(["list", "-a", ...scope(namespace)], { context })) ?? [];
	}

	async function status({ context, namespace, release }) {
		return helmJson(["status", release, "-n", namespace], { context });
	}

	async function history({ context, namespace, release }) {
		return ((await helmJson(["history", release, "-n", namespace, "--max", "50"], { context })) ?? []).reverse();
	}

	async function values({ context, namespace, release, all, revision }) {
		return helmText(["get", "values", release, "-n", namespace, "-o", "yaml", ...(all ? ["--all"] : []), ...(revision ? ["--revision", String(revision)] : [])], { context });
	}

	async function manifest({ context, namespace, release, revision }) {
		return helmText(["get", "manifest", release, "-n", namespace, ...(revision ? ["--revision", String(revision)] : [])], { context });
	}

	/** install or upgrade, written to a values file; a dry run gives back what would be applied. */
	async function apply(kind, { context, namespace, release, chart, version, values: text, dryRun, createNamespace, wait }) {
		if (!dryRun) await guard(context);
		if (!String(release ?? "").trim()) throw new Error(t("Give the release a name."));
		if (!String(chart ?? "").trim()) throw new Error(t("Choose the chart."));
		const file = await valuesFile(text);
		try {
			const args = [
				kind,
				release.trim(),
				chart.trim(),
				"-n",
				namespace,
				"-f",
				file,
				...(version ? ["--version", String(version)] : []),
				...(createNamespace && kind === "install" ? ["--create-namespace"] : []),
				...(dryRun ? ["--dry-run"] : []),
				...(wait && !dryRun ? ["--wait", "--timeout", "5m"] : []),
			];
			const reply = await helmJson(args, { context, timeoutMs: wait ? 360_000 : 180_000 });
			if (!dryRun) post({ type: "changed" });
			return { manifest: reply?.manifest ?? "", notes: reply?.info?.notes ?? "", status: reply?.info?.status ?? "", revision: reply?.version ?? null };
		} finally {
			await forget(file);
		}
	}

	/** Where the chart of a release can be found again: repositories and local charts of its name. */
	async function chartSources({ chart }) {
		const name = String(chart ?? "").replace(/-v?\d+\.\d+\.\d+.*$/, "");
		const [found, locals] = await Promise.all([
			helmJson(["search", "repo", name]).catch(() => []),
			localCharts(),
		]);
		return [
			...(found ?? []).filter((each) => each.name.split("/").pop() === name).map((each) => ({ chart: each.name, label: `${each.name} ${each.version}`, version: each.version })),
			...locals.filter((each) => each.name === name).map((each) => ({ chart: each.path, label: t("{0} (this folder)", each.path), version: "" })),
		];
	}

	// --- The panes' calls ------------------------------------------------------------------------

	const ui = (name, handler) => kalem.ui.handle(name, handler);
	await ui("canOpenSettings", () => typeof kalem.ui.openSettings === "function");
	await ui("openSettings", () => kalem.ui.openSettings());
	await ui("state", async () => {
		await loadContexts();
		const version = await helm(["version", "--short"], { allowFail: true }).then((result) => (result.code === 0 ? result.out.trim() : ""), (error) => ({ error: error.message }));
		return { contexts, current, selected, version: typeof version === "string" ? version : "", error: typeof version === "object" ? version.error : "" };
	});
	await ui("cluster", ({ context }) => cluster(context));
	await ui("select", async (next) => {
		selected = { context: next?.context ?? null, namespace: String(next?.namespace ?? ""), view: String(next?.view ?? "releases") };
		await kalem.storage.set("selected", selected);
	});
	await ui("setReadOnly", async ({ context, value }) => {
		const map = await readOnlyMap();
		map[context ?? ""] = value === true;
		await kalem.storage.set("readOnly", map);
		post({ type: "contexts", contexts: await loadContexts() });
	});
	await ui("readOnly", ({ context }) => isReadOnly(context));
	await ui("releases", releases);
	await ui("status", status);
	await ui("history", history);
	await ui("values", values);
	await ui("manifest", manifest);
	await ui("rollback", async ({ context, namespace, release, revision }) => {
		await guard(context);
		const out = (await helmText(["rollback", release, String(revision), "-n", namespace], { context })).trim();
		post({ type: "changed" });
		return out;
	});
	await ui("uninstall", async ({ context, namespace, release, keepHistory }) => {
		await guard(context);
		const out = (await helmText(["uninstall", release, "-n", namespace, ...(keepHistory ? ["--keep-history"] : [])], { context })).trim();
		post({ type: "changed" });
		await kalem.ui.closeEditor(["release", context ?? "", namespace, release].join("|")).catch(() => {});
		return out;
	});
	await ui("upgrade", (input) => apply("upgrade", input));
	await ui("install", (input) => apply("install", input));
	await ui("chartSources", chartSources);
	await ui("repos", async () => {
		const result = await helm(["repo", "list", "-o", "json"], { allowFail: true });
		if (result.code !== 0) {
			if (/no repositories/i.test(result.err)) return [];
			throw new Error(problem(result));
		}
		return JSON.parse(result.out || "[]");
	});
	await ui("repoAdd", async ({ name, url, username, password }) => {
		const out = await helmText(["repo", "add", String(name).trim(), String(url).trim(), ...(username ? ["--username", username] : []), ...(password ? ["--password", password] : [])], { timeoutMs: 120_000 });
		return out.trim();
	});
	await ui("repoRemove", async ({ name }) => (await helmText(["repo", "remove", name])).trim());
	await ui("repoUpdate", async () => (await helmText(["repo", "update"], { timeoutMs: 300_000 })).trim());
	await ui("search", async ({ query }) => (await helmJson(["search", "repo", ...(String(query ?? "").trim() ? [String(query).trim()] : [])])) ?? []);
	await ui("versions", async ({ chart }) => ((await helmJson(["search", "repo", String(chart), "--versions"])) ?? []).filter((each) => each.name === chart));
	await ui("show", async ({ chart, version, what }) => {
		const result = await helm(["show", what === "readme" ? "readme" : what === "chart" ? "chart" : "values", chart, ...(version ? ["--version", version] : [])], { allowFail: what === "readme" });
		return result.code === 0 ? result.out : "";
	});
	await ui("localCharts", () => localCharts());
	await ui("lint", async ({ path, valuesFile: file }) => {
		const result = await helm(["lint", path, ...(file ? ["-f", file] : [])], { allowFail: true });
		return { ok: result.code === 0, text: `${result.out}${result.err}`.trim() };
	});
	await ui("template", async ({ path, release, namespace, valuesFile: file, values: text }) => {
		const extra = text ? await valuesFile(text) : null;
		try {
			const result = await helm(["template", release || "preview", path, "-n", namespace || "default", ...(file ? ["-f", file] : []), ...(extra ? ["-f", extra] : [])], { allowFail: true });
			return { ok: result.code === 0, text: result.code === 0 ? result.out : problem(result) };
		} finally {
			if (extra) await forget(extra);
		}
	});
	await ui("dependencyUpdate", async ({ path }) => {
		const result = await helm(["dependency", "update", path], { allowFail: true, timeoutMs: 300_000 });
		return { ok: result.code === 0, text: `${result.out}${result.err}`.trim() };
	});
	await ui("open", async ({ editor, context, namespace, release, chart, version, path, mode }) => {
		const key = editor === "release" ? ["release", context ?? "", namespace, release].join("|") : editor === "install" ? ["install", context ?? "", namespace, chart ?? path ?? ""].join("|") : ["template", path].join("|");
		const titles = {
			release: release,
			install: t("Install {0}", (chart ?? path ?? "").split(/[\\/]/).pop()),
			template: t("Template: {0}", (path ?? "").split(/[\\/]/).pop()),
		};
		await kalem.ui.openEditor(editor, { key, title: titles[editor], tooltip: [context || t("current context"), namespace, chart ?? path ?? release].filter(Boolean).join(" · "), data: { key, context, namespace, release, chart, version, path, mode, at: Date.now() } });
	});
	await ui("openUrl", (url) => kalem.ui.openExternal(String(url)));

	await kalem.commands.register("open", () => kalem.ui.showPane("helm"));

	// --- The assistant's tools --------------------------------------------------------------------

	const assistantWhere = async (input) => {
		if (contexts.length === 0) await loadContexts();
		const context = contextOf(input?.context ?? undefined).name;
		const namespace = String(input?.namespace ?? "").trim() || (context === selected.context && selected.namespace) || (await cluster(context)).namespace;
		return { context, namespace };
	};
	const label = (context) => context || t("current context");

	await kalem.assistant.registerTool(
		{
			name: "helm_releases",
			description: 'The Helm releases in a namespace (by default the one the Helm pane shows; "*" for every namespace): chart and app version, revision, status (deployed, failed, pending-upgrade…) and when they were last deployed.',
			parameters: { type: "object", properties: { namespace: { type: "string" }, context: { type: "string" } }, required: [] },
		},
		async (input) => {
			const { context, namespace } = await assistantWhere(input);
			const list = await releases({ context, namespace });
			if (list.length === 0) return `No Helm release in ${namespace} (${label(context)}).`;
			return [`${list.length} releases in ${namespace} (${label(context)}):`, ...list.map((each) => `- ${each.name}${namespace === "*" ? ` (${each.namespace})` : ""}: ${each.chart}, app ${each.app_version}, revision ${each.revision}, ${each.status}, updated ${each.updated}`)].join("\n");
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "helm_release",
			description: "A Helm release: its status and notes, the values it was installed with (or all values with the chart's defaults), its revision history, or the Kubernetes manifest it applied (of a revision too).",
			parameters: {
				type: "object",
				properties: {
					name: { type: "string" },
					what: { type: "string", enum: ["status", "values", "all-values", "history", "manifest"] },
					revision: { type: "number" },
					namespace: { type: "string" },
					context: { type: "string" },
				},
				required: ["name"],
			},
		},
		async (input) => {
			const { context, namespace } = await assistantWhere(input);
			const target = { context, namespace, release: input.name, revision: input.revision };
			const what = input.what ?? "status";
			if (what === "values" || what === "all-values") return (await values({ ...target, all: what === "all-values" })).slice(0, 60_000);
			if (what === "manifest") return (await manifest(target)).slice(0, 80_000);
			if (what === "history")
				return (await history(target)).map((each) => `revision ${each.revision}: ${each.status}, ${each.chart} (app ${each.app_version}), ${each.updated}${each.description ? ` — ${each.description}` : ""}`).join("\n");
			const info = await status(target);
			return [`${info.name} in ${info.namespace} (${label(context)}): ${info.info?.status}, revision ${info.version}, chart ${info.chart?.metadata?.name} ${info.chart?.metadata?.version} (app ${info.chart?.metadata?.appVersion ?? "?"})`, `Last deployed: ${info.info?.last_deployed}`, info.info?.description ? `Description: ${info.info.description}` : "", info.info?.notes ? `Notes:\n${info.info.notes}` : ""].filter(Boolean).join("\n");
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "helm_check_chart",
			description: "Checks a Helm chart in the open folders: helm lint, then helm template to render it (optionally with extra values in YAML), so mistakes in templates and values show before installing. Without a path, lists the charts found in the open folders.",
			parameters: { type: "object", properties: { path: { type: "string" }, values: { type: "string", description: "Extra values, YAML" } }, required: [] },
		},
		async (input) => {
			const charts = await localCharts();
			if (!input?.path) return charts.length === 0 ? "No Helm chart (Chart.yaml) in the open folders." : charts.map((each) => `- ${each.path}: ${each.name} ${each.version}${each.appVersion ? ` (app ${each.appVersion})` : ""}`).join("\n");
			const path = charts.find((each) => each.path === input.path || each.name === input.path)?.path ?? (await kalem.fs.resolve(input.path));
			const lint = await helm(["lint", path], { allowFail: true });
			const extra = input.values ? await valuesFile(input.values) : null;
			try {
				const rendered = await helm(["template", "check", path, ...(extra ? ["-f", extra] : [])], { allowFail: true });
				return [`helm lint ${lint.code === 0 ? "passed" : "FAILED"}:`, `${lint.out}${lint.err}`.trim(), "", `helm template ${rendered.code === 0 ? "rendered" : "FAILED"}:`, (rendered.code === 0 ? rendered.out : problem(rendered)).slice(0, 60_000)].join("\n");
			} finally {
				if (extra) await forget(extra);
			}
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "helm_rollback",
			description: "Rolls a Helm release back to an earlier revision (see helm_release with what=history). Refused on contexts that are read-only in Kalem. The user is asked first.",
			parameters: { type: "object", properties: { name: { type: "string" }, revision: { type: "number" }, namespace: { type: "string" }, context: { type: "string" } }, required: ["name", "revision"] },
			writes: true,
		},
		async (input) => {
			const { context, namespace } = await assistantWhere(input);
			await guard(context);
			const out = (await helmText(["rollback", input.name, String(input.revision), "-n", namespace], { context })).trim();
			post({ type: "changed" });
			return `${label(context)} / ${namespace}: ${out}`;
		},
	);
}
