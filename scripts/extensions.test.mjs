import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { SHARED, affected, ownerOf, problems, readRepository, specsOf } from "./extensions.mjs";

const repository = {
	extensions: ["git", "mq", "soap-client", "soap"],
	tests: {
		"git.spec.ts": 'import "./launch.js";',
		"mq.spec.ts": 'import "./launch.js"; import "./fake-mq.js";',
		"soap.spec.ts": 'import "./launch.js"; import "./api.js";',
		"soap-client.spec.ts": 'import "./launch.js"; import "./api.js";',
		"soap-client-import.spec.ts": 'join(here, "fake-ssh")',
		"launch.ts": "",
		"fake-mq.ts": 'import "./wire.js";',
		"wire.ts": "",
		"api.ts": "",
		"fake-ssh": "",
	},
};

test("a spec belongs to the extension with the longest name it starts with", () => {
	assert.equal(ownerOf(repository, "soap-client-import.spec.ts"), "soap-client");
	assert.deepEqual(specsOf(repository, "soap"), ["soap.spec.ts"]);
	assert.deepEqual(problems(repository), []);
	assert.equal(problems({ extensions: ["a"], tests: { "b.spec.ts": "" } }).length, 2);
});

test("a change tests only the extensions it touches", () => {
	assert.deepEqual(affected(repository, ["extensions/mq/ui.js"]), ["mq"]);
	assert.deepEqual(affected(repository, ["tests/soap-client-import.spec.ts", "README.md"]), ["soap-client"]);
	assert.deepEqual(affected(repository, ["tests/fake-mq.ts"]), ["mq"]);
	assert.deepEqual(affected(repository, ["tests/wire.ts"]), ["mq"]);
	assert.deepEqual(affected(repository, ["tests/fake-ssh/Server.java"]), ["soap-client"]);
	assert.deepEqual(affected(repository, ["tests/api.ts"]), ["soap-client", "soap"]);
	assert.deepEqual(affected(repository, ["README.md", "blocked.json", "extensions/removed/ui.js", "tests/removed.spec.ts"]), []);
});

test("what all of them share tests all of them", () => {
	for (const file of ["tests/launch.ts", "package.json", ".github/kalem-ref", "scripts/extensions.mjs", "tests/removed.ts"]) assert.deepEqual(affected(repository, [file]), repository.extensions, file);
});

test("every extension of this repository has tests, and every spec an extension", () => {
	assert.deepEqual(problems(readRepository(resolve(import.meta.dirname, ".."))), []);
});

test("each extension's copy of a shared file is the one in shared/", () => {
	const root = resolve(import.meta.dirname, "..");
	for (const [file, users] of Object.entries(SHARED)) for (const name of users) assert.equal(readFileSync(resolve(root, "extensions", name, file), "utf8"), readFileSync(resolve(root, "shared", file), "utf8"), `extensions/${name}/${file}: change shared/${file} and run "npm run share"`);
});

test("the manifests fit in Settings: a short description in both languages, whole titles, an icon for each pane", () => {
	const root = resolve(import.meta.dirname, "..");
	for (const name of readRepository(root).extensions) {
		const { description, descriptions, contributes } = JSON.parse(readFileSync(resolve(root, "extensions", name, "manifest.json"), "utf8"));
		for (const text of [description, descriptions?.tr]) assert.ok(text && text.length <= 300, `${name}: ${text?.length} characters`);
		for (const { title } of [...(contributes.settings ?? []), ...(contributes.secrets ?? [])]) assert.ok(title.length <= 80, `${name}: ${title}`);
		for (const { icon } of contributes.panes) assert.ok(icon.length > 0 && icon.every((path) => /^[A-Za-z0-9 ,.+-]+$/.test(path)), name);
	}
});

test("every icon has a size of its own, so that one no style sizes does not fill the pane", () => {
	const root = resolve(import.meta.dirname, "..");
	for (const name of readRepository(root).extensions)
		for (const file of readdirSync(resolve(root, "extensions", name)).filter((each) => each.endsWith(".js"))) {
			const [, body] = readFileSync(resolve(root, "extensions", name, file), "utf8").split('"viewBox", "0 0 24 24"');
			if (body) assert.match(body.slice(0, 120), /"width", "16"/, `${name}/${file}`);
		}
});
