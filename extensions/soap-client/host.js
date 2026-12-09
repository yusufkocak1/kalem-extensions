import { applyAuth, authHeaders, normalizeAuth, splitCredentials } from "./auth.js";
import { diffSnapshots, snapshotOf } from "./changes.js";
import { inEnvironment, normalizeEnvironments, valuesOfEnvironment } from "./env.js";
import { translator } from "./i18n.js";
import { normalizePlan, runLoad } from "./loadtest.js";
import { mockRoute, upsertRoute } from "./mock.js";
import { newId, report, runSuite } from "./testing.js";
import { faultOf, readWsdl } from "./wsdl.js";

const MAX_RECENT = 12;
const IMPORTED = "kalem:imported";
const TEXT = "text:";
const MAX_TOOL_BODY = 30_000;
const HISTORY_ENTRIES = 200;
const HISTORY_TEXT = 32_000;
const HISTORY_BYTES = 1_500_000;
const SNAPSHOTS_BYTES = 1_000_000;

export async function activate(kalem) {
	const read = async (key, fallback) => (await kalem.storage.get(key)) ?? fallback;
	const loaded = new Map();

	/** Auth and extra headers kept per WSDL (or per imported request), between sessions. */
	const settingsOf = async (scope) => {
		const kept = (await read("settings", {}))[scope] ?? {};
		return {
			auth: normalizeAuth(kept.auth),
			headers: Array.isArray(kept.headers) ? kept.headers : [],
		};
	};
	const enabledHeaders = (rows) =>
		Object.fromEntries(
			rows.filter((row) => row.on !== false && row.key).map((row) => [row.key, row.value ?? ""]),
		);

	async function fetchText(url, headers = {}) {
		const response = await kalem.http.fetch(url, {
			headers: { Accept: "text/xml, application/xml, */*", ...headers },
			timeoutMs: 60_000,
		});
		if (!response.ok)
			throw new Error(
				`${url}: the server answered ${response.status} ${response.statusText}`.trim(),
			);
		return response.body;
	}

	/** Calls imported from cURL and the like, as a WSDL-shaped list grouped by endpoint. */
	async function importedWorkspace() {
		const ports = new Map();
		for (const item of await read("imported", [])) {
			const group = `${item.version} ${item.endpoint}`;
			if (!ports.has(group)) {
				let name = item.endpoint;
				try {
					name = new URL(item.endpoint).host;
				} catch {
					name = item.endpoint || "—";
				}
				ports.set(group, {
					name,
					version: item.version,
					endpoint: item.endpoint,
					operations: [],
				});
			}
			ports.get(group).operations.push({
				id: item.id,
				name: item.name,
				action: item.action,
				documentation: item.endpoint,
				sample: item.envelope,
				headers: item.headers,
				auth: normalizeAuth(item.auth, item),
			});
		}
		return {
			url: IMPORTED,
			name: "Imported requests",
			imported: true,
			targetNamespace: "",
			services: ports.size === 0 ? [] : [{ name: "Imported", ports: [...ports.values()] }],
		};
	}

	/** The address without `user:pass@`, the pair kept as the WSDL's Basic auth. */
	async function withoutCredentials(address) {
		const split = splitCredentials(address);
		if (split === null) return address;
		const settings = await read("settings", {});
		const kept = settings[split.url] ?? {};
		settings[split.url] = {
			auth: normalizeAuth({ type: "basic", username: split.username, password: split.password }),
			headers: Array.isArray(kept.headers) ? kept.headers : [],
		};
		await kalem.storage.set("settings", settings);
		loaded.delete(split.url);
		return split.url;
	}

	/** Keeps a WSDL's snapshot, dropping the oldest others past the budget; a WSDL loads even if it cannot be kept. */
	async function keepSnapshot(snapshots, address, snapshot) {
		snapshots[address] = snapshot;
		const sizes = Object.fromEntries(
			Object.entries(snapshots).map(([url, each]) => [url, JSON.stringify(each).length]),
		);
		let total = Object.values(sizes).reduce((sum, size) => sum + size, 0);
		const oldestFirst = Object.keys(snapshots)
			.filter((url) => url !== address)
			.sort((a, b) => (snapshots[a].at ?? 0) - (snapshots[b].at ?? 0));
		for (const url of oldestFirst) {
			if (total <= SNAPSHOTS_BYTES) break;
			total -= sizes[url];
			delete snapshots[url];
		}
		try {
			await kalem.storage.set("snapshots", snapshots);
		} catch {
			try {
				await kalem.storage.set("snapshots", { [address]: snapshot });
			} catch {}
		}
	}

	/** A WSDL's services and operations, each with its sample request (as plain data). */
	async function load(url, force = false) {
		let address = String(url ?? "").trim();
		if (address === "") throw new Error("Give the WSDL's address (…?wsdl).");
		address = await withoutCredentials(address);
		if (address === IMPORTED) return importedWorkspace();
		if (!force && loaded.has(address)) return loaded.get(address);
		const isText = address.startsWith(TEXT);
		const kept = await settingsOf(address);
		const access = { ...enabledHeaders(kept.headers), ...authHeaders(kept.auth) };
		const source = isText
			? (await read("wsdlTexts", {}))[address]
			: await fetchText(address, access);
		if (source === undefined)
			throw new Error("This WSDL was imported as text and is not kept any more.");
		const sameHost = (target) => {
			try {
				return new URL(target).origin === new URL(address).origin;
			} catch {
				return false;
			}
		};
		const wsdl = await readWsdl(source, isText ? "" : address, (target) =>
			fetchText(target, sameHost(target) ? access : {}),
		);
		const plain = {
			url: address,
			name: wsdl.name,
			targetNamespace: wsdl.targetNamespace,
			services: wsdl.services.map((service) => ({
				name: service.name,
				ports: service.ports.map((port) => ({
					name: port.name,
					binding: port.binding,
					version: port.version,
					endpoint: port.endpoint,
					operations: port.operations.map((operation) => ({
						name: operation.name,
						action: operation.action,
						documentation: operation.documentation,
						sample: operation.sample(),
						shape: operation.shape(),
					})),
				})),
			})),
		};
		const recent = (await read("recent", [])).filter((each) => each.url !== address);
		recent.unshift({ url: address, name: plain.name });
		try {
			await kalem.storage.set("recent", recent.slice(0, MAX_RECENT));
		} catch {}
		const snapshots = await read("snapshots", {});
		const snapshot = snapshotOf(plain);
		plain.changes = snapshots[address] ? diffSnapshots(snapshots[address], snapshot) : null;
		if (plain.changes === null) {
			const kept = new Set(recent.slice(0, MAX_RECENT).map((each) => each.url));
			for (const url of Object.keys(snapshots)) if (!kept.has(url)) delete snapshots[url];
			await keepSnapshot(snapshots, address, snapshot);
		}
		loaded.set(address, plain);
		return plain;
	}

	const environments = async () => normalizeEnvironments(await read("environments", null));
	/** `environment`: undefined for the active one, "" for none, or an environment's id. */
	const environmentOf = async (wanted) => {
		const store = await environments();
		const id = wanted === undefined ? store.active : String(wanted ?? "");
		return store.list.find((each) => each.id === id) ?? null;
	};

	/** The request as it would go: environment, SOAP headers and auth applied. */
	async function prepare(input) {
		const env = await environmentOf(input?.environment);
		const request = inEnvironment(
			{
				endpoint: String(input?.endpoint ?? "").trim(),
				action: String(input?.action ?? ""),
				envelope: String(input?.envelope ?? ""),
				headers: input?.headers ?? {},
				auth: normalizeAuth(input?.auth, input ?? {}),
			},
			env,
		);
		const split = splitCredentials(request.endpoint);
		if (split !== null) {
			request.endpoint = split.url;
			if (request.auth.type === "none")
				request.auth = normalizeAuth({ type: "basic", username: split.username, password: split.password });
		}
		const version = input?.version === "1.2" ? "1.2" : "1.1";
		const { action } = request;
		const headers = {
			...(version === "1.1"
				? { "Content-Type": "text/xml; charset=utf-8", SOAPAction: `"${action}"` }
				: {
						"Content-Type": `application/soap+xml; charset=utf-8${action ? `; action="${action}"` : ""}`,
					}),
			...request.headers,
		};
		const sent = await applyAuth(request.auth, { headers, envelope: request.envelope });
		return { env, version, request, headers, sent };
	}

	async function record(input, prepared, result) {
		const cut = (text) =>
			text.length > HISTORY_TEXT ? { text: text.slice(0, HISTORY_TEXT), cut: true } : { text, cut: false };
		const envelope = cut(prepared.request.envelope);
		const body = cut(result.body ?? result.error ?? "");
		const headers = Object.fromEntries(
			Object.entries(prepared.sent.headers).map(([key, value]) => [
				key,
				/^(authorization|.*(token|key|secret|password).*)$/i.test(key) ? "•••" : value,
			]),
		);
		const entry = {
			id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
			at: Date.now(),
			source: input.source ?? null,
			environment: prepared.env?.name ?? "",
			version: prepared.version,
			endpoint: prepared.request.endpoint,
			action: prepared.request.action,
			envelope: envelope.text,
			headers,
			status: result.status ?? 0,
			statusText: result.statusText ?? "",
			error: result.error ?? "",
			time: result.time ?? 0,
			size: result.size ?? 0,
			fault: result.fault ?? null,
			responseHeaders: result.headers ?? {},
			body: body.text,
			cut: envelope.cut || body.cut,
		};
		const history = [entry, ...(await read("history", []))].slice(0, HISTORY_ENTRIES);
		let bytes = JSON.stringify(history).length;
		while (bytes > HISTORY_BYTES && history.length > 1) bytes -= JSON.stringify(history.pop()).length;
		await kalem.storage.set("history", history);
		return entry.id;
	}

	async function call(input) {
		const prepared = await prepare(input);
		const { request, sent } = prepared;
		const endpoint = request.endpoint;
		if (endpoint === "") throw new Error("Give the endpoint's address.");
		const started = performance.now();
		let response;
		try {
			response = await kalem.http.fetch(endpoint, {
				method: "POST",
				headers: sent.headers,
				body: sent.envelope,
				timeoutMs: 120_000,
			});
		} catch (error) {
			if (input?.record)
				await record(input, prepared, { error: error.message, time: Math.round(performance.now() - started) });
			throw error;
		}
		const time = Math.round(performance.now() - started);
		const result = {
			...response,
			time,
			size: new TextEncoder().encode(response.body).byteLength,
			fault: faultOf(response.body),
			sentHeaders: sent.headers,
			sentEnvelope: sent.envelope,
			endpoint,
			environment: prepared.env?.name ?? "",
		};
		if (input?.record) result.historyId = await record(input, prepared, result);
		return result;
	}

	const recentList = async () => [
		...((await read("imported", [])).length > 0
			? [{ url: IMPORTED, name: "Imported requests" }]
			: []),
		...(await read("recent", [])),
	];
	await kalem.ui.handle("recent", recentList);
	await kalem.ui.handle("loadText", async (input) => {
		const text = String(input?.text ?? "");
		const name = String(input?.name ?? "").trim() || /name="([^"]+)"/.exec(text)?.[1] || "WSDL";
		const url = `${TEXT}${name}`;
		const texts = await read("wsdlTexts", {});
		texts[url] = text;
		await kalem.storage.set("wsdlTexts", texts);
		return load(url, true);
	});
	await kalem.ui.handle("importCalls", async (input) => {
		const imported = await read("imported", []);
		const ids = [];
		for (const call of Array.isArray(input?.calls) ? input.calls : []) {
			const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
			ids.push(id);
			imported.push({
				id,
				name: String(call.name || "Request"),
				version: call.version === "1.2" ? "1.2" : "1.1",
				endpoint: String(call.endpoint ?? ""),
				action: String(call.action ?? ""),
				envelope: String(call.envelope ?? ""),
				headers: call.headers && typeof call.headers === "object" ? call.headers : {},
				auth: normalizeAuth(call.auth, {
					username: String(call.username ?? ""),
					password: String(call.password ?? ""),
				}),
			});
		}
		await kalem.storage.set("imported", imported);
		return { workspace: await importedWorkspace(), ids };
	});
	await kalem.ui.handle("forgetImported", async (id) => {
		const settings = await read("settings", {});
		delete settings[`${IMPORTED}#${id}`];
		await kalem.storage.set("settings", settings);
		await kalem.storage.set(
			"imported",
			(await read("imported", [])).filter((each) => each.id !== id),
		);
		return importedWorkspace();
	});
	await kalem.ui.handle("forget", async (url) => {
		const settings = await read("settings", {});
		for (const scope of Object.keys(settings))
			if (scope === url || (url === IMPORTED && scope.startsWith(`${IMPORTED}#`)))
				delete settings[scope];
		await kalem.storage.set("settings", settings);
		if (url === IMPORTED) {
			await kalem.storage.set("imported", []);
			return recentList();
		}
		if (String(url).startsWith(TEXT)) {
			const texts = await read("wsdlTexts", {});
			delete texts[url];
			await kalem.storage.set("wsdlTexts", texts);
		}
		await kalem.storage.set(
			"recent",
			(await read("recent", [])).filter((each) => each.url !== url),
		);
		loaded.delete(url);
		return recentList();
	});
	await kalem.ui.handle("load", (input) => load(input?.url, input?.force === true));
	const sep = kalem.platform === "win32" ? "\\" : "/";
	const mocksFile = async () => {
		const folder = (await kalem.workspace.folders())[0];
		if (!folder) return null;
		const base = folder.replace(/[\\/]+$/, "");
		return { dir: `${base}${sep}.kalem`, file: `${base}${sep}.kalem${sep}mocks.json` };
	};
	const readMocks = async (where) => {
		if (!(await kalem.fs.exists(where.file))) return { version: 1, servers: [] };
		try {
			const store = JSON.parse(await kalem.fs.readText(where.file));
			return { ...store, servers: Array.isArray(store.servers) ? store.servers : [] };
		} catch {
			throw new Error("The folder's .kalem/mocks.json could not be read: fix or remove it first.");
		}
	};
	/** The mock servers kept in the folder, for the Mock Server extension. */
	await kalem.ui.handle("mockServers", async () => {
		const where = await mocksFile();
		if (where === null) return { folder: false, servers: [] };
		const store = await readMocks(where);
		return {
			folder: true,
			servers: store.servers.map((each) => ({
				id: each.id,
				name: each.name,
				port: each.port,
				routes: each.routes?.length ?? 0,
			})),
		};
	});
	await kalem.ui.handle("saveMock", async (input) => {
		const where = await mocksFile();
		if (where === null) throw new Error("Open a folder first: mocks are kept in its .kalem/mocks.json.");
		const store = await readMocks(where);
		let server = store.servers.find((each) => each.id === input?.server);
		if (!server) {
			const port = Number(input?.port) || 8089;
			server = {
				id: `s${Date.now().toString(36)}`,
				name: String(input?.serverName || "SOAP mocks"),
				host: "127.0.0.1",
				port,
				proxyTo: "",
				cors: true,
				autoStart: false,
				routes: [],
			};
			store.servers.push(server);
		}
		const { replaced, ...next } = upsertRoute(server, mockRoute(input));
		store.servers = store.servers.map((each) => (each === server ? next : each));
		await kalem.fs.mkdir(where.dir);
		await kalem.fs.writeText(where.file, `${JSON.stringify({ version: 1, ...store }, null, "\t")}\n`);
		return { server: { id: next.id, name: next.name, port: next.port }, replaced: replaced === true };
	});
	/** Takes the WSDL as it is now as the one later loads are compared with. */
	await kalem.ui.handle("acceptChanges", async (url) => {
		const plain = loaded.get(url);
		if (!plain) return null;
		await keepSnapshot(await read("snapshots", {}), url, snapshotOf(plain));
		plain.changes = null;
		return plain;
	});
	await kalem.ui.handle("settings", () => read("settings", {}));
	await kalem.ui.handle("keepSettings", async (input) => {
		const scope = String(input?.scope ?? "");
		if (scope === "") return null;
		const settings = await read("settings", {});
		const headers = Array.isArray(input?.headers) ? input.headers : [];
		const auth = normalizeAuth(input?.auth);
		if (auth.type === "none" && headers.length === 0) delete settings[scope];
		else settings[scope] = { auth, headers };
		await kalem.storage.set("settings", settings);
		return null;
	});
	await kalem.ui.handle("call", call);
	await kalem.ui.handle("prepare", async (input) => {
		const { env, version, request, sent } = await prepare(input);
		return { environment: env?.name ?? "", version, request, headers: sent.headers, envelope: sent.envelope };
	});
	await kalem.ui.handle("environments", environments);
	await kalem.ui.handle("saveEnvironments", async (input) => {
		const store = normalizeEnvironments(input);
		await kalem.storage.set("environments", store);
		return store;
	});
	await kalem.ui.handle("history", async () =>
		(await read("history", [])).map(({ body, envelope, responseHeaders, headers, ...rest }) => rest),
	);
	await kalem.ui.handle("historyEntry", async (id) =>
		(await read("history", [])).find((each) => each.id === id) ?? null,
	);
	await kalem.ui.handle("forgetHistory", async (id) => {
		await kalem.storage.set("history", id ? (await read("history", [])).filter((each) => each.id !== id) : []);
		return null;
	});
	await kalem.ui.handle("envelopes", () => read("envelopes", {}));
	await kalem.ui.handle("keepEnvelope", async (input) => {
		const envelopes = await read("envelopes", {});
		if (input?.text) envelopes[input.key] = input.text;
		else delete envelopes[input?.key];
		await kalem.storage.set("envelopes", envelopes);
		return null;
	});

	const t = translator(kalem.language);
	const runs = new Map();
	async function runTests(suite, only = {}, runId = newId()) {
		const state = { stopped: false };
		runs.set(runId, state);
		try {
			const env = await environmentOf(undefined);
			return await runSuite(suite, {
				call,
				envValues: valuesOfEnvironment(env),
				only,
				t,
				stopped: () => state.stopped,
				onProgress: (event) => void kalem.ui.post({ type: "test-progress", runId, ...event }),
			});
		} finally {
			runs.delete(runId);
		}
	}
	await kalem.ui.handle("suites", () => read("suites", []));
	await kalem.ui.handle("saveSuites", async (suites) => {
		await kalem.storage.set("suites", Array.isArray(suites) ? suites : []);
		return null;
	});
	await kalem.ui.handle("runTests", (input) =>
		runTests(input?.suite ?? {}, input?.only ?? {}, String(input?.runId ?? newId())),
	);
	const loads = new Map();
	/** Many users calling the same request at once; progress is posted as "load-progress". */
	await kalem.ui.handle("loadTest", async (input) => {
		const runId = String(input?.runId ?? newId());
		const prepared = await prepare(input?.request);
		const { request, headers } = prepared;
		if (request.endpoint === "") throw new Error("Give the endpoint's address.");
		const state = { stopped: false };
		loads.set(runId, state);
		const plan = normalizePlan(input?.plan);
		const send = async () => {
			const sent = await applyAuth(request.auth, { headers, envelope: request.envelope });
			const response = await kalem.http.fetch(request.endpoint, {
				method: "POST",
				headers: sent.headers,
				body: sent.envelope,
				timeoutMs: 60_000,
			});
			const fault = faultOf(response.body);
			return fault
				? { ok: false, status: response.status, error: `Fault: ${fault.message || fault.code || "SOAP fault"}`.slice(0, 120) }
				: { ok: response.ok, status: response.status };
		};
		void runLoad({
			plan,
			send,
			stopped: () => state.stopped,
			wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
			onProgress: (event) =>
				void kalem.ui.post({ type: "load-progress", runId, stopped: state.stopped, ...event }),
		})
			.catch((error) => void kalem.ui.post({ type: "load-progress", runId, done: true, error: error.message }))
			.finally(() => loads.delete(runId));
		return { runId, plan, endpoint: request.endpoint, environment: prepared.env?.name ?? "" };
	});
	await kalem.ui.handle("stopLoad", (runId) => {
		const state = loads.get(runId);
		if (state) state.stopped = true;
		return null;
	});
	await kalem.ui.handle("stopTests", (runId) => {
		const state = runs.get(runId);
		if (state) state.stopped = true;
		return null;
	});
	await kalem.commands.register("open", () => kalem.ui.showPane("client"));

	const findOperation = (wsdl, name) => {
		for (const service of wsdl.services) {
			for (const port of service.ports) {
				const operation = port.operations.find((each) => each.name === name);
				if (operation) return { port, operation };
			}
		}
		return null;
	};

	await kalem.assistant.registerTool(
		{
			name: "soap_operations",
			description:
				"Reads a WSDL and lists its services, endpoints, SOAP versions and operations (with their SOAPAction).",
			parameters: {
				type: "object",
				properties: { wsdl: { type: "string", description: "The WSDL's address." } },
				required: ["wsdl"],
			},
		},
		async (input) => {
			const wsdl = await load(input?.wsdl);
			return wsdl.services
				.flatMap((service) =>
					service.ports.map(
						(port) =>
							`${service.name} / ${port.name} (SOAP ${port.version}) at ${port.endpoint}\n${port.operations.map((operation) => `  - ${operation.name}${operation.action ? ` [${operation.action}]` : ""}${operation.documentation ? `: ${operation.documentation}` : ""}`).join("\n")}`,
					),
				)
				.join("\n\n");
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "soap_sample_request",
			description:
				"Returns a sample SOAP envelope for one of a WSDL's operations, made from its schema, to fill in.",
			parameters: {
				type: "object",
				properties: { wsdl: { type: "string" }, operation: { type: "string" } },
				required: ["wsdl", "operation"],
			},
		},
		async (input) => {
			const found = findOperation(await load(input?.wsdl), input?.operation);
			return found === null
				? `There is no operation named ${input?.operation}.`
				: found.operation.sample;
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "soap_call",
			description:
				"Calls a SOAP operation of a WSDL with the envelope given, and returns the response (and its fault, if any). The user is asked before each call.",
			parameters: {
				type: "object",
				properties: {
					wsdl: { type: "string" },
					operation: { type: "string" },
					envelope: { type: "string", description: "The whole SOAP envelope." },
				},
				required: ["wsdl", "operation", "envelope"],
			},
			writes: true,
		},
		async (input) => {
			const found = findOperation(await load(input?.wsdl), input?.operation);
			if (found === null) return `There is no operation named ${input?.operation}.`;
			const kept = await settingsOf(
				found.operation.id === undefined
					? String(input.wsdl).trim()
					: `${IMPORTED}#${found.operation.id}`,
			);
			const result = await call({
				headers: { ...(found.operation.headers ?? {}), ...enabledHeaders(kept.headers) },
				auth: kept.auth.type === "none" ? found.operation.auth : kept.auth,
				version: found.port.version,
				endpoint: found.port.endpoint,
				action: found.operation.action,
				envelope: input.envelope,
				record: true,
				source: {
					wsdl: String(input.wsdl).trim(),
					port: found.port.name,
					operation: found.operation.name,
					operationId: found.operation.id,
				},
			});
			const body =
				result.body.length > MAX_TOOL_BODY
					? `${result.body.slice(0, MAX_TOOL_BODY)}\n…`
					: result.body;
			const fault = result.fault
				? `\nSOAP fault ${result.fault.code}: ${result.fault.message}`
				: "";
			const where = result.environment ? ` (${result.environment}: ${result.endpoint})` : "";
			return `${result.status} ${result.statusText} in ${result.time} ms${where}${fault}\n\n${body}`;
		},
	);

	await kalem.assistant.registerTool(
		{
			name: "soap_test_suites",
			description:
				"Lists the SOAP client's test suites, as in SoapUI: each suite's test cases and their steps (SOAP requests with their assertions, property transfers, delays).",
			parameters: { type: "object", properties: {} },
		},
		async () => {
			const suites = await read("suites", []);
			if (suites.length === 0) return "There are no test suites yet.";
			return suites
				.map(
					(suite) =>
						`${suite.name}\n${(suite.cases ?? [])
							.map(
								(testCase) =>
									`  ${testCase.name}${testCase.disabled ? " (disabled)" : ""}\n${(
										testCase.steps ?? []
									)
										.map(
											(step) =>
												`    - ${step.name} [${step.type}]${step.type === "request" ? ` ${step.endpoint}, ${(step.assertions ?? []).length} assertions` : ""}`,
										)
										.join("\n")}`,
							)
							.join("\n")}`,
				)
				.join("\n\n");
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "soap_run_tests",
			description:
				"Runs one of the SOAP client's test suites, or one test case of it, and reports each step and failed assertion. Its requests call the services, so the user is asked first.",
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
			const suite = (await read("suites", [])).find((each) => each.name === input?.suite);
			if (!suite) return `There is no test suite named ${input?.suite}.`;
			const only = {};
			if (input?.testCase) {
				const testCase = (suite.cases ?? []).find((each) => each.name === input.testCase);
				if (!testCase) return `${suite.name} has no test case named ${input.testCase}.`;
				only.caseId = testCase.id;
			}
			return report(await runTests(suite, only));
		},
	);
}
