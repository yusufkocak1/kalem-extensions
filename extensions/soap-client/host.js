import { applyAuth, authHeaders, normalizeAuth, splitCredentials } from "./auth.js";
import { diffSnapshots, snapshotOf } from "./changes.js";
import { inEnvironment, normalizeEnvironments, valuesOfEnvironment } from "./env.js";
import { saveCaseFile } from "./case-save.js";
import { translator } from "./i18n.js";
import { normalizePlan, runLoad } from "./loadtest.js";
import { mockRoute, upsertRoute } from "./mock.js";
import { createStore } from "./store.js";
import { fillIn } from "./inline.js";
import { describeCase, doubts, editSuites, pick } from "./test-edits.js";
import { newId, report, requestScope, runSuite, withoutWrittenReturns } from "./testing.js";
import { faultOf, readWsdl } from "./wsdl.js";
import { keepOrder, keepPlaces } from "./suite-groups.js";
import { hostSuites, outlineSuites } from "./suite-host.js";

const MAX_RECENT = 100;
const IMPORTED = "kalem:imported";
const PROJECT = `${IMPORTED}/`;
const WSDL = "wsdl:";
const SUITE = "suite:";
const TEXT = "text:";
const MAX_TOOL_BODY = 30_000;
const HISTORY_ENTRIES = 200;
const HISTORY_TEXT = 32_000;
const HISTORY_BYTES = 3_000_000;

