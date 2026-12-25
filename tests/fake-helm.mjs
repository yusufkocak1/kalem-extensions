#!/usr/bin/env node
// A stand-in for helm in the Helm extension's tests: releases, their revisions, repositories and
// charts are kept in the JSON file FAKE_HELM_STATE; charts are rendered with a tiny template engine.
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const file = process.env.FAKE_HELM_STATE;
const state = JSON.parse(readFileSync(file, "utf8"));
const save = () => writeFileSync(file, JSON.stringify(state, null, 2));
const argv = process.argv.slice(2);
appendFileSync(`${file}.calls`, `${JSON.stringify(argv)}\n`);

const flags = {};
const words = [];
const files = [];
const VALUED = ["--kube-context", "-n", "--namespace", "-o", "-f", "--values", "--version", "--revision", "--max", "--username", "--password", "--timeout"];
for (let i = 0; i < argv.length; i++) {
	const arg = argv[i];
	if (VALUED.includes(arg)) {
		const value = argv[++i];
		if (arg === "-f" || arg === "--values") files.push(value);
		else flags[arg.replace(/^-+/, "")] = value;
	} else if (arg.startsWith("-")) flags[arg.replace(/^-+/, "").split("=")[0]] = true;
	else words.push(arg);
}
const context = flags["kube-context"] ?? "dev-cluster";
const namespace = flags.n ?? flags.namespace ?? "default";
const fail = (message) => {
	process.stderr.write(`Error: ${message}\n`);
	process.exit(1);
};
// A cluster the network lost: `unreachable` names its context.
if (words[0] === "list" && context === state.unreachable) fail("Kubernetes cluster unreachable");
if (words[0] === "repo" && words[1] === "add" && flags.password === "wrong") fail("401 Unauthorized");
const out = (text) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
const json = (value) => out(JSON.stringify(value));

