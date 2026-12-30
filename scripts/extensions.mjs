#!/usr/bin/env node
/**
 * Which extensions a change touches, and which tests are whose. A spec belongs to the extension
 * whose folder name it starts with: `soap-client-import.spec.ts` to `soap-client`.
 *
 *   changed [base]        the extensions changed since `base` (origin/main), as JSON
 *   pending <index.json>  the extensions whose version is not in that catalog yet, as JSON
 *   all                   every extension, as JSON
 *   test [name…]          runs the tests of the extensions named, or of those changed
 *   share                 copies shared/ into the extensions that use it
 *   published <name> <index.json> <package>
 *                         fails when the version is in the catalog with other contents
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DATA = ["elasticsearch", "kafka", "mq", "nosql", "prometheus", "redis", "s3", "ssh", "terminal"];
const CONNECTED = DATA.filter((name) => name !== "terminal");
const TESTING = ["rest-client", "soap-client"];
/** The files of shared/ and the extensions with a copy, as each is packed and published on its own. */
export const SHARED = {
	"dom.js": DATA,
	"form.js": CONNECTED,
	"plural.js": ["database", "dev-tools", "elasticsearch", "git", "graylog", "helm", "jenkins", "kafka", "kubernetes", "log-viewer", "mock-server", "mq", "nosql", "prometheus", "redis", "run-configurations", "s3", "sonarqube", "ssh", "terminal", "rest-client", "soap-client"],
	"setup.js": ["graylog", "helm", "jenkins", "kubernetes", "sonarqube"],
	"keys.js": ["elasticsearch", "kafka", "mq", "prometheus", "redis", "database", "nosql", "s3", "ssh", "soap-client", "rest-client", "helm", "kubernetes", "graylog"],
	"connections.js": [...CONNECTED, "database"],
	"browser.js": ["s3", "ssh"],
	"file.js": ["s3", "ssh"],
	"layout-json.js": [...DATA, ...TESTING, "helm", "kubernetes", "graylog", "mock-server", "run-configurations", "dev-tools"],
	"common.css": [...DATA, "helm", "kubernetes"],
	...Object.fromEntries(
		["groovy.js", "groovy-dates.js", "groovy-library.js", "groovy-parser.js", "groovy-values.js", "store.js", "soapui-project.js", "case-file.js", "case-save.js", "case-share-ui.js", "case-share-i18n.js", "case-share.css", "beautify.js", "find.js", "find.css", "find-i18n.js", "suite-groups.js", "suite-host.js", "suite-links.js", "suite-tree.css", "suite-tree-i18n.js", "suite-tree.js", "transfer-cards.js", "transfer-cards-i18n.js", "transfer-cards.css"].map((name) => [name, TESTING]),
	),
};

/** The repository as the functions below read it: its extensions and the text of what is in tests/. */
export function readRepository(root) {
	const extensions = readdirSync(join(root, "extensions")).filter((name) => existsSync(join(root, "extensions", name, "manifest.json")));
	const tests = {};
	for (const name of readdirSync(join(root, "tests"))) tests[name] = statSync(join(root, "tests", name)).isFile() ? readFileSync(join(root, "tests", name), "utf8") : "";
	return { extensions, tests };
}

const manifestOf = (root, name) => JSON.parse(readFileSync(join(root, "extensions", name, "manifest.json"), "utf8"));

export function ownerOf({ extensions }, spec) {
	return extensions.filter((name) => spec === `${name}.spec.ts` || spec.startsWith(`${name}-`)).sort((a, b) => b.length - a.length)[0];
}

export const specsOf = (repository, name) => Object.keys(repository.tests).filter((file) => file.endsWith(".spec.ts") && ownerOf(repository, file) === name);

/** Extensions without tests and specs without an extension: neither would ever be run. */
export function problems(repository) {
	return [
		...repository.extensions.filter((name) => specsOf(repository, name).length === 0).map((name) => `extensions/${name} has no tests: add tests/${name}.spec.ts`),
		...Object.keys(repository.tests).filter((file) => file.endsWith(".spec.ts") && !ownerOf(repository, file)).map((file) => `tests/${file} is no extension's: start its name with the extension's folder name`),
	];
}