export async function activate(kalem) {
	const store = createStore(kalem.storage, makeRoom);
	const { read, update } = store;
	const loaded = new Map();

	/** Drops what can be got again (WSDLs kept to open at once, what they were compared with), then old calls. */
	async function makeRoom(wanted) {
		const spare = (await store.keys()).find(
			(key) => key !== wanted && (key.startsWith(WSDL) || key === "snapshots"),
		);
		if (spare !== undefined) {
			await kalem.storage.set(spare, null);
			store.drop(spare);
			return true;
		}
		const history = await read("history", []);
		if (wanted === "history" || history.length === 0) return false;
		await store.set("history", history.slice(0, Math.floor(history.length / 2)));
		return true;
	}
	const isImported = (url) => url === IMPORTED || String(url).startsWith(PROJECT);
	const projectOf = (url) => (url === IMPORTED ? "" : url.slice(PROJECT.length));
	const without = (map, drop) =>
		Object.fromEntries(Object.entries(map).filter(([key]) => !drop(key)));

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
	async function importedWorkspace(url = IMPORTED) {
		const project = projectOf(url);
		const ports = new Map();
		for (const item of await read("imported", [])) {
			if ((item.project ?? "") !== project) continue;
			const group = `${item.group ?? ""} ${item.version} ${item.endpoint}`;
			if (!ports.has(group)) {
				let name = item.group || item.endpoint;
				try {
					if (!item.group) name = new URL(item.endpoint).host;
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
				sample: project === "" ? item.envelope : withoutWrittenReturns(item.envelope),
				headers: item.headers,
				auth: normalizeAuth(item.auth, item),
			});
		}
		return {
			url,
			name: project || "Imported requests",
			imported: true,
			targetNamespace: "",
			services: ports.size === 0 ? [] : [{ name: project || "Imported", ports: [...ports.values()] }],
		};
	}

	/** The address without `user:pass@`, the pair kept as the WSDL's Basic auth. */
	async function withoutCredentials(address) {
		const split = splitCredentials(address);
		if (split === null) return address;
		await update("settings", {}, (settings) => ({
			...settings,
			[split.url]: {
				auth: normalizeAuth({ type: "basic", username: split.username, password: split.password }),
				headers: Array.isArray(settings[split.url]?.headers) ? settings[split.url].headers : [],
			},
		}));
		loaded.delete(split.url);
		return split.url;
	}

	/** A WSDL loads even when it cannot be kept: it is then read from its address the next time. */
	async function keepLoaded(address, plain) {
		loaded.set(address, plain);
		await store.set(`${WSDL}${address}`, plain).catch(() => {});
	}

	const keepSnapshot = (address, snapshot) =>
		update("snapshots", {}, (snapshots) => ({ ...snapshots, [address]: snapshot })).catch(() => {});

	/** A WSDL's services and operations, each with its sample request (as plain data). */
	async function load(url, force = false) {
		let address = String(url ?? "").trim();
		if (address === "") throw new Error("Give the WSDL's address (…?wsdl).");
		address = await withoutCredentials(address);
		if (isImported(address)) return importedWorkspace(address);
		if (!force) {
			const known = loaded.get(address) ?? (await read(`${WSDL}${address}`, null));
			if (known !== null) {
				loaded.set(address, known);
				return known;
			}
		}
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
			loadedAt: Date.now(),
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
		const known = await read("recent", []);
		await update("recent", [], (recent) =>
			recent.some((each) => each.url === address)
				? recent.map((each) => (each.url === address ? { url: address, name: plain.name } : each))
				: [{ url: address, name: plain.name }, ...recent].slice(0, MAX_RECENT),
		).catch(() => {});
		const stillListed = new Set((await read("recent", [])).map((each) => each.url));
		for (const each of known) if (!stillListed.has(each.url)) await store.remove(`${WSDL}${each.url}`);
		const before = (await read("snapshots", {}))[address];
		const snapshot = snapshotOf(plain);
		plain.changes = before ? diffSnapshots(before, snapshot) : null;
		if (plain.changes === null) await keepSnapshot(address, snapshot);
		await keepLoaded(address, plain);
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
		const values = valuesOfEnvironment(env);
		// A test step's request comes filled in; a `${=…}` left there is a text of its own.
		const scope = input?.filled ? { env: values } : requestScope(values, { t });
		const request = await inEnvironment(
			{
				endpoint: String(input?.endpoint ?? "").trim(),
				action: String(input?.action ?? ""),
				envelope: String(input?.envelope ?? ""),
				headers: input?.headers ?? {},
				auth: normalizeAuth(input?.auth, input ?? {}),
			},
			env,
			(text) => fillIn(text, scope),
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
		await update("history", [], (kept) => {
			const history = [entry, ...kept].slice(0, HISTORY_ENTRIES);
			let bytes = JSON.stringify(history).length;
			while (bytes > HISTORY_BYTES && history.length > 1)
				bytes -= JSON.stringify(history.pop()).length;
			return history;
		}).catch(() => {});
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

	const recentList = async () => {
		const projects = [...new Set((await read("imported", [])).map((each) => each.project ?? ""))];
		return [
			...projects.map((name) => ({
				url: name === "" ? IMPORTED : `${PROJECT}${name}`,
				name: name || "Imported requests",
			})),
			...(await read("recent", [])),
		];
	};
	await kalem.ui.handle("recent", recentList);
	await kalem.ui.handle("loadText", async (input) => {
		const text = String(input?.text ?? "");
		const name = String(input?.name ?? "").trim() || /name="([^"]+)"/.exec(text)?.[1] || "WSDL";
		const url = `${TEXT}${name}`;
		await update("wsdlTexts", {}, (texts) => ({ ...texts, [url]: text }));
		return load(url, true);
	});
	const importedCall = (call, project = "") => ({
		id: newId(),
		...(project === "" ? {} : { project, group: String(call.group ?? "") }),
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
	await kalem.ui.handle("importCalls", async (input) => {
		const added = (Array.isArray(input?.calls) ? input.calls : []).map((call) => importedCall(call));
		await update("imported", [], (imported) => [...imported, ...added]);
		return { workspace: await importedWorkspace(), ids: added.map((each) => each.id) };
	});

	/** What was typed into requests, and their auth and headers, for requests that are gone. */
	async function forgetRequests(url, scopes) {
		const ids = new Set(scopes);
		await update("settings", {}, (settings) => without(settings, (scope) => ids.has(scope)));
		const ofThem = (key) =>
			key.startsWith(`${url}#`) &&
			(ids.has(url) || ids.has(`${IMPORTED}#${key.slice(key.lastIndexOf("#") + 1)}`));
		await update("envelopes", {}, (envelopes) => without(envelopes, ofThem));
		await update("targets", {}, (targets) => without(targets, ofThem));
	}

	/** Suites are kept one by one, so a change writes only its own. */
	async function readSuites() {
		const index = await read("suites", []);
		if (index.some((each) => typeof each !== "string")) {
			// Packed in place first, so that a storage nearly full has room for the split.
			await store.set("suites", index);
			for (const suite of index) await store.set(`${SUITE}${suite.id}`, suite);
			await store.set(
				"suites",
				index.map((each) => each.id),
			);
			return index;
		}
		const suites = await Promise.all(index.map((id) => read(`${SUITE}${id}`, null)));
		// Projects imported up to 1.7.2 have SoapUI's written returns in them.
		return suites.filter((each) => each !== null).map((each) => (each.project ? withoutWrittenReturns(each) : each));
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

	/** A SoapUI project's suites and requests; one imported before under the same name is replaced. */
	await kalem.ui.handle("importProject", async (input) => {
		const name = String(input?.name || "SoapUI");
		const url = `${PROJECT}${name}`;
		const suites = await readSuites();
		const others = suites.filter((each) => each.project !== name);
		const taken = new Set(others.map((each) => each.name));
		const named = input.suites.map((suite) => {
			let unique = suite.name;
			for (let n = 2; taken.has(unique); n++) unique = `${suite.name} ${n}`;
			taken.add(unique);
			return { ...suite, name: unique, project: name };
		});
		const changed = keepPlaces(suites.filter((each) => each.project === name), named);
		const before = await read("imported", []);
		const old = before.filter((each) => each.project === name);
		await store.set("imported", [
			...before.filter((each) => each.project !== name),
			...input.calls.map((call) => importedCall(call, name)),
		]);
		try {
			await saveSuites({ order: keepOrder(suites, [...others, ...changed]).map((each) => each.id), changed });
		} catch (error) {
			await store.set("imported", before);
			throw error;
		}
		await forgetRequests(
			url,
			old.map((each) => `${IMPORTED}#${each.id}`),
		);
		return {
			workspace: input.calls.length > 0 ? await importedWorkspace(url) : null,
			suites: await readSuites(),
			first: changed[0]?.id ?? null,
		};
	});
	await kalem.ui.handle("forgetImported", async (id) => {
		const gone = (await read("imported", [])).find((each) => each.id === id);
		const url = gone?.project ? `${PROJECT}${gone.project}` : IMPORTED;
		await update("imported", [], (imported) => imported.filter((each) => each.id !== id));
		await forgetRequests(url, [`${IMPORTED}#${id}`]);
		return importedWorkspace(url);
	});
	await kalem.ui.handle("forget", async (url) => {
		if (isImported(url)) {
			const project = projectOf(url);
			const ofIt = (each) => (each.project ?? "") === project;
			const gone = (await read("imported", [])).filter(ofIt);
			await update("imported", [], (imported) => imported.filter((each) => !ofIt(each)));
			await forgetRequests(
				url,
				gone.map((each) => `${IMPORTED}#${each.id}`),
			);
			return recentList();
		}
		await update("recent", [], (recent) => recent.filter((each) => each.url !== url));
		await forgetRequests(url, [url]);
		await update("snapshots", {}, (snapshots) => without(snapshots, (key) => key === url));
		if (String(url).startsWith(TEXT))
			await update("wsdlTexts", {}, (texts) => without(texts, (key) => key === url));
		await store.remove(`${WSDL}${url}`);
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
		await keepSnapshot(url, snapshotOf(plain));
		const accepted = { ...plain, changes: null };
		await keepLoaded(url, accepted);
		return accepted;
	});
	await kalem.ui.handle("settings", () => read("settings", {}));
	await kalem.ui.handle("keepSettings", async (input) => {
		const scope = String(input?.scope ?? "");
		if (scope === "") return null;
		const headers = Array.isArray(input?.headers) ? input.headers : [];
		const auth = normalizeAuth(input?.auth);
		await update("settings", {}, (settings) =>
			auth.type === "none" && headers.length === 0
				? without(settings, (key) => key === scope)
				: { ...settings, [scope]: { auth, headers } },
		);
		return null;
	});
	await kalem.ui.handle("call", call);
	await kalem.ui.handle("prepare", async (input) => {
		const { env, version, request, sent } = await prepare(input);
		return { environment: env?.name ?? "", version, request, headers: sent.headers, envelope: sent.envelope };
	});
	await kalem.ui.handle("environments", environments);
	await kalem.ui.handle("saveEnvironments", async (input) => {
		const next = normalizeEnvironments(input);
		await store.set("environments", next);
		return next;
	});
	await kalem.ui.handle("history", async () =>
		(await read("history", [])).map(({ body, envelope, responseHeaders, headers, ...rest }) => rest),
	);
	await kalem.ui.handle("historyEntry", async (id) =>
		(await read("history", [])).find((each) => each.id === id) ?? null,
	);
	await kalem.ui.handle("forgetHistory", async (id) => {
		await update("history", [], (history) => (id ? history.filter((each) => each.id !== id) : []));
		return null;
	});
	await kalem.ui.handle("envelopes", async () =>
		Object.fromEntries(
			Object.entries(await read("envelopes", {})).map(([key, value]) => [key, key.startsWith(PROJECT) ? withoutWrittenReturns(value) : value]),
		),
	);
	const keepIn = (name) => async (input) => {
		const key = String(input?.key ?? "");
		await update(name, {}, (kept) =>
			input?.value ? { ...kept, [key]: input.value } : without(kept, (each) => each === key),
		);
		return null;
	};
	await kalem.ui.handle("keepEnvelope", keepIn("envelopes"));
	/** The endpoint and SOAP version set for a request in place of the WSDL's. */
	await kalem.ui.handle("targets", () => read("targets", {}));
	await kalem.ui.handle("keepTarget", keepIn("targets"));
	/** Where the pane was left, to open there again. */
	await kalem.ui.handle("session", () => read("session", {}));
	await kalem.ui.handle("keepSession", async (session) => {
		await store.set("session", session ?? {});
		return null;
	});

	const t = translator(kalem.language);
	const runs = new Map();
	const memory = new Map();
	async function runTests(suite, only = {}, runId = newId()) {
		const state = { stopped: false };
		runs.set(runId, state);
		try {
			const env = await environmentOf(undefined);
			return await runSuite(suite, {
				call: (request) => call({ ...request, filled: true }),
				envValues: valuesOfEnvironment(env),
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
			const envelopes = Object.assign({}, ...each.steps.map((step) => step.envelopes));
			const steps = suite.cases.find((one) => one.id === each.caseId)?.steps ?? [];
			const edits = steps
				.filter((step) => envelopes[step.id] !== undefined && envelopes[step.id] !== step.envelope)
				.map((step) => ({ action: "keep_sent", step: step.id, was: step.envelope, envelope: envelopes[step.id] }));
			if (edits.length > 0) await editTests({ suite: suite.id, testCase: each.caseId, edits });
		}
	}
	await kalem.ui.handle("suites", readSuites);
	await kalem.ui.handle("saveSuites", async (input) => {
		if (Array.isArray(input?.groups)) await saveGroups(input.groups);
		await saveSuites({ order: input?.order ?? [], changed: input?.changed ?? [] });
		return null;
	});
	const callOf = (step) => step.endpoint;
	const { readGroups, saveGroups } = await hostSuites(kalem, { store, readSuites, client: "SOAP", tools: "soap", stepText: callOf });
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
		const changes = JSON.stringify([input?.request, prepared.env]).includes("${=");
		const send = async () => {
			const { endpoint, sent } = changes
				? await prepare(input?.request).then((each) => ({ endpoint: each.request.endpoint, sent: each.sent }))
				: {
						endpoint: request.endpoint,
						sent: await applyAuth(request.auth, { headers, envelope: request.envelope }),
					};
			const response = await kalem.http.fetch(endpoint, {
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
	await kalem.ui.handle("saveCaseFile", (input) => saveCaseFile(kalem, t, input ?? {}));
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
				"Lists the SOAP client's test suites, as in SoapUI: each suite's test cases and their steps (SOAP requests with their assertions, property transfers, Groovy scripts, delays), under the groups they are kept in and with the Jira issues and Confluence pages they are linked to.",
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
			name: "soap_test_case",
			description:
				"Reads a test case of the SOAP client's test suites: its properties and its steps in order, with their assertions and property transfers. With a step, that step whole: its envelope or its Groovy script. Read a step before changing it with soap_edit_tests. ••• stands for a secret.",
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
			name: "soap_edit_tests",
			description: `Changes a test case of the SOAP client's test suites, open or not: its steps, assertions, transfers and properties. The user is asked first. All the edits are made, in order, or none. Steps are named by their name, or their place from 1.
Actions:
- add_step: values {type: request | transfer | groovy | delay, name, …the step's fields}, and after or before: a step (last without them)
- update_step: step, values {the fields to change}
- replace_text: step, find, replace; field envelope (default), endpoint or script; all: true for every place. Prefer it to sending a whole envelope.
- move_step: step, after or before; remove_step: step
- add_assertion: step, values {type, …}; update_assertion: step, assertion (its place from 1), values; remove_assertion: step, assertion
- set_property: name, value (null removes it), level TestCase (default) or TestSuite
- update_case: values {name, enabled, stopOnFailure}
Fields of a step: name, enabled; request: endpoint, soapAction, version (1.1 or 1.2), envelope, headers {name: value, null removes}, assertions [replaces all]; groovy: script; delay: ms; transfer: transfers [replaces all], each {source: a step before it, expression: XPath on its response, target: Request | TestCase | TestSuite, with targetStep and targetPath (XPath on that step's envelope) for Request, else property}.
Assertions: notFault, fault, contains or notContains {token, ignoreCase}, xpath {expression, expected}, status {codes}, sla {ms}, script {script}.
An XPath may start with declare namespace ns='…'; and use ns. Credentials are set by the user in the SOAP pane.`,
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
								after: { type: "string" },
								before: { type: "string" },
								values: { type: "object" },
								field: { type: "string", enum: ["envelope", "endpoint", "script"] },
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
				edits: input?.edits,
			});
			return [`${suite.name} › ${testCase.name}: ${done.join("; ")}.`, ...doubts(testCase)].join("\n");
		},
	);
}
