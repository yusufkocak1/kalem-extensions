import { saveCaseFile } from "./case-save.js";
import { translator } from "./i18n.js";
import { newId, normalize, resolveRequest, variablesOf } from "./requests.js";
import { createStore } from "./store.js";
import { describeCase, doubts, editSuites, pick } from "./test-edits.js";
import { report, runSuite } from "./testing.js";
import { keepOrder, keepPlaces } from "./suite-groups.js";
import { hostSuites, outlineSuites } from "./suite-host.js";

const MAX_HISTORY = 50;
/** What the history keeps of the extension's 5 MB: a body longer than HISTORY_TEXT is left out of it. */
const HISTORY_BYTES = 2_000_000;
const HISTORY_TEXT = 500_000;
const MAX_TOOL_BODY = 30_000;
const SUITE = "suite:";

export async function activate(kalem) {
	const read = async (key, fallback) => (await kalem.storage.get(key)) ?? fallback;

	async function state() {
		return {
			collection: (await read("collection", [])).map(normalize),
			history: await read("history", []),
			environments: await read("environments", []),
			environment: await read("environment", null),
		};
	}

	async function environmentVars(name) {
		const environments = await read("environments", []);
		const chosen = name ?? (await read("environment", null));
		return variablesOf(environments.find((each) => each.id === chosen || each.name === chosen));
	}

	async function fetchTimed(resolved) {
		const started = performance.now();
		const response = await kalem.http.fetch(resolved.url, {
			method: resolved.method,
			headers: resolved.headers,
			body: resolved.body,
			timeoutMs: 120_000,
		});
		const time = Math.round(performance.now() - started);
		return { response, time, size: new TextEncoder().encode(response.body).byteLength };
	}

	/** Keeps what fits: a history that does not is no reason to hold the answer back. */
	async function remember(entry) {
		let history = [entry, ...(await read("history", []))].slice(0, MAX_HISTORY);
		let bytes = JSON.stringify(history).length;
		while (bytes > HISTORY_BYTES && history.length > 1) bytes -= JSON.stringify(history.pop()).length;
		while (history.length > 0) {
			try {
				await kalem.storage.set("history", history);
				return;
			} catch {
				history = history.slice(0, Math.floor(history.length / 2));
			}
		}
	}

	async function send(raw, environment) {
		const request = normalize(raw);
		const resolved = resolveRequest(request, await environmentVars(environment));
		if (resolved.url === "") throw new Error("Give the request an address.");
		const { response, time, size } = await fetchTimed(resolved);
		const cut = request.body.text.length > HISTORY_TEXT;
		await remember({
			id: `${Date.now()}`,
			at: Date.now(),
			status: response.status,
			time,
			...(cut ? { cut } : {}),
			request: { ...request, id: `h${Date.now()}`, ...(cut ? { body: { ...request.body, text: "" } } : {}) },
		});
		return { ...response, time, size, sent: resolved };
	}

	await kalem.ui.handle("state", state);
	await kalem.ui.handle("send", (input) => send(input?.request ?? {}, input?.environment ?? null));
	await kalem.ui.handle("save", async (raw) => {
		const request = normalize(raw);
		const collection = (await read("collection", [])).map(normalize);
		const at = collection.findIndex((each) => each.id === request.id);
		if (at === -1) collection.push(request);
		else collection[at] = request;
		await kalem.storage.set("collection", collection);
		return state();
	});
	await kalem.ui.handle("import", async (input) => {
		const collection = (await read("collection", [])).map(normalize);
		const same = ({ id: _id, ...request }) => JSON.stringify(request);
		const known = new Set(collection.map(same));
		collection.push(...(Array.isArray(input?.requests) ? input.requests : []).map(normalize).filter((each) => !known.has(same(each))));
		await kalem.storage.set("collection", collection);
		const vars = Array.isArray(input?.environment?.vars) ? input.environment.vars : [];
		if (vars.length > 0) {
			const environments = await read("environments", []);
			const name = String(input.environment.name || "Imported");
			const existing = environments.find((each) => each.name === name);
			if (existing) {
				for (const row of vars)
					if (!existing.vars.some((each) => each.key === row.key)) existing.vars.push(row);
			} else environments.push({ id: `${Date.now().toString(36)}e`, name, vars });
			await kalem.storage.set("environments", environments);
			if ((await read("environment", null)) === null)
				await kalem.storage.set(
					"environment",
					environments.find((each) => each.name === name)?.id ?? null,
				);
		}
		return state();
	});
	await kalem.ui.handle("delete", async (id) => {
		await kalem.storage.set(
			"collection",
			(await read("collection", [])).filter((each) => each.id !== id),
		);
		return state();
	});
	await kalem.ui.handle("clearHistory", async () => {
		await kalem.storage.set("history", []);
		return state();
	});
	await kalem.ui.handle("environments", async (input) => {
		await kalem.storage.set(
			"environments",
			Array.isArray(input?.environments) ? input.environments : [],
		);
		await kalem.storage.set("environment", input?.environment ?? null);
		return state();
	});
	const store = createStore(kalem.storage, async () => {
		const history = await read("history", []);
		if (history.length > 0) await kalem.storage.set("history", history.slice(0, Math.floor(history.length / 2)));
		return history.length > 0;
	});
	async function readSuites() {
		const index = await store.read("suites", []);
		return (await Promise.all(index.map((id) => store.read(`${SUITE}${id}`, null)))).filter((each) => each !== null);
	}
	/** `order`: every suite's id; `changed`: those to write. */
	async function saveSuites({ order, changed }) {
		const before = await readSuites();
		const added = [];
		try {
			for (const suite of changed) {
				if (!before.some((each) => each.id === suite.id)) added.push(suite.id);
				await store.set(`${SUITE}${suite.id}`, suite);
			}
			await store.set("suites", order);
		} catch (error) {
			for (const id of added) await store.remove(`${SUITE}${id}`);
			throw error;
		}
		for (const suite of before)
			if (!order.includes(suite.id)) await store.remove(`${SUITE}${suite.id}`);
	}


	const t = translator(kalem.language);
	const runs = new Map();
	const memory = new Map();
	async function runTests(suite, only = {}, runId = newId()) {
		const state = { stopped: false };
		runs.set(runId, state);
		try {
			return await runSuite(suite, {
				call: async (request) => {
					if (request.url === "") throw new Error(t("Give the request an address."));
					const { response, time, size } = await fetchTimed(request);
					return { ...response, time, size };
				},
				envValues: await environmentVars(null),
				only,
				t,
				memory,
				stopped: () => state.stopped,
				onProgress: (event) => void kalem.ui.post({ type: "test-progress", runId, ...event }),
			});
		} finally {
			runs.delete(runId);
		}
	}
	let editing = Promise.resolve();
	/** Changes a test case and has the pane make the same edits on its own copy, which may be newer. */
	const editTests = (edits) => {
		const input = { ...edits, seed: newId() };
		const task = editing.then(async () => {
			const result = editSuites(await readSuites(), input);
			await saveSuites({ order: result.suites.map((each) => each.id), changed: [result.suite] });
			void kalem.ui.post({ type: "tests-edited", input });
			return result;
		});
		editing = task.catch(() => {});
		return task;
	};
	/** What a run wrote into requests stays in them, as after a run in the pane. */
	async function keepSent(suite, result) {
		for (const each of result.cases) {
			const bodies = Object.assign({}, ...each.steps.map((step) => step.bodies));
			const steps = suite.cases.find((one) => one.id === each.caseId)?.steps ?? [];
			const edits = steps
				.filter((step) => bodies[step.id] !== undefined && bodies[step.id] !== step.body?.text)
				.map((step) => ({ action: "keep_sent", step: step.id, was: step.body?.text, body: bodies[step.id] }));
			if (edits.length > 0) await editTests({ suite: suite.id, testCase: each.caseId, edits });
		}
	}
	/** Where the pane was left, to open there again. */
	await kalem.ui.handle("session", () => read("session", {}));
	await kalem.ui.handle("keepSession", async (session) => {
		await kalem.storage.set("session", session ?? {});
		return null;
	});
	await kalem.ui.handle("suites", readSuites);
	await kalem.ui.handle("saveSuites", async (input) => {
		if (Array.isArray(input?.groups)) await saveGroups(input.groups);
		await saveSuites({ order: input?.order ?? [], changed: input?.changed ?? [] });
		return null;
	});
	const callOf = (step) => `${step.method} ${step.url}`;
	const { readGroups, saveGroups } = await hostSuites(kalem, { store, readSuites, client: "REST", tools: "rest", stepText: callOf });
	await kalem.ui.handle("runTests", (input) => runTests(input?.suite ?? {}, input?.only ?? {}, String(input?.runId ?? newId())));
	/** A project's suites; those imported before under the same name are replaced. */
	await kalem.ui.handle("importTests", async (input) => {
		const name = String(input?.name || "Imported");
		const before = await readSuites();
		const others = before.filter((each) => each.project !== name);
		const taken = new Set(others.map((each) => each.name));
		const named = (Array.isArray(input?.suites) ? input.suites : []).map((suite) => {
			let unique = suite.name;
			for (let n = 2; taken.has(unique); n++) unique = `${suite.name} ${n}`;
			taken.add(unique);
			return { ...suite, name: unique, project: name };
		});
		const changed = keepPlaces(before.filter((each) => each.project === name), named);
		const suites = keepOrder(before, [...others, ...changed]);
		await saveSuites({ order: suites.map((each) => each.id), changed });
		return { suites, first: changed[0]?.id ?? null };
	});
	await kalem.ui.handle("saveCaseFile", (input) => saveCaseFile(kalem, t, input ?? {}));
	await kalem.ui.handle("stopTests", (runId) => {
		const state = runs.get(runId);
		if (state) state.stopped = true;
		return null;
	});

	await kalem.commands.register("open", () => kalem.ui.showPane("client"));

	const describe = (result) => {
		const headers = Object.entries(result.headers)
			.map(([name, value]) => `${name}: ${value}`)
			.join("\n");
		const body =
			result.body.length > MAX_TOOL_BODY
				? `${result.body.slice(0, MAX_TOOL_BODY)}\n… (${result.size} bytes in all)`
				: result.body;
		return `${result.sent.method} ${result.sent.url}\n→ ${result.status} ${result.statusText} in ${result.time} ms, ${result.size} bytes\n\n${headers}\n\n${body}`;
	};

	await kalem.assistant.registerTool(
		{
			name: "rest_request",
			description:
				"Sends an HTTP request with the REST client (as Postman does) and returns the status, headers and body. {{variables}} take the active environment's values. The user is asked before each call.",
			parameters: {
				type: "object",
				properties: {
					method: {
						type: "string",
						enum: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
					},
					url: { type: "string" },
					headers: { type: "object", additionalProperties: { type: "string" } },
					body: { type: "string", description: "The body as text (JSON as a string)." },
				},
				required: ["method", "url"],
			},
			writes: true,
		},
		async (input) => {
			const headers = Object.entries(input?.headers ?? {}).map(([key, value]) => ({
				key,
				value: String(value),
				on: true,
			}));
			const isJson = typeof input?.body === "string" && /^\s*[[{]/.test(input.body);
			const result = await send({
				method: input?.method,
				url: input?.url,
				headers,
				body: input?.body ? { mode: isJson ? "json" : "text", text: input.body } : { mode: "none" },
			});
			return describe(result);
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "rest_saved_requests",
			description:
				"Lists the REST client's saved requests (name, method, address) and its environments.",
			parameters: { type: "object", properties: {}, required: [] },
		},
		async () => {
			const current = await state();
			const requests = current.collection.map(
				(each) => `- ${each.name || "(unnamed)"}: ${each.method} ${each.url}`,
			);
			const environments = current.environments.map(
				(each) =>
					`- ${each.name}${each.id === current.environment ? " (active)" : ""}: ${each.vars.map((row) => row.key).join(", ")}`,
			);
			return `Saved requests:\n${requests.join("\n") || "(none)"}\n\nEnvironments:\n${environments.join("\n") || "(none)"}`;
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "rest_send_saved",
			description:
				"Sends one of the REST client's saved requests by its name. The user is asked before each call.",
			parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
			writes: true,
		},
		async (input) => {
			const saved = (await state()).collection.find((each) => each.name === input?.name);
			if (saved === undefined) return `There is no saved request named "${input?.name}".`;
			return describe(await send(saved));
		},
	);

	/** The saved requests that edits name, for their steps to copy. */
	async function withSaved(edits) {
		const { collection } = await state();
		return (Array.isArray(edits) ? edits : []).map(({ saved, base: _base, ...edit }) => (saved === undefined ? edit : { ...edit, base: pick(collection, saved, "saved request") }));
	}
	await kalem.assistant.registerTool(
		{
			name: "rest_test_suites",
			description:
				"Lists the REST client's test suites, as in SoapUI: each suite's test cases and their steps (HTTP requests with their assertions, property transfers, Groovy scripts, delays), under the groups they are kept in and with the Jira issues and Confluence pages they are linked to.",
			parameters: {
				type: "object",
				properties: {
					suite: { type: "string", description: "Only this suite, by its name" },
					group: { type: "string", description: "Only the suites in this group: its name, or its path as in “Orders / Refunds”" },
				},
			},
		},
		async (input) => {
			const suites = await readSuites();
			if (suites.length === 0) return "There are no test suites yet.";
			return outlineSuites(await readGroups(), suites, callOf, { suite: input?.suite, group: input?.group });
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "rest_run_tests",
			description:
				"Runs one of the REST client's test suites, or one test case of it, and reports each step and failed assertion. Its requests call the services, so the user is asked first.",
			parameters: {
				type: "object",
				properties: {
					suite: { type: "string", description: "The test suite's name." },
					testCase: { type: "string", description: "Only this test case of it." },
				},
				required: ["suite"],
			},
			writes: true,
		},
		async (input) => {
			const suite = (await readSuites()).find((each) => each.name === input?.suite);
			if (!suite) return `There is no test suite named ${input?.suite}.`;
			const only = {};
			if (input?.testCase) {
				const testCase = (suite.cases ?? []).find((each) => each.name === input.testCase);
				if (!testCase) return `${suite.name} has no test case named ${input.testCase}.`;
				only.caseId = testCase.id;
			}
			const result = await runTests(suite, only);
			await keepSent(suite, result);
			return report(result);
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "rest_test_case",
			description:
				"Reads a test case of the REST client's test suites: its properties and its steps in order, with their assertions and property transfers. With a step, that step whole: its body or its Groovy script. Read a step before changing it with rest_edit_tests. ••• stands for a secret.",
			parameters: {
				type: "object",
				properties: {
					suite: { type: "string", description: "The test suite's name." },
					testCase: { type: "string", description: "The test case's name." },
					step: { type: "string", description: "Only this step, whole: its name, or its place from 1." },
				},
				required: ["suite", "testCase"],
			},
		},
		async (input) => {
			const suite = pick(await readSuites(), input?.suite, "test suite");
			const testCase = pick(suite.cases ?? [], input?.testCase, "test case");
			const steps = testCase.steps ?? [];
			return describeCase(suite, { ...testCase, steps }, input?.step === undefined || input.step === "" ? undefined : pick(steps, input.step, "step"));
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "rest_edit_tests",
			description: `Changes a test case of the REST client's test suites, open or not: its steps, assertions, transfers and properties. The user is asked first. All the edits are made, in order, or none. Steps are named by their name, or their place from 1.
Actions:
- add_step: values {type: request | transfer | groovy | delay, name, …the step's fields}, and after or before: a step (last without them); saved: the name of a saved request to copy, with its auth, for a request
- update_step: step, values {the fields to change}
- replace_text: step, find, replace; field body (default), url or script; all: true for every place. Prefer it to sending a whole body.
- move_step: step, after or before; remove_step: step
- add_assertion: step, values {type, …}; update_assertion: step, assertion (its place from 1), values; remove_assertion: step, assertion
- set_property: name, value (null removes it), level TestCase (default) or TestSuite
- update_case: values {name, enabled, stopOnFailure}
Fields of a step: name, enabled; request: method, url, headers {name: value, null removes}, bodyMode (none, json, xml, text, form), body (text or JSON), form {name: value}, assertions [replaces all]; groovy: script; delay: ms; transfer: transfers [replaces all], each {source: a step before it, expression: what to take of its response, target: Request | TestCase | TestSuite, with targetStep and targetPath (a place in that step's body) for Request, else property}.
Assertions: status {codes: "200, 201" or "2xx"}, path {expression, expected}, exists {expression}, header {name, expected}, contains or notContains {token, ignoreCase}, sla {ms}, script {script}.
An expression is a JSONPath ($.users[0].id, $..id, $.users[?(@.name == 'Ada')].id), header:Name for a response's header, or else an XPath. {{name}} in a url, header or body takes a property's or the environment's value. Credentials are set by the user in the REST pane.`,
			parameters: {
				type: "object",
				properties: {
					suite: { type: "string", description: "The test suite's name." },
					testCase: { type: "string", description: "The test case's name." },
					create: { type: "boolean", description: "Make the suite and the test case when there are none of that name." },
					edits: {
						type: "array",
						items: {
							type: "object",
							properties: {
								action: {
									type: "string",
									enum: [
										"add_step",
										"update_step",
										"replace_text",
										"move_step",
										"remove_step",
										"add_assertion",
										"update_assertion",
										"remove_assertion",
										"set_property",
										"update_case",
									],
								},
								step: { type: "string" },
								saved: { type: "string" },
								after: { type: "string" },
								before: { type: "string" },
								values: { type: "object" },
								field: { type: "string", enum: ["body", "url", "script"] },
								find: { type: "string" },
								replace: { type: "string" },
								all: { type: "boolean" },
								assertion: { type: "number" },
								name: { type: "string" },
								value: { type: ["string", "null"] },
								level: { type: "string", enum: ["TestCase", "TestSuite"] },
							},
							required: ["action"],
						},
					},
				},
				required: ["suite", "testCase", "edits"],
			},
			writes: true,
		},
		async (input) => {
			const { suite, testCase, done } = await editTests({
				suite: input?.suite,
				testCase: input?.testCase,
				create: input?.create === true,
				edits: await withSaved(input?.edits),
			});
			return [`${suite.name} › ${testCase.name}: ${done.join("; ")}.`, ...doubts(testCase)].join("\n");
		},
	);
}
