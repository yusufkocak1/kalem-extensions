import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export const SONAR_TOKEN = "squ_test_token";
export const PROJECT = "com.acme:shop";

const ISSUES = [
	{
		key: "AX-1",
		rule: "java:S2259",
		severity: "BLOCKER",
		type: "BUG",
		component: `${PROJECT}:src/main/java/com/acme/OrderService.java`,
		line: 4,
		textRange: { startLine: 4, endLine: 4 },
		message: 'A "NullPointerException" could be thrown; "customer" is nullable here.',
		effort: "10min",
		author: "ayse@example.com",
		tags: ["cwe"],
		creationDate: "2026-11-20T10:00:00+0000",
	},
	{
		key: "AX-2",
		rule: "java:S1192",
		severity: "CRITICAL",
		type: "CODE_SMELL",
		component: `${PROJECT}:src/main/java/com/acme/OrderService.java`,
		line: 7,
		message: 'Define a constant instead of duplicating this literal "NEW" 3 times.',
		effort: "6min",
		tags: [],
	},
	{
		key: "AX-3",
		rule: "java:S2068",
		severity: "MAJOR",
		type: "VULNERABILITY",
		component: `${PROJECT}:src/main/java/com/acme/Config.java`,
		line: 2,
		message: 'Remove this hard-coded password.',
		effort: "30min",
		tags: [],
	},
];

const COMPONENTS = [
	{ key: `${PROJECT}:src/main/java/com/acme/OrderService.java`, path: "src/main/java/com/acme/OrderService.java" },
	{ key: `${PROJECT}:src/main/java/com/acme/Config.java`, path: "src/main/java/com/acme/Config.java" },
];

export async function fakeSonar() {
	const seen: { url: string; authorization: string | undefined }[] = [];
	let held: { text: string; until: Promise<void> } | null = null;
	const server = createServer(async (request, response) => {
		const url = new URL(request.url ?? "/", "http://sonar");
		seen.push({ url: `${url.pathname}${url.search}`, authorization: request.headers.authorization });
		const json = (status: number, value: unknown): void => {
			response.writeHead(status, { "Content-Type": "application/json" });
			response.end(JSON.stringify(value));
		};
		const expected = `Basic ${Buffer.from(`${SONAR_TOKEN}:`).toString("base64")}`;
		if (request.headers.authorization !== expected) return json(401, { errors: [{ msg: "Unauthorized" }] });
		const q = url.searchParams;
		if (held && url.search.includes(held.text)) {
			const { until } = held;
			held = null;
			await until;
		}
		switch (url.pathname) {
			case "/api/server/version":
				response.end("10.7.0");
				return;
			case "/api/components/search":
				return json(200, {
					components: [
						{ key: PROJECT, name: "Shop" },
						{ key: "com.acme:billing", name: "Billing" },
					].filter((each) => !q.get("q") || each.name.toLowerCase().includes(String(q.get("q")).toLowerCase())),
				});
			case "/api/project_branches/list":
				return json(200, { branches: [{ name: "main", isMain: true }, { name: "feature/pay", isMain: false }] });
			case "/api/qualitygates/project_status":
				if (q.get("projectKey") !== PROJECT) return json(404, { errors: [{ msg: `Project '${q.get("projectKey")}' not found` }] });
				return json(200, {
					projectStatus:
						q.get("branch") === "feature/pay"
							? { status: "OK", conditions: [] }
							: {
									status: "ERROR",
									conditions: [
										{ status: "ERROR", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "61.5" },
										{ status: "OK", metricKey: "new_duplicated_lines_density", comparator: "GT", errorThreshold: "3", actualValue: "0.0" },
										{ status: "ERROR", metricKey: "new_reliability_rating", comparator: "GT", errorThreshold: "1", actualValue: "5" },
									],
								},
				});
			case "/api/measures/component":
				return json(200, {
					component: {
						key: PROJECT,
						measures: [
							{ metric: "bugs", value: "1" },
							{ metric: "reliability_rating", value: "5.0" },
							{ metric: "vulnerabilities", value: "1" },
							{ metric: "security_rating", value: "3.0" },
							{ metric: "code_smells", value: "1" },
							{ metric: "sqale_rating", value: "1.0" },
							{ metric: "sqale_index", value: "46" },
							{ metric: "coverage", value: "72.4" },
							{ metric: "duplicated_lines_density", value: "1.2" },
							{ metric: "ncloc", value: "12840" },
							{ metric: "security_hotspots", value: "1" },
							{ metric: "new_coverage", period: { value: "61.5" } },
							{ metric: "new_bugs", period: { value: "1" } },
						],
					},
				});
			case "/api/issues/search": {
				const severities = q.get("severities")?.split(",") ?? [];
				const types = q.get("types")?.split(",") ?? [];
				const component = q.get("components") ?? "";
				const issues = ISSUES.filter(
					(issue) =>
						(severities.length === 0 || severities.includes(issue.severity)) &&
						(types.length === 0 || types.includes(issue.type)) &&
						(component === PROJECT || issue.component === component),
				);
				const count = (key: "severity" | "type", value: string) => ISSUES.filter((issue) => issue[key] === value).length;
				return json(200, {
					paging: { pageIndex: 1, pageSize: 100, total: issues.length },
					issues,
					components: COMPONENTS,
					facets: [
						{ property: "severities", values: ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"].map((val) => ({ val, count: count("severity", val) })) },
						{ property: "types", values: ["BUG", "VULNERABILITY", "CODE_SMELL"].map((val) => ({ val, count: count("type", val) })) },
					],
				});
			}
			case "/api/hotspots/search":
				return json(200, {
					paging: { total: 1 },
					hotspots: [
						{
							key: "HS-1",
							component: `${PROJECT}:src/main/java/com/acme/Config.java`,
							securityCategory: "weak-cryptography",
							vulnerabilityProbability: "MEDIUM",
							line: 3,
							message: "Make sure this weak hash algorithm is not used in a sensitive context here.",
							ruleKey: "java:S4790",
						},
					],
					components: COMPONENTS,
				});
			case "/api/rules/show":
				return json(200, {
					rule: {
						key: q.get("key"),
						name: q.get("key") === "java:S2259" ? "Null pointers should not be dereferenced" : "A rule",
						descriptionSections: [
							{ key: "root_cause", content: '<p>A reference to <code>null</code> should never be dereferenced.</p><script>alert(1)</script><img src="x" onerror="alert(2)">' },
							{ key: "how_to_fix", content: '<h3>Noncompliant</h3><pre>customer.getName();</pre><p>See <a href="https://cwe.mitre.org/data/definitions/476">CWE-476</a>.</p>' },
						],
					},
				});
			case "/api/sources/raw":
				response.end("class Config {\n  String password = \"admin\";\n  MessageDigest md = MessageDigest.getInstance(\"MD5\");\n}\n");
				return;
			default:
				return json(404, { errors: [{ msg: `Unknown url: ${url.pathname}` }] });
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		seen,
		/** Keeps the answer to the next request that has `text` in it back, until the function returned is called. */
		hold: (text: string) => {
			let release = () => {};
			held = { text, until: new Promise<void>((resolve) => (release = resolve)) };
			return release;
		},
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}
