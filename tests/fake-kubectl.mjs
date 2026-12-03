#!/usr/bin/env node
// A stand-in for kubectl in the Kubernetes extension's tests: it answers from the cluster in the
// JSON file FAKE_KUBE_STATE names, writes down what it was asked, and changes that file as kubectl
// would change the cluster.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";

const file = process.env.FAKE_KUBE_STATE;
const state = JSON.parse(readFileSync(file, "utf8"));
const save = () => writeFileSync(file, JSON.stringify(state, null, 2));
const argv = process.argv.slice(2);
appendFileSync(`${file}.calls`, `${JSON.stringify(argv)}\n`);

const flags = {};
const words = [];
let rest = [];
for (let i = 0; i < argv.length; i++) {
	const arg = argv[i];
	if (arg === "--") {
		rest = argv.slice(i + 1);
		break;
	}
	const pair = /^--?([\w-]+)=(.*)$/.exec(arg);
	if (pair) flags[pair[1]] = pair[2];
	else if (["--context", "-n", "--namespace", "-o", "-l", "--field-selector", "-c", "--address", "-f"].includes(arg) && !(arg === "-f" && (words[0] === "logs" || argv[i + 1] === undefined || argv[i + 1].startsWith("-")))) {
		flags[arg.replace(/^-+/, "")] = argv[++i];
	} else if (arg.startsWith("-")) flags[arg.replace(/^-+/, "")] = true;
	else words.push(arg);
}
const context = flags.context ?? state.current;
const namespace = flags.n ?? flags.namespace ?? "default";
const fail = (message) => {
	process.stderr.write(`${message}\n`);
	process.exit(1);
};
const cluster = state.clusters[context];
if (!cluster && words[0] !== "config") fail(`error: context "${context}" does not exist`);
if (cluster?.unreachable && words[0] !== "config") fail(`Unable to connect to the server: dial tcp ${cluster.server}: connect: connection refused`);

const KINDS = { pod: "pods", po: "pods", pods: "pods", deployment: "deployments", deploy: "deployments", deployments: "deployments", service: "services", svc: "services", services: "services", configmaps: "configmaps", secrets: "secrets", events: "events", routes: "routes", nodes: "nodes", statefulsets: "statefulsets", cronjobs: "cronjobs", cronjob: "cronjobs", jobs: "jobs", ingresses: "ingresses" };
const kindOf = (name) => KINDS[name] ?? (cluster?.custom?.[name] ? name : fail(`error: the server doesn't have a resource type "${name}"`));
const itemsOf = (kind, ns) => (kind === "nodes" ? (cluster.nodes ?? []) : ns === "*" ? Object.values(cluster.namespaces).flatMap((each) => each[kind] ?? []) : (cluster.namespaces[ns]?.[kind] ?? []));
const matches = (item) => {
	if (flags.l) return flags.l.split(",").every((pair) => item.metadata.labels?.[pair.split("=")[0]] === pair.split("=")[1]);
	if (flags["field-selector"]) return flags["field-selector"].split(",").every((pair) => {
		const [path, value] = pair.split("=");
		return path.split(".").reduce((value, key) => value?.[key], item) === value;
	});
	return true;
};

function yaml(value, indent = "") {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return value.length === 0 ? "[]" : value.map((each) => `\n${indent}- ${yaml(each, `${indent}  `).replace(/^\n\s*/, "")}`).join("");
	const keys = Object.keys(value);
	if (keys.length === 0) return "{}";
	return keys.map((key) => `\n${indent}${key}: ${typeof value[key] === "object" && value[key] !== null && Object.keys(value[key]).length > 0 ? yaml(value[key], `${indent}  `) : yaml(value[key], `${indent}  `)}`).join("");
}
const output = (value) => {
	if (flags.o === "json") process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
	else if (flags.o === "yaml") process.stdout.write(`${yaml(value).trimStart()}\n`);
	else process.stdout.write(`${value.metadata?.name ?? ""}\n`);
};
const find = (kind, name) => itemsOf(kind, namespace).find((item) => item.metadata.name === name) ?? fail(`Error from server (NotFound): ${kind} "${name}" not found`);