/** The extensions whose specs use a file or folder of tests/, also through another one. */
function usersOf(repository, entry, seen = new Set()) {
	if (seen.has(entry)) return new Set();
	seen.add(entry);
	if (entry.endsWith(".spec.ts")) return new Set([ownerOf(repository, entry)].filter(Boolean));
	const names = [`"./${entry.replace(/\.ts$/, ".js")}"`, `"${entry}"`];
	const users = Object.keys(repository.tests).filter((file) => names.some((name) => repository.tests[file].includes(name)));
	return new Set(users.flatMap((file) => [...usersOf(repository, file, seen)]));
}

/** The extensions to test for a list of changed files; a file that may matter to all of them gives all. */
export function affected(repository, files) {
	const found = new Set();
	for (const file of files) {
		const [folder, name] = file.split("/");
		if (folder === "shared") continue;
		if (/^[^/]+\.md$|^blocked\.json$|^\.gitignore$/.test(file)) continue;
		if (folder === "extensions") {
			if (repository.extensions.includes(name)) found.add(name);
			continue;
		}
		const users = folder === "tests" ? usersOf(repository, name) : new Set();
		if (users.size === 0 && !(folder === "tests" && name.endsWith(".spec.ts") && !(name in repository.tests))) return [...repository.extensions];
		for (const each of users) found.add(each);
	}
	return repository.extensions.filter((each) => found.has(each));
}

function main([command, ...args]) {
	const root = resolve(fileURLToPath(import.meta.url), "..", "..");
	const repository = readRepository(root);
	const git = (...given) => execFileSync("git", given, { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean);
	const wrong = problems(repository);
	if (wrong.length > 0) throw new Error(wrong.join("\n"));
	const changed = (base = "origin/main") => affected(repository, [...git("diff", "--no-renames", "--name-only", git("merge-base", base, "HEAD")[0]), ...git("ls-files", "--others", "--exclude-standard")]);
	const print = (names) => process.stdout.write(`${JSON.stringify(names)}\n`);

	if (command === "changed") print(changed(args[0]));
	else if (command === "all") print(repository.extensions);
	else if (command === "pending") {
		const published = new Set(JSON.parse(readFileSync(args[0], "utf8")).extensions.map((each) => `${each.id}@${each.version}`));
		print(
			repository.extensions.filter((name) => {
				const { id, version } = manifestOf(root, name);
				return !published.has(`${id}@${version}`);
			}),
		);
	} else if (command === "published") {
		const [name, index, file] = args;
		const { id, version } = manifestOf(root, name);
		const known = JSON.parse(readFileSync(index, "utf8")).extensions.find((each) => each.id === id && each.version === version);
		if (known && known.sha256 !== createHash("sha256").update(readFileSync(file)).digest("hex")) throw new Error(`${id} ${version} is published already with other contents: raise "version" in extensions/${name}/manifest.json.`);
	} else if (command === "test") {
		const names = args.length > 0 ? args : changed();
		const unknown = names.find((name) => !repository.extensions.includes(name));
		if (unknown) throw new Error(`There is no extension ${unknown}.`);
		if (names.length === 0) return process.stdout.write("No extension is changed.\n");
		process.stdout.write(`Testing ${names.join(", ")}\n`);
		const specs = names.flatMap((name) => specsOf(repository, name)).map((file) => `tests/${file.replaceAll(".", "\\.")}$`);
		process.exitCode = spawnSync("npx", ["playwright", "test", ...specs], { cwd: root, stdio: "inherit" }).status ?? 1;
	} else if (command === "share") {
		for (const [file, users] of Object.entries(SHARED)) for (const name of users) copyFileSync(join(root, "shared", file), join(root, "extensions", name, file));
	} else throw new Error("Usage: extensions.mjs changed [base] | pending <index.json> | all | test [name…] | share | published <name> <index.json> <package>");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
	try {
		main(process.argv.slice(2));
	} catch (error) {
		process.stderr.write(`${error.message}\n`);
		process.exitCode = 1;
	}
