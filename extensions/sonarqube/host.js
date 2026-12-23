import { createClient, detectProjectKey, SEVERITIES, TYPES } from "./client.js";
import { translator } from "./i18n.js";

const SNIPPET = 6;

export async function activate(kalem) {
	const t = translator(kalem.language);
	const sep = kalem.platform === "win32" ? "\\" : "/";
	const join = (...parts) =>
		parts.map((part, index) => (index === 0 ? part.replace(/[\\/]+$/, "") : part.replaceAll("/", sep))).join(sep);

	let folder = null;
	let project = null;
	let branch = "";
	let detected = null;
	let gate = null;
	let timer = null;
	let lastError = "";

	const client = async () =>
		createClient(kalem, { url: await kalem.settings.get("url"), token: await kalem.secrets.get("token"), t });

	const projectStore = () => `project:${folder ?? "-"}`;

	async function load() {
		const folders = await kalem.workspace.folders();
		folder = folders[0] ?? null;
		const saved = (await kalem.storage.get(projectStore())) ?? null;
		detected = folder ? await detectProjectKey(kalem, folder, join).catch(() => null) : null;
		project = saved?.key ?? detected?.key ?? null;
		branch = saved?.branch ?? "";
	}

	async function choose(key, nextBranch = "") {
		project = key || null;
		branch = nextBranch || "";
		await kalem.storage.set(projectStore(), project ? { key: project, branch } : null);
		gate = null;
		await refreshGate();
	}

	async function refreshGate() {
		if (project === null) {
			await kalem.ui.setStatusItem("gate", null);
			return null;
		}
		try {
			const api = await client();
			gate = await api.gate(project, branch);
			lastError = "";
		} catch (error) {
			gate = null;
			lastError = error.message;
		}
		const failing = (gate?.conditions ?? []).filter((each) => each.status === "ERROR");
		await kalem.ui.setStatusItem(
			"gate",
			gate === null
				? { text: "Sonar ?", tooltip: lastError || t("Quality gate unknown"), command: "open" }
				: {
						text: gate.status === "OK" ? `Sonar ✓ ${t("Passed")}` : gate.status === "ERROR" ? `Sonar ✗ ${t("Failed")}` : `Sonar · ${gate.status}`,
						tooltip: [
							`${project}${branch ? ` (${branch})` : ""}`,
							...failing.map((each) => `${each.metricKey}: ${each.actualValue} (${each.comparator} ${each.errorThreshold})`),
						].join("\n"),
						command: "open",
					},
		);
		await kalem.ui.post({ type: "gate", gate, error: lastError });
		return gate;
	}

	async function schedule() {
		clearInterval(timer);
		const minutes = Math.max(1, Number(await kalem.settings.get("refreshMinutes")) || 5);
		timer = setInterval(() => void refreshGate(), minutes * 60_000);
	}

	const needProject = () => {
		if (project === null) throw new Error(t("Choose the SonarQube project first."));
		return project;
	};

	async function localSource(path) {
		if (folder === null || !path) return null;
		const candidates = [join(folder, path)];
		const parts = path.split("/");
		for (let skip = 1; skip < Math.min(parts.length, 3); skip++) candidates.push(join(folder, parts.slice(skip).join("/")));
		for (const candidate of candidates) {
			if (await kalem.fs.exists(candidate)) return { file: candidate, text: await kalem.fs.readText(candidate) };
		}
		return null;
	}

	async function snippetOf(item) {
		const api = await client();
		const local = await localSource(item.path).catch(() => null);
		let text = local?.text ?? null;
		let from = local ? "local" : "server";
		if (text === null) {
			text = await api.source(item.component, branch).catch(() => null);
			if (text === null) from = "none";
		}
		if (text === null || !item.line) return { from, file: local?.file ?? null, lines: [] };
		const all = text.split(/\r?\n/);
		const start = Math.max(1, (item.textRange?.startLine ?? item.line) - SNIPPET);
		const end = Math.min(all.length, (item.textRange?.endLine ?? item.line) + SNIPPET);
		return {
			from,
			file: local?.file ?? null,
			lines: all.slice(start - 1, end).map((code, index) => ({ number: start + index, code })),
		};
	}

	async function details({ kind, item }) {
		const api = await client();
		const [rule, snippet] = await Promise.all([api.rule(item.rule).catch((error) => ({ error: error.message })), snippetOf(item)]);
		return {
			kind,
			item,
			rule,
			snippet,
			url: kind === "hotspot" ? api.hotspotUrl(project, item.key, branch) : api.issueUrl(project, item.key, branch),
		};
	}

	const ui = (name, handler) => kalem.ui.handle(name, handler);
	await ui("canOpenSettings", () => typeof kalem.ui.openSettings === "function");
	await ui("openSettings", () => kalem.ui.openSettings());
	await ui("state", async () => {
		await load();
		const url = String((await kalem.settings.get("url")) ?? "");
		const token = await kalem.secrets.get("token");
		return { folder, project, branch, detected, url, hasToken: Boolean(token), gate, error: lastError };
	});
	await ui("searchProjects", async (q) => (await client()).searchProjects(String(q ?? "")));
	await ui("choose", async ({ key, branch: next }) => {
		await choose(String(key ?? ""), String(next ?? ""));
		return { project, branch, gate };
	});
	await ui("overview", async () => {
		const key = needProject();
		const api = await client();
		const [measures, branches, status] = await Promise.all([api.measures(key, branch), api.branches(key), refreshGate()]);
		if (status === null && lastError) throw new Error(lastError);
		return { measures, branches, gate: status, url: api.projectUrl(key, branch) };
	});
	await ui("issues", async (filters) => (await client()).issues(needProject(), branch, filters ?? {}));
	await ui("hotspots", async () => (await client()).hotspots(needProject(), branch));
	await ui("openDetail", async ({ kind, item }) => {
		await kalem.ui.openEditor("detail", {
			key: item.key,
			title: `${item.path?.split("/").pop() ?? item.key}${item.line ? `:${item.line}` : ""}`,
			tooltip: item.message,
			data: { kind, item },
		});
	});
	await ui("details", details);
	await ui("openUrl", (url) => kalem.ui.openExternal(String(url)));

	await kalem.commands.register("open", () => kalem.ui.showPane("sonar"));
	await kalem.commands.register("refresh", async () => {
		await refreshGate();
		await kalem.ui.post({ type: "refresh" });
	});

	// --- The assistant's tools ------------------------------------------------------------

	await kalem.assistant.registerTool(
		{
			name: "sonar_quality_gate",
			description:
				"The SonarQube quality gate of the project the folder is analysed as: passed or failed, the failing conditions, and its measures (bugs, vulnerabilities, code smells, coverage, duplications, hotspots, also on new code).",
			parameters: { type: "object", properties: {}, required: [] },
		},
		async () => {
			await load();
			const key = needProject();
			const api = await client();
			const [status, measures] = await Promise.all([api.gate(key, branch), api.measures(key, branch)]);
			const conditions = (status?.conditions ?? []).map(
				(each) => `- ${each.status === "ERROR" ? "FAILED" : each.status}: ${each.metricKey} is ${each.actualValue ?? "?"} (fails when ${each.comparator === "LT" ? "below" : "above"} ${each.errorThreshold})`,
			);
			return [
				`Project ${key}${branch ? ` (branch ${branch})` : ""}: quality gate ${status?.status ?? "unknown"}`,
				...conditions,
				"Measures:",
				...Object.entries(measures).map(([metric, value]) => `- ${metric}: ${value}`),
			].join("\n");
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "sonar_issues",
			description:
				"The open SonarQube issues of the project, ordered by file and line: severity, type, rule, file:line and message. Can be narrowed to a file, severities, types or new code.",
			parameters: {
				type: "object",
				properties: {
					file: { type: "string", description: "A path in the project, e.g. src/main/java/com/acme/OrderService.java" },
					severities: { type: "array", items: { type: "string", enum: SEVERITIES } },
					types: { type: "array", items: { type: "string", enum: TYPES } },
					newCode: { type: "boolean", description: "Only issues in new code" },
					max: { type: "number", description: "At most this many (default 50, at most 200)" },
				},
				required: [],
			},
		},
		async (input) => {
			await load();
			const api = await client();
			const result = await api.issues(needProject(), branch, {
				file: input?.file,
				severities: input?.severities,
				types: input?.types,
				newCode: input?.newCode === true,
				size: Math.max(1, Math.min(200, Number(input?.max) || 50)),
			});
			if (result.issues.length === 0) return "No open issues match.";
			return [
				`${result.total} open issues${result.total > result.issues.length ? `, the first ${result.issues.length}` : ""}:`,
				...result.issues.map(
					(issue) => `- ${issue.severity} ${issue.type} ${issue.path}${issue.line ? `:${issue.line}` : ""} [${issue.rule}] ${issue.message}${issue.effort ? ` (${issue.effort})` : ""}`,
				),
			].join("\n");
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "sonar_rule",
			description: "A SonarQube rule's name and description: why it matters and how to fix what it finds (e.g. java:S2259).",
			parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
		},
		async (input) => {
			const rule = await (await client()).rule(String(input?.key ?? ""));
			const html = rule.htmlDesc ?? (rule.descriptionSections ?? []).map((section) => section.content).join("\n");
			const text = html
				.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, "")
				.replace(/<pre>([\s\S]*?)<\/pre>/gi, (whole, code) => `\n\`\`\`\n${code}\n\`\`\`\n`)
				.replace(/<\/?(?:p|h\d|li|ul|ol|br|div)[^>]*>/gi, "\n")
				.replace(/<[^>]+>/g, "")
				.replace(/&lt;/g, "<")
				.replace(/&gt;/g, ">")
				.replace(/&quot;/g, '"')
				.replace(/&#39;/g, "'")
				.replace(/&amp;/g, "&")
				.replace(/\n{3,}/g, "\n\n")
				.trim();
			return `${rule.key}: ${rule.name}\n\n${text}`;
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "sonar_hotspots",
			description: "The SonarQube security hotspots of the project that wait for review: risk, category, file:line and message.",
			parameters: { type: "object", properties: {}, required: [] },
		},
		async () => {
			await load();
			const result = await (await client()).hotspots(needProject(), branch);
			if (result.hotspots.length === 0) return "No security hotspots to review.";
			return result.hotspots
				.map((hotspot) => `- ${hotspot.probability} ${hotspot.category} ${hotspot.path}${hotspot.line ? `:${hotspot.line}` : ""} [${hotspot.rule}] ${hotspot.message}`)
				.join("\n");
		},
	);

	kalem.workspace.onDidChange?.(async () => {
		const before = folder;
		await load();
		if (folder === before) return;
		gate = null;
		await refreshGate();
		await kalem.ui.post({ type: "workspace" }).catch(() => {});
	});

	kalem.settings.onDidChange?.(() => void schedule());

	await load();
	await schedule();
	void refreshGate();
}