switch (words[0]) {
	case "config": {
		output({
			"current-context": state.current,
			contexts: Object.entries(state.clusters).map(([name, each]) => ({ name, context: { cluster: `${name}-cluster`, user: each.user ?? "dev", ...(each.namespace ? { namespace: each.namespace } : {}) } })),
			clusters: Object.entries(state.clusters).map(([name, each]) => ({ name: `${name}-cluster`, cluster: { server: each.server } })),
		});
		break;
	}
	case "api-versions":
		process.stdout.write(["apps/v1", "batch/v1", "v1", ...(cluster.openshift ? ["route.openshift.io/v1", "project.openshift.io/v1", "apps.openshift.io/v1"] : [])].join("\n") + "\n");
		break;
	case "get": {
		const [, rawKind, name] = words;
		if (rawKind === "namespaces" || rawKind === "projects") {
			if (cluster.forbidNamespaces && rawKind === "namespaces") fail('Error from server (Forbidden): namespaces is forbidden: User "dev" cannot list resource "namespaces"');
			output({ kind: "List", items: Object.keys(cluster.namespaces).map((each) => ({ metadata: { name: each } })) });
			break;
		}
		const kind = kindOf(rawKind);
		if (name) output(find(kind, name));
		else output({ kind: "List", items: itemsOf(kind, flags["all-namespaces"] ? "*" : namespace).filter(matches) });
		break;
	}
	case "describe": {
		const item = find(kindOf(words[1]), words[2]);
		process.stdout.write(`Name:         ${item.metadata.name}\nNamespace:    ${namespace}\nLabels:       ${Object.entries(item.metadata.labels ?? {}).map(([k, v]) => `${k}=${v}`).join(",")}\nEvents:       <from describe>\n`);
		break;
	}
	case "logs": {
		const target = words[1];
		const pods = flags.l ? itemsOf("pods", namespace).filter(matches).map((pod) => pod.metadata.name) : [target];
		const prefix = flags.prefix && (flags.l || !flags.c);
		const linesOf = (pod) => (flags.previous ? (state.previousLogs?.[pod] ?? []) : (state.logs?.[pod] ?? []));
		for (const pod of pods) {
			if (!linesOf(pod) && !state.logs?.[pod]) fail(`Error from server (NotFound): pods "${pod}" not found`);
			for (const line of linesOf(pod).slice(-Number(flags.tail ?? 1000))) process.stdout.write(`${prefix ? `[pod/${pod}/${flags.c ?? "app"}] ` : ""}${flags.timestamps ? "2026-12-03T10:00:00.000000000Z " : ""}${line}\n`);
		}
		if (flags.f) {
			let n = 0;
			setInterval(() => process.stdout.write(`${prefix ? `[pod/${pods[0]}/app] ` : ""}INFO tick ${++n}\n`), 250);
		}
		break;
	}
	case "rollout":
	case "scale":
	case "delete":
	case "create":
	case "replace": {
		state.actions = [...(state.actions ?? []), { context, namespace, words, flags: Object.fromEntries(Object.entries(flags).filter(([key]) => !["context", "n"].includes(key))) }];
		if (words[0] === "replace") state.replaced = readFileSync(flags.f, "utf8");
		if (words[0] === "scale") {
			const [kind, name] = words[1].split("/");
			const item = find(kindOf(kind), name);
			item.spec.replicas = Number(flags.replicas);
			item.status.readyReplicas = Number(flags.replicas);
		}
		if (words[0] === "delete") {
			const list = cluster.namespaces[namespace][kindOf(words[1])];
			list.splice(list.findIndex((item) => item.metadata.name === words[2]), 1);
		}
		save();
		const messages = {
			rollout: () => `${words[2].replace("/", ".apps/")} restarted`,
			scale: () => `${words[1].replace("/", ".apps/")} scaled`,
			delete: () => `${words[1].replace(/s$/, "")} "${words[2]}" deleted`,
			create: () => `job.batch/${words[2]} created`,
			replace: () => "deployment.apps/orders replaced",
		};
		process.stdout.write(`${messages[words[0]]()}\n`);
		break;
	}
	case "port-forward": {
		const [localText, remote] = words[2].split(":");
		const server = createServer((request, response) => response.end(`hello from ${words[1]}:${remote}`));
		server.listen(Number(localText) || 0, "127.0.0.1", () => {
			process.stdout.write(`Forwarding from 127.0.0.1:${server.address().port} -> ${remote}\n`);
		});
		break;
	}
	case "exec": {
		const pod = words[1];
		if (!rest.length) fail("error: you must specify at least one command for the container");
		process.stdout.write(`$ `);
		const lines = createInterface({ input: process.stdin });
		lines.on("line", (line) => {
			const text = line.trim();
			if (text === "exit") process.exit(0);
			if (text === "hostname") process.stdout.write(`${pod}\n`);
			else if (text.startsWith("echo ")) process.stdout.write(`${text.slice(5)}\n`);
			else if (text !== "") process.stdout.write(`sh: ${text}: not found\n`);
			process.stdout.write(`[${flags.c ?? "app"}] $ `);
		});
		lines.on("close", () => process.exit(0));
		break;
	}
	default:
		fail(`error: unknown command "${words[0]}" for "kubectl"`);
}
