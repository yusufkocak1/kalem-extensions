/** What the test suites need of Kalem: where their groups are kept, links to Jira and Confluence, and the assistant. */
import { cleanGroups, groupOf, inOrder, pathOf, suitesWithin } from "./suite-groups.js";
import { linksOf, linkText } from "./suite-links.js";

const GROUPS = "suiteGroups";
const MAX_OFFERED = 20;

const linksLine = (owner, indent) => {
	const links = linksOf(owner.links);
	return links.length === 0 ? "" : `\n${indent}Links: ${links.map(linkText).join("; ")}`;
};
const mark = (each) => (each.disabled ? " (disabled)" : "");

/** `stepText(step)`: what a request step calls. */
export function outlineCase(testCase, stepText, indent = "") {
	const steps = (testCase.steps ?? []).map((step) => `${indent}  - ${step.name} [${step.type}]${mark(step)}${step.type === "request" ? ` ${stepText(step)}, ${(step.assertions ?? []).length} assertions` : ""}`);
	return `${indent}${testCase.name}${mark(testCase)}${linksLine(testCase, `${indent}  `)}\n${steps.join("\n")}`;
}
const outlineSuite = (suite, stepText) => `${suite.name}${linksLine(suite, "  ")}\n${(suite.cases ?? []).map((each) => outlineCase(each, stepText, "  ")).join("\n")}`;

/** The suites under their groups; `suite` and `group` narrow them. */
export function outlineSuites(groups, suites, stepText, { suite = "", group = "" } = {}) {
	const wanted = String(group).trim();
	const inside = groups.filter((each) => each.name === wanted || pathOf(groups, each.id) === wanted);
	if (wanted !== "" && inside.length === 0) return `There is no group “${wanted}”. There are: ${inOrder(groups).map((each) => pathOf(groups, each.id)).join(", ") || "none"}.`;
	let shown = wanted === "" ? suites : inside.flatMap((each) => suitesWithin(groups, suites, each.id));
	if (String(suite).trim() !== "") {
		shown = shown.filter((each) => each.name === String(suite).trim());
		if (shown.length === 0) return `There is no test suite named ${suite}.`;
	}
	if (groups.length === 0) return shown.map((each) => outlineSuite(each, stepText)).join("\n\n");
	return [...inOrder(groups).map((each) => each.id), null]
		.map((id) => ({ id, own: shown.filter((each) => groupOf(groups, each) === id) }))
		.filter(({ own }) => own.length > 0)
		.map(({ id, own }) => `# ${id === null ? "In no group" : `Group ${pathOf(groups, id)}`}\n\n${own.map((each) => outlineSuite(each, stepText)).join("\n\n")}`)
		.join("\n\n");
}

/** `client`: "SOAP" or "REST"; `tools`: the start of its tools' names. */
export async function hostSuites(kalem, { store, readSuites, client, tools, stepText }) {
	const readGroups = async () => cleanGroups(await store.read(GROUPS, []));
	const canPick = typeof kalem.ui.pickLink === "function";
	const canRefer = typeof kalem.assistant.reference === "function";

	const HOW = `Read a test case whole with ${tools}_test_case, change it with ${tools}_edit_tests and run it with ${tools}_run_tests, by these names.`;
	function referenceOf(groups, suites, { groupId, suite, testCase }) {
		if (groupId) {
			const path = pathOf(groups, groupId);
			const own = suitesWithin(groups, suites, groupId);
			const list = own.map((each) => `- ${each.name} (${(each.cases ?? []).length} test cases)${linksLine(each, "  ")}`).join("\n");
			return { label: path, detail: "", text: `The group “${path}” of the ${client} client's test suites. Its suites:\n${list}\n\n${tools}_test_suites with this group lists their test cases and steps. ${HOW}` };
		}
		const path = pathOf(groups, groupOf(groups, suite));
		const where = path === "" ? "" : `, in the group “${path}”`;
		if (testCase)
			return {
				label: `${suite.name} › ${testCase.name}`,
				detail: path,
				text: `A test case of the ${client} client: “${testCase.name}” of the test suite “${suite.name}”${where}.${linksLine(suite, "Suite's ")}\n\n${outlineCase(testCase, stepText)}\n\n${HOW}`,
			};
		return { label: suite.name, detail: path, text: `A test suite of the ${client} client${where}:\n\n${outlineSuite(suite, stepText)}\n\n${HOW}` };
	}
	const fold = (text) => String(text ?? "").toLocaleLowerCase(kalem.language);

	await kalem.ui.handle("suiteGroups", async () => ({ groups: await readGroups(), canPick, canRefer }));
	await kalem.ui.handle("pickTestLink", (purpose) => kalem.ui.pickLink({ purpose: String(purpose ?? "") }));
	await kalem.ui.handle("openTestLink", async (link) => {
		if (canPick) await kalem.ui.openLink(link);
		else await kalem.ui.openExternal(link.url);
		return null;
	});
	await kalem.ui.handle("referToTests", async (at) => {
		const [groups, suites] = [await readGroups(), await readSuites()];
		const suite = suites.find((each) => each.id === at?.suiteId);
		const testCase = suite?.cases.find((each) => each.id === at?.caseId);
		if (at?.groupId || suite) await kalem.assistant.reference(referenceOf(groups, suites, { groupId: at.groupId, suite, testCase }));
		return null;
	});
	if (typeof kalem.assistant.onReferences === "function")
		await kalem.assistant.onReferences(async (query) => {
			const words = fold(query);
			const [groups, suites] = [await readGroups(), await readSuites()];
			const about = (each) => [each.name, ...linksOf(each.links).flatMap((link) => [link.key ?? "", link.title])].some((text) => fold(text).includes(words));
			const found = [
				...inOrder(groups).filter(about).map((each) => ({ groupId: each.id })),
				...suites.filter(about).map((suite) => ({ suite })),
				...(words === "" ? [] : suites.flatMap((suite) => (suite.cases ?? []).filter(about).map((testCase) => ({ suite, testCase })))),
			];
			return found.slice(0, MAX_OFFERED).map((each) => referenceOf(groups, suites, each));
		});
	return { readGroups, saveGroups: (groups) => store.set(GROUPS, cleanGroups(groups)) };
}