/** Just enough YAML for values: nested maps of scalars, two spaces a level. */
function parseYaml(text) {
	const root = {};
	const stack = [{ indent: -1, value: root }];
	for (const raw of String(text ?? "").split("\n")) {
		if (!raw.trim() || raw.trim().startsWith("#")) continue;
		const indent = raw.length - raw.trimStart().length;
		const match = /^([\w.-]+):\s*(.*)$/.exec(raw.trim());
		if (!match) continue;
		while (stack.at(-1).indent >= indent) stack.pop();
		const parent = stack.at(-1).value;
		if (match[2] === "") {
			parent[match[1]] = {};
			stack.push({ indent, value: parent[match[1]] });
		} else parent[match[1]] = /^-?\d+$/.test(match[2]) ? Number(match[2]) : match[2].replace(/^["']|["']$/g, "");
	}
	return root;
}
const merge = (a, b) => {
	const outValue = { ...a };
	for (const [key, value] of Object.entries(b)) outValue[key] = value && typeof value === "object" && typeof a[key] === "object" ? merge(a[key], value) : value;
	return outValue;
};
const toYaml = (value, indent = "") =>
	Object.entries(value)
		.map(([key, each]) => (each && typeof each === "object" ? `${indent}${key}:\n${toYaml(each, `${indent}  `)}` : `${indent}${key}: ${each}`))
		.join("\n");
function render(template, release, values) {
	return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (whole, expression) => {
		if (expression === ".Release.Name") return release;
		if (expression === ".Release.Namespace") return namespace;
		if (expression.startsWith(".Values.")) {
			const found = expression.slice(8).split(".").reduce((value, key) => value?.[key], values);
			if (found === undefined) throw new Error(`template: ${expression}: nil pointer evaluating interface {}.${expression.split(".").pop()}`);
			return String(found);
		}
		return whole;
	});
}

const where = () => {
	state.releases[context] ??= {};
	state.releases[context][namespace] ??= {};
	return state.releases[context][namespace];
};
const releaseOf = (name) => where()[name] ?? fail(`release: not found`);
const latest = (release) => release.revisions.at(-1);
const row = (name, release, ns = namespace) => {
	const last = latest(release);
	return { name, namespace: ns, revision: String(last.revision), updated: last.updated, status: last.status, chart: last.chart, app_version: last.app_version };
};
const now = () => "2026-12-03 10:00:00.000000 +0000 UTC";

function chartSource(name, version) {
	if (existsSync(join(name, "Chart.yaml"))) {
		const chart = parseYaml(readFileSync(join(name, "Chart.yaml"), "utf8"));
		const templates = readdirSync(join(name, "templates")).filter((each) => each.endsWith(".yaml")).map((each) => readFileSync(join(name, "templates", each), "utf8")).join("\n---\n");
		return { name: chart.name, version: chart.version, appVersion: String(chart.appVersion ?? ""), values: readFileSync(join(name, "values.yaml"), "utf8"), template: templates, readme: "" };
	}
	const chart = state.charts.find((each) => each.name === name && (!version || each.version === version)) ?? fail(`chart "${name}"${version ? ` version "${version}"` : ""} not found`);
	return { ...chart, name: name.split("/").pop() };
}

function apply(kind) {
	const [, name, chartName] = words;
	const chart = chartSource(chartName, flags.version);
	const values = files.reduce((all, path) => merge(all, parseYaml(readFileSync(path, "utf8"))), parseYaml(chart.values));
	let manifest;
	try {
		manifest = render(chart.template, name, values);
	} catch (error) {
		fail(`${kind === "install" ? "INSTALLATION" : "UPGRADE"} FAILED: ${error.message}`);
	}
	const releases = where();
	if (kind === "install" && releases[name]) fail("INSTALLATION FAILED: cannot re-use a name that is still in use");
	if (kind === "upgrade" && !releases[name]) fail(`UPGRADE FAILED: "${name}" has no deployed releases`);
	const revision = kind === "install" ? 1 : latest(releases[name]).revision + 1;
	const userValues = files.map((path) => readFileSync(path, "utf8")).join("\n");
	const entry = { revision, updated: now(), status: "deployed", chart: `${chart.name}-${chart.version}`, app_version: chart.appVersion, description: kind === "install" ? "Install complete" : "Upgrade complete", manifest, values: userValues };
	if (!flags["dry-run"]) {
		if (kind === "install") releases[name] = { notes: `Thank you for installing ${chart.name}.`, revisions: [entry] };
		else {
			for (const each of releases[name].revisions) if (each.status === "deployed") each.status = "superseded";
			releases[name].revisions.push(entry);
		}
		save();
	}
	json({ name, namespace, version: revision, info: { status: flags["dry-run"] ? "pending-install" : "deployed", notes: `Thank you for installing ${chart.name}.` }, chart: { metadata: { name: chart.name, version: chart.version } }, manifest });
}

switch (words[0]) {
	case "version":
		out("v3.16.2+g13654a5");
		break;
	case "list": {
		const rows = flags["all-namespaces"]
			? Object.entries(state.releases[context] ?? {}).flatMap(([ns, releases]) => Object.entries(releases).map(([name, release]) => row(name, release, ns)))
			: Object.entries(where()).map(([name, release]) => row(name, release));
		json(rows);
		break;
	}
	case "status": {
		const release = releaseOf(words[1]);
		const last = latest(release);
		json({ name: words[1], namespace, version: last.revision, info: { status: last.status, first_deployed: "2026-11-01T09:00:00Z", last_deployed: "2026-12-02T15:30:00Z", description: last.description, notes: release.notes }, chart: { metadata: { name: last.chart.replace(/-[\d.]+$/, ""), version: last.chart.match(/[\d.]+$/)[0], appVersion: last.app_version, description: "Orders service" } } });
		break;
	}
	case "history":
		json(releaseOf(words[1]).revisions.map((each) => ({ revision: each.revision, updated: each.updated, status: each.status, chart: each.chart, app_version: each.app_version, description: each.description })));
		break;
	case "get": {
		const release = releaseOf(words[2]);
		const revision = flags.revision ? release.revisions.find((each) => each.revision === Number(flags.revision)) ?? fail("release: not found") : latest(release);
		if (words[1] === "manifest") out(revision.manifest);
		else if (words[1] === "values") out(flags.all ? toYaml(merge(parseYaml(release.defaults ?? ""), parseYaml(revision.values))) : revision.values || "null");
		break;
	}
	case "rollback": {
		const release = releaseOf(words[1]);
		const to = release.revisions.find((each) => each.revision === Number(words[2])) ?? fail(`release has no ${words[2]} version`);
		for (const each of release.revisions) if (each.status === "deployed") each.status = "superseded";
		release.revisions.push({ ...to, revision: latest(release).revision + 1, status: "deployed", description: `Rollback to ${to.revision}`, updated: now() });
		save();
		out("Rollback was a success! Happy Helming!");
		break;
	}
	case "uninstall":
		releaseOf(words[1]);
		delete where()[words[1]];
		save();
		out(`release "${words[1]}" uninstalled`);
		break;
	case "upgrade":
		apply("upgrade");
		break;
	case "install":
		apply("install");
		break;
	case "repo": {
		if (words[1] === "list") {
			if (state.repos.length === 0) fail("no repositories to show");
			json(state.repos);
		} else if (words[1] === "add") {
			state.repos.push({ name: words[2], url: words[3] });
			save();
			out(`"${words[2]}" has been added to your repositories`);
		} else if (words[1] === "remove") {
			state.repos = state.repos.filter((each) => each.name !== words[2]);
			save();
			out(`"${words[2]}" has been removed from your repositories`);
		} else if (words[1] === "update") out("Hang tight while we grab the latest from your chart repositories...\nUpdate Complete. ⎈Happy Helming!⎈");
		break;
	}
	case "search": {
		const keyword = (words[2] ?? "").toLowerCase();
		const repos = new Set(state.repos.map((each) => each.name));
		const found = state.charts.filter((each) => repos.has(each.name.split("/")[0]) && (!keyword || each.name.toLowerCase().includes(keyword)));
		const shown = flags.versions ? found : found.filter((each, index) => found.findIndex((other) => other.name === each.name) === index);
		json(shown.map((each) => ({ name: each.name, version: each.version, app_version: each.appVersion, description: each.description })));
		break;
	}
	case "show": {
		const chart = chartSource(words[2], flags.version);
		out(words[1] === "values" ? chart.values : words[1] === "readme" ? chart.readme || "# No README" : `name: ${chart.name}\nversion: ${chart.version}`);
		break;
	}
	case "lint": {
		const path = words[1];
		out(`==> Linting ${path}`);
		try {
			const chart = chartSource(path);
			const values = files.reduce((all, each) => merge(all, parseYaml(readFileSync(each, "utf8"))), parseYaml(chart.values));
			render(chart.template, "lint", values);
			out("[INFO] Chart.yaml: icon is recommended\n\n1 chart(s) linted, 0 chart(s) failed");
		} catch (error) {
			out(`[INFO] Chart.yaml: icon is recommended\n[ERROR] templates/: ${error.message}\n\nError: 1 chart(s) linted, 1 chart(s) failed`);
			process.exit(1);
		}
		break;
	}
	case "template": {
		const [, name, path] = words;
		const chart = chartSource(path);
		const values = files.reduce((all, each) => merge(all, parseYaml(readFileSync(each, "utf8"))), parseYaml(chart.values));
		try {
			out(`---\n# Source: ${chart.name}/templates/deployment.yaml\n${render(chart.template, name, values)}`);
		} catch (error) {
			fail(error.message);
		}
		break;
	}
	case "dependency":
		out(`Hang tight while we grab the latest from your chart repositories...\nSaving 1 charts\nDownloading postgresql from repo https://charts.example.com\nDeleting outdated charts`);
		break;
	default:
		fail(`unknown command "${words[0]}" for "helm"`);
}
