/** SonarQube's (and SonarQube Cloud's) Web API, through `kalem.http.fetch`. */

export const METRICS = [
	"alert_status",
	"bugs",
	"reliability_rating",
	"vulnerabilities",
	"security_rating",
	"security_hotspots",
	"security_review_rating",
	"code_smells",
	"sqale_rating",
	"sqale_index",
	"coverage",
	"duplicated_lines_density",
	"ncloc",
	"new_bugs",
	"new_vulnerabilities",
	"new_code_smells",
	"new_coverage",
	"new_duplicated_lines_density",
	"new_security_hotspots",
];

export const SEVERITIES = ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"];
export const TYPES = ["BUG", "VULNERABILITY", "CODE_SMELL"];

const b64 = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

export function createClient(kalem, { url, token, t }) {
	const base = String(url ?? "").trim().replace(/\/+$/, "");
	if (base === "") throw new Error(t("Set the SonarQube address in the extension's settings."));
	const headers = { Accept: "application/json", ...(token ? { Authorization: `Basic ${b64(`${token}:`)}` } : {}) };

	async function get(path, params = {}, { text = false } = {}) {
		const query = new URLSearchParams();
		for (const [name, value] of Object.entries(params)) {
			if (value === undefined || value === null || value === "" || value === false) continue;
			if (Array.isArray(value) && value.length === 0) continue;
			query.set(name, Array.isArray(value) ? value.join(",") : String(value));
		}
		const address = `${base}${path}${query.size > 0 ? `?${query}` : ""}`;
		let response;
		try {
			response = await kalem.http.fetch(address, { headers, timeoutMs: 30_000 });
		} catch (error) {
			throw new Error(t("SonarQube could not be reached at {0}: {1}", base, error.message));
		}
		if (response.status === 401) throw Object.assign(new Error(t("SonarQube refused the token: set a valid one in the extension's settings.")), { status: 401 });
		if (response.status === 403) throw Object.assign(new Error(t("Your token may not browse this: {0}", path)), { status: 403 });
		if (!response.ok) {
			let message = "";
			try {
				message = JSON.parse(response.body).errors?.map((each) => each.msg).join(" ") ?? "";
			} catch {}
			throw Object.assign(new Error(message || `${response.status} ${response.statusText}: ${path}`), { status: response.status });
		}
		if (text) return response.body;
		try {
			return JSON.parse(response.body);
		} catch {
			throw new Error(t("{0} is not answering as SonarQube does.", base));
		}
	}

	const branchParam = (branch) => (branch ? { branch } : {});

	return {
		base,
		version: () => get("/api/server/version", {}, { text: true }),
		searchProjects: (q) =>
			get("/api/components/search", { qualifiers: "TRK", q: q && q.length >= 2 ? q : undefined, ps: 50 }).then(
				(reply) => reply.components ?? [],
			),
		project: (key) => get("/api/components/show", { component: key }).then((reply) => reply.component),
		branches: (key) => get("/api/project_branches/list", { project: key }).then((reply) => reply.branches ?? []).catch(() => []),
		gate: (key, branch) =>
			get("/api/qualitygates/project_status", { projectKey: key, ...branchParam(branch) }).then((reply) => reply.projectStatus),
		measures: async (key, branch) => {
			const reply = await get("/api/measures/component", { component: key, metricKeys: METRICS, ...branchParam(branch) });
			const out = {};
			for (const measure of reply.component?.measures ?? []) out[measure.metric] = measure.value ?? measure.period?.value ?? measure.periods?.[0]?.value ?? null;
			return out;
		},
		issues: async (key, branch, { page = 1, severities, types, newCode, file, size = 100 } = {}) => {
			const params = {
				resolved: "false",
				ps: size,
				p: page,
				facets: "severities,types",
				s: "FILE_LINE",
				severities,
				types,
				inNewCodePeriod: newCode ? "true" : undefined,
				sinceLeakPeriod: newCode ? "true" : undefined,
				...branchParam(branch),
			};
			const component = file ? `${key}:${file}` : key;
			let reply;
			try {
				reply = await get("/api/issues/search", { components: component, ...params });
			} catch (error) {
				if (error.status !== 400) throw error;
				reply = await get("/api/issues/search", { componentKeys: component, ...params });
			}
			const paths = new Map((reply.components ?? []).map((each) => [each.key, each.path ?? each.longName ?? each.key]));
			const facets = {};
			for (const facet of reply.facets ?? []) facets[facet.property] = Object.fromEntries(facet.values.map((value) => [value.val, value.count]));
			return {
				total: reply.paging?.total ?? reply.total ?? 0,
				facets,
				issues: (reply.issues ?? []).map((issue) => ({
					key: issue.key,
					rule: issue.rule,
					severity: issue.severity ?? impactSeverity(issue.impacts),
					type: issue.type ?? "CODE_SMELL",
					message: issue.message,
					component: issue.component,
					path: paths.get(issue.component) ?? pathOf(issue.component),
					line: issue.line ?? issue.textRange?.startLine ?? null,
					textRange: issue.textRange ?? null,
					effort: issue.effort ?? issue.debt ?? null,
					author: issue.author ?? "",
					tags: issue.tags ?? [],
					created: issue.creationDate ?? null,
					status: issue.issueStatus ?? issue.status,
				})),
			};
		},
		hotspots: async (key, branch) => {
			const reply = await get("/api/hotspots/search", { project: key, status: "TO_REVIEW", ps: 100, ...branchParam(branch) });
			const paths = new Map((reply.components ?? []).map((each) => [each.key, each.path ?? each.key]));
			return {
				total: reply.paging?.total ?? (reply.hotspots ?? []).length,
				hotspots: (reply.hotspots ?? []).map((hotspot) => ({
					key: hotspot.key,
					rule: hotspot.ruleKey,
					probability: hotspot.vulnerabilityProbability,
					category: hotspot.securityCategory,
					message: hotspot.message,
					component: hotspot.component,
					path: paths.get(hotspot.component) ?? pathOf(hotspot.component),
					line: hotspot.line ?? hotspot.textRange?.startLine ?? null,
					textRange: hotspot.textRange ?? null,
				})),
			};
		},
		rule: (key) => get("/api/rules/show", { key }).then((reply) => reply.rule),
		source: (component, branch) => get("/api/sources/raw", { key: component, ...branchParam(branch) }, { text: true }),
		issueUrl: (project, issue, branch) =>
			`${base}/project/issues?id=${encodeURIComponent(project)}&open=${encodeURIComponent(issue)}${branch ? `&branch=${encodeURIComponent(branch)}` : ""}`,
		hotspotUrl: (project, hotspot, branch) =>
			`${base}/security_hotspots?id=${encodeURIComponent(project)}&hotspots=${encodeURIComponent(hotspot)}${branch ? `&branch=${encodeURIComponent(branch)}` : ""}`,
		projectUrl: (project, branch) => `${base}/dashboard?id=${encodeURIComponent(project)}${branch ? `&branch=${encodeURIComponent(branch)}` : ""}`,
	};
}

const pathOf = (component) => {
	const at = String(component ?? "").indexOf(":");
	return at === -1 ? component : component.slice(at + 1);
};

const IMPACT = { BLOCKER: "BLOCKER", HIGH: "CRITICAL", MEDIUM: "MAJOR", LOW: "MINOR", INFO: "INFO" };
const impactSeverity = (impacts) => IMPACT[impacts?.[0]?.severity] ?? "MAJOR";

/** The project key a folder names for SonarQube: sonar-project.properties, Maven, Gradle. */
export async function detectProjectKey(kalem, folder, join) {
	const read = async (name) => {
		const path = join(folder, name);
		return (await kalem.fs.exists(path)) ? kalem.fs.readText(path) : null;
	};
	const properties = await read("sonar-project.properties");
	if (properties) {
		const match = /^\s*sonar\.projectKey\s*[=:]\s*(.+?)\s*$/m.exec(properties);
		if (match) return { key: match[1], from: "sonar-project.properties" };
	}
	const pom = await read("pom.xml");
	if (pom) {
		const own = /<sonar\.projectKey>\s*([^<]+?)\s*<\/sonar\.projectKey>/.exec(pom);
		if (own) return { key: own[1], from: "pom.xml" };
		const withoutParent = pom.replace(/<parent>[\s\S]*?<\/parent>/, "").replace(/<dependencies>[\s\S]*<\/dependencies>/, "").replace(/<build>[\s\S]*<\/build>/, "");
		const group = /<groupId>\s*([^<]+?)\s*<\/groupId>/.exec(withoutParent)?.[1] ?? /<parent>[\s\S]*?<groupId>\s*([^<]+?)\s*<\/groupId>/.exec(pom)?.[1];
		const artifact = /<artifactId>\s*([^<]+?)\s*<\/artifactId>/.exec(withoutParent)?.[1];
		if (group && artifact) return { key: `${group}:${artifact}`, from: "pom.xml" };
	}
	for (const name of ["build.gradle", "build.gradle.kts"]) {
		const gradle = await read(name);
		const match = gradle && /["']?sonar\.projectKey["']?\s*[,=]\s*["']([^"']+)["']/.exec(gradle);
		if (match) return { key: match[1], from: name };
	}
	return null;
}
