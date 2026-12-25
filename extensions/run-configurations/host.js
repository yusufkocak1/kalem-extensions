import { scanArtifacts, tomcatVersion } from "./artifacts.js";
import {
	AGENT_FILE,
	agentDownload,
	agentOption,
	PROBES,
	syncTree,
	WATCHER_CLASS,
	WATCHER_SOURCE,
} from "./hotswap.js";
import { translator } from "./i18n.js";
import { suggestions } from "./suggest.js";
import {
	localUrlIn,
	parseEnv,
	parseStore,
	pathTools,
	problemsOf,
	STORE_VERSION,
	TYPES,
	typeSchemas,
} from "./types.js";

const MAX_OUTPUT = 2_000_000;
const MAX_SESSIONS = 20;
/** How long a rerun waits for the run before it to end. */
const MAX_WAIT_MS = 15_000;
const ESC = String.fromCharCode(27);
const ANSI = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const HOT_SWAP_TYPES = new Set(["application", "tomcat"]);
const MAX_CAPTURE = 200_000;

export async function activate(kalem) {
	const platform = kalem.platform;
	const t = translator(kalem.language);
	const paths = pathTools(platform);
	let folder = null;
	let configurations = [];
	/** The path of a run.json that cannot be read, or null. */
	let broken = null;
	let selected = null;
	const sessions = [];
	let next = 0;

	async function readStore(target) {
		const file = paths.join(target, ".kalem", "run.json");
		if (!(await kalem.fs.exists(file))) return [];
		const text = await kalem.fs.readText(file);
		try {
			return parseStore(text).configurations;
		} catch {
			throw new Error(t("{0} is not valid JSON, perhaps after a merge. Nothing is written to it until it is put right.", file));
		}
	}

	async function load() {
		const folders = await kalem.workspace.folders();
		const before = folder;
		folder = folders[0] ?? null;
		broken = null;
		if (folder === null) {
			configurations = [];
			return;
		}
		try {
			configurations = await readStore(folder);
		} catch {
			broken = paths.join(folder, ".kalem", "run.json");
			if (folder !== before) configurations = [];
		}
		if (!configurations.some((each) => each.name === selected))
			selected = configurations[0]?.name ?? null;
	}

	async function save(list) {
		if (folder === null)
			throw new Error(t("Open a folder first: the configurations are kept in it."));
		const names = list.map((each) => each.name);
		for (const config of list) {
			const problems = problemsOf(config, names, t);
			if (problems.length > 0)
				throw new Error(`${config.name || "A configuration"}: ${problems.join(" ")}`);
		}
		if (new Set(names).size !== names.length)
			throw new Error(t("Two configurations have the same name."));
		await readStore(folder);
		await kalem.fs.writeText(
			paths.join(folder, ".kalem", "run.json"),
			`${JSON.stringify({ version: STORE_VERSION, configurations: list }, null, "\t")}\n`,
		);
		configurations = list;
		broken = null;
		if (!names.includes(selected)) selected = names[0] ?? null;
		await refreshStatus();
	}

	const summary = (session) => ({
		id: session.id,
		name: session.name,
		type: session.type,
		status: session.status,
		code: session.code,
		startedAt: session.startedAt,
		url: session.url,
		parent: session.parent,
		hotSwap:
			session.hotSwap === null
				? null
				: {
						mode: session.hotSwap.mode,
						auto: session.hotSwap.watcher !== null,
						busy: session.hotSwap.busy,
						last: session.hotSwap.last,
						available: session.hotSwap.targets.length > 0,
					},
	});

	const publish = (session) => kalem.ui.post({ type: "session", session: summary(session) });

	function append(session, stream, text) {
		if (text === "") return;
		session.output.push({ stream, text });
		session.size += text.length;
		while (session.size > MAX_OUTPUT && session.output.length > 1)
			session.size -= session.output.shift().text.length;
		kalem.ui.post({ type: "output", session: session.id, stream, text });
		if (session.watch !== null) session.watch(text);
	}

	const running = (name) =>
		sessions.find((each) => each.name === name && each.status === "running");

	/** The running session a Hot swap command means: the selected configuration's, or the latest. */
	const hotSwapTarget = () => {
		const candidates = sessions.filter(
			(each) =>
				each.status === "running" && each.hotSwap !== null && each.hotSwap.targets.length > 0,
		);
		return candidates.find((each) => each.name === selected) ?? candidates.at(-1);
	};

	async function refreshStatus() {
		const hot = hotSwapTarget();
		await kalem.ui.setStatusItem(
			"hotswap",
			hot === undefined
				? null
				: {
						text: `⚡ ${t("Hot swap")}`,
						tooltip: t("Compile the changes of {0} and reload them without a restart", hot.name),
						command: "hotswap",
					},
		);
		if (selected === null) {
			await kalem.ui.setStatusItem("run", null);
			return;
		}
		const busy = running(selected) !== undefined;
		await kalem.ui.setStatusItem("run", {
			text: `${busy ? "■" : "▶"} ${selected}`,
			tooltip: busy ? t("Stop {0}", selected) : t("Run {0}", selected),
			command: busy ? "stop" : "run",
		});
	}

	/** Runs a program within a session; resolves with its exit code. */
	function runProgram(session, spec, cwd) {
		return new Promise((resolve, reject) => {
			kalem.process
				.spawn(
					{
						command: spec.command,
						args: spec.args ?? [],
						cwd,
						env: spec.env ?? {},
						shell: spec.shell === true,
						encoding: spec.encoding ?? "utf-8",
					},
					(event) => {
						if (event.type === "output") append(session, event.stream, event.text);
						else if (event.type === "error") {
							append(session, "system", `\n${event.message}\n`);
							resolve(-1);
						} else resolve(event.code ?? -1);
					},
				)
				.then((id) => {
					session.process = id;
				}, reject);
		});
	}

	/** Runs a helper program quietly (a probe, a compile, the watcher); resolves with its code and output. */
	function capture(spec, cwd, session = null, onOutput = null) {
		return new Promise((resolve) => {
			let text = "";
			let id = null;
			kalem.process
				.spawn(
					{
						command: spec.command,
						args: spec.args ?? [],
						cwd,
						env: spec.env ?? {},
						shell: spec.shell === true,
						encoding: "utf-8",
					},
					(event) => {
						if (event.type === "output") {
							if (text.length < MAX_CAPTURE) text += event.text;
							onOutput?.(event.text);
							return;
						}
						if (id !== null) session?.helpers.delete(id);
						resolve(
							event.type === "error"
								? { code: -1, text: `${text}${event.message}\n` }
								: { code: event.code ?? -1, text },
						);
					},
				)
				.then(
					(pid) => {
						id = pid;
						session?.helpers.add(pid);
					},
					(error) => resolve({ code: -1, text: error.message }),
				);
		});
	}

	/** Fetches the agent when it is not there yet and asks the JVM what it can reload. */
	async function prepareHotSwap(session, config) {
		const dir = paths.join(folder, ".kalem", "run", "hotswap");
		const jar = paths.join(dir, AGENT_FILE);
		if (!(await kalem.fs.exists(jar))) {
			await kalem.fs.writeText(paths.join(folder, ".kalem", "run", ".gitignore"), "*\n");
			await kalem.fs.mkdir(dir);
			const step = agentDownload(dir, platform);
			append(
				session,
				"system",
				`${t("Hot swap: downloading HotswapAgent {0} (Maven)", AGENT_FILE)}\n${[step.command, ...step.args].map(quote).join(" ")}\n\n`,
			);
			const code = await runProgram(session, step, dir);
			if (session.stopped) return null;
			if (code !== 0 || !(await kalem.fs.exists(jar)))
				throw new Error(
					t(
						"HotswapAgent could not be downloaded. Put {0} (from Maven Central or github.com/HotswapProjects/HotswapAgent) in {1} and run again.",
						AGENT_FILE,
						dir,
					),
				);
		}
		const java = config.javaHome ? paths.join(config.javaHome, "bin", "java") : "java";
		let chosen = PROBES.at(-1);
		for (const probe of PROBES) {
			const result = await capture(
				{ command: java, args: [...probe.probe, "-version"] },
				folder,
				session,
			);
			if (result.code === 0) {
				chosen = probe;
				break;
			}
		}
		return { mode: chosen.mode, options: [...chosen.options, agentOption(jar)], java, dir };
	}

	/** Starts the folder watcher that hot swaps each saved change. */
	async function watchSources(session, hot) {
		const dirs = hot.targets.flatMap((target) => target.watch);
		if (dirs.length === 0) return;
		const source = paths.join(hot.dir, `${WATCHER_CLASS}.java`);
		await kalem.fs.writeText(source, WATCHER_SOURCE);
		const attempt = (java) => {
			let started = false;
			const done = capture({ command: java, args: [source, ...dirs] }, folder, session, (text) => {
				if (/^watching\b/m.test(text) && !started) {
					started = true;
					hot.watcher = java;
					publish(session);
				}
				if (/^changed$/m.test(text)) void hotSwap(session);
			});
			return done.then((result) => ({ started, result }));
		};
		const javas = [...new Set([hot.java, "java"])];
		for (const java of javas) {
			const { started, result } = await attempt(java);
			if (started || session.status !== "running") {
				hot.watcher = null;
				if (session.status === "running") publish(session);
				return;
			}
			if (java === javas.at(-1))
				append(
					session,
					"system",
					`${t("Hot swap cannot follow the saved files (it needs a JDK 11 or newer): use Hot swap (Ctrl+F10) after a change.")}\n${result.text.trim().split("\n").slice(-3).join("\n")}\n`,
				);
		}
	}

	/** Compiles what changed and copies it where the running application reloads it. */
	async function hotSwap(session) {
		const hot = session.hotSwap;
		if (hot === null || session.status !== "running") return;
		if (hot.targets.length === 0) {
			append(session, "system", `\n⚡ ${t("Nothing to hot swap in {0}.", session.name)}\n`);
			return;
		}
		if (hot.busy) {
			hot.again = true;
			return;
		}
		hot.busy = true;
		publish(session);
		const began = Date.now();
		try {
			append(session, "system", `\n⚡ ${t("Hot swap: compiling the changes…")}\n`);
			let count = 0;
			for (const target of hot.targets) {
				if (target.compile !== null) {
					const result = await capture(target.compile, target.compile.cwd, session);
					if (session.status !== "running") return;
					if (result.code !== 0) {
						append(session, "stderr", `${result.text.replace(/\s+$/, "")}\n`);
						const text = t("Compilation failed: nothing was reloaded.");
						append(session, "system", `⚡ ${text}\n`);
						hot.last = { ok: false, at: Date.now(), text };
						return;
					}
				}
				for (const copy of target.copies)
					count += await syncTree(kalem.fs, paths, copy.from, copy.to, target.seen);
			}
			const seconds = ((Date.now() - began) / 1000).toFixed(1);
			const text =
				count === 0
					? t("No changes to reload.")
					: t("{0} changed files are reloaded ({1} s).", count, seconds);
			append(session, "system", `⚡ ${text}\n`);
			hot.last = { ok: true, at: Date.now(), text };
		} finally {
			hot.busy = false;
			if (session.status === "running") publish(session);
			if (hot.again) {
				hot.again = false;
				void hotSwap(session);
			}
		}
	}

	async function start(name, parent = null) {
		await load();
		const config = configurations.find((each) => each.name === name);
		if (config === undefined) throw new Error(t('There is no configuration named "{0}".', name));
		const problems = problemsOf(
			config,
			configurations.map((each) => each.name),
			t,
		);
		if (problems.length > 0) throw new Error(`${name}: ${problems.join(" ")}`);
		const already = running(name);
		if (already !== undefined) {
			if (already.replaced) return already.replaced;
			already.replaced = again(already, () => launch(name, config, parent));
			return already.replaced;
		}
		return launch(name, config, parent);
	}

	/** Runs `next` once a session has ended: its port and files are free only then. */
	async function again(session, next) {
		await stop(session.id);
		if (session.status === "running") append(session, "system", `\n${t("Waiting for it to stop…")}\n`);
		await Promise.race([session.ended, new Promise((resolve) => setTimeout(resolve, MAX_WAIT_MS))]);
		return next();
	}

	async function launch(name, config, parent) {

		const session = {
			id: `s${++next}`,
			name,
			type: config.type,
			status: "running",
			code: null,
			startedAt: Date.now(),
			url: null,
			output: [],
			size: 0,
			process: null,
			children: [],
			stopped: false,
			watch: null,
			parent: parent?.id ?? null,
			helpers: new Set(),
			hotSwap: null,
			replaced: null,
		};
		session.ended = new Promise((resolve) => (session.end = resolve));
		sessions.push(session);
		while (sessions.length > MAX_SESSIONS) {
			const old = sessions.findIndex((each) => each.status !== "running");
			if (old === -1) break;
			sessions.splice(old, 1);
		}
		if (parent !== null) parent.children.push(session);
		publish(session);
		await refreshStatus();
		void execute(session, config).catch((error) => {
			append(session, "system", `\n${error.message}\n`);
			finish(session, -1);
		});
		return session;
	}

	function finish(session, code) {
		if (session.status !== "running") return;
		session.status = session.stopped ? "stopped" : code === 0 ? "done" : "failed";
		session.code = code;
		session.process = null;
		for (const helper of session.helpers) void kalem.process.kill(helper).catch(() => {});
		session.helpers.clear();
		append(session, "system", `\n${session.stopped ? t("Stopped") : t("Process finished with exit code {0}", code)}\n`);
		publish(session);
		session.end();
		void refreshStatus();
	}

	async function execute(session, config) {
		const type = TYPES[config.type];
		if (config.type === "compound") {
			for (const name of config.configurations ?? []) await start(name, session);
			append(session, "system", `${t("Started: {0}", (config.configurations ?? []).join(", "))}\n`);
			await Promise.all(
				session.children.map(
					(child) =>
						new Promise((resolve) => {
							const check = setInterval(() => {
								if (child.status !== "running") {
									clearInterval(check);
									resolve();
								}
							}, 300);
						}),
				),
			);
			finish(session, session.children.every((child) => child.code === 0) ? 0 : 1);
			return;
		}

		for (const before of config.beforeLaunch ?? []) {
			append(session, "system", `${t("Before launch: {0}", before)}\n`);
			const child = await start(before, session);
			const code = await new Promise((resolve) => {
				const check = setInterval(() => {
					if (child.status !== "running" || session.stopped) {
						clearInterval(check);
						resolve(child.code);
					}
				}, 200);
			});
			if (session.stopped) return finish(session, -1);
			if (code !== 0) {
				append(
					session,
					"system",
					`${t('"{0}" failed (exit code {1}): {2} is not run.', before, code, config.name)}\n`,
				);
				return finish(session, code ?? -1);
			}
		}

		let hot = null;
		if (config.hotSwap === true && HOT_SWAP_TYPES.has(config.type)) {
			hot = await prepareHotSwap(session, config);
			if (session.stopped || hot === null) return finish(session, -1);
		}
		const ctx = { folder, platform, paths, fs: kalem.fs, t, hotSwap: hot };
		const spec = await type.build(config, ctx, config.name);
		const cwd = paths.resolve(folder, config.workingDir);
		const env = { ...(spec.env ?? {}), ...parseEnv(config.env) };

		for (const step of spec.steps ?? []) {
			append(
				session,
				"system",
				`${step.title}\n${[step.command, ...(step.args ?? [])].map(quote).join(" ")}\n\n`,
			);
			const code = await runProgram(session, { ...step, env }, step.cwd ?? cwd);
			if (session.stopped) return finish(session, -1);
			if (code !== 0) return finish(session, code);
			await step.after?.();
		}
		if (spec.prepare) await spec.prepare();
		if (session.stopped) return finish(session, -1);

		if (hot !== null && spec.hotSwap) {
			session.hotSwap = {
				...hot,
				targets: spec.hotSwap.targets.map((target) => ({ ...target, seen: new Map() })),
				busy: false,
				again: false,
				last: null,
				watcher: null,
			};
			for (const target of session.hotSwap.targets)
				for (const copy of target.copies)
					await syncTree(
						kalem.fs,
						paths,
						copy.from,
						copy.to,
						target.seen,
						target.initial === "record",
					);
			append(
				session,
				"system",
				`⚡ ${
					hot.mode === "full"
						? t(
								"Hot swap is on (JetBrains Runtime): changed, new and renamed methods and fields are reloaded without a restart.",
							)
						: t(
								"Hot swap is on for method bodies only: this JVM cannot reload new or renamed methods. Choose JetBrains Runtime as the JRE (IntelliJ IDEA's jbr folder) for every change.",
							)
				}\n`,
			);
			for (const skipped of spec.hotSwap.skipped ?? [])
				append(
					session,
					"system",
					`⚡ ${t("{0} is not hot swapped: only a Maven module's “war exploded” artifact is.", skipped)}\n`,
				);
			publish(session);
			await refreshStatus();
			if (config.hotSwapAuto !== false && session.hotSwap.targets.length > 0)
				void watchSources(session, session.hotSwap);
		}

		const args = typeof spec.args === "function" ? spec.args() : (spec.args ?? []);
		append(session, "system", `${[spec.command, ...args].map(quote).join(" ")}\n\n`);
		let ready = spec.ready === undefined;
		let seen = "";
		session.watch = (text) => {
			seen = (seen + text.replace(ANSI, "")).slice(-4000);
			if (!ready && spec.ready.test(seen)) ready = true;
			if (!ready || session.url !== null || !spec.openUrl) return;
			const url = spec.openUrl === "detect" ? localUrlIn(seen) : spec.openUrl;
			if (url === null) return;
			session.url = url;
			publish(session);
			void kalem.ui.openExternal(url).catch(() => {});
		};
		const code = await runProgram(session, { ...spec, args, env }, cwd);
		finish(session, code);
	}

	const quote = (arg) => (/[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg);

	async function stop(id) {
		const session = sessions.find((each) => each.id === id);
		if (session === undefined || session.status !== "running") return;
		session.stopped = true;
		for (const child of session.children) await stop(child.id);
		for (const helper of session.helpers) await kalem.process.kill(helper).catch(() => {});
		if (session.process !== null) await kalem.process.kill(session.process);
		else if (session.type === "compound") finish(session, -1);
	}

	async function stopByName(name) {
		const session = running(name);
		if (session === undefined) throw new Error(`${name} is not running.`);
		await stop(session.id);
	}

	async function state() {
		await load();
		return {
			folder,
			platform,
			configurations,
			broken,
			selected,
			types: typeSchemas(),
			sessions: sessions.map(summary),
		};
	}

	await load();
	await refreshStatus();

	kalem.workspace.onDidChange?.(async () => {
		await load();
		await refreshStatus();
		await kalem.ui.post({ type: "workspace" }).catch(() => {});
	});

	await kalem.ui.handle("state", state);
	await kalem.ui.handle("save", async (input) => {
		await save(Array.isArray(input?.configurations) ? input.configurations : []);
		if (typeof input?.selected === "string") selected = input.selected;
		await refreshStatus();
		return state();
	});
	await kalem.ui.handle("suggestions", () => (folder === null ? [] : suggestions(folder, kalem.fs, paths)));
	await kalem.ui.handle("select", async (name) => {
		selected = typeof name === "string" ? name : selected;
		await refreshStatus();
		return null;
	});
	await kalem.ui.handle("run", async (name) => summary(await start(String(name ?? selected))));
	await kalem.ui.handle("stop", (id) => stop(String(id)));
	await kalem.ui.handle("hotswap", async (id) => {
		const session = sessions.find((each) => each.id === String(id));
		if (session !== undefined) await hotSwap(session);
		return null;
	});
	await kalem.ui.handle("output", (id) => sessions.find((each) => each.id === id)?.output ?? []);
	await kalem.ui.handle("forget", (id) => {
		const at = sessions.findIndex((each) => each.id === id && each.status !== "running");
		if (at !== -1) sessions.splice(at, 1);
		return null;
	});
	await kalem.ui.handle("pick", (input) => kalem.ui.pickPath(input ?? {}));
	/** Where a configuration can be copied: the first folder of each other work profile. */
	await kalem.ui.handle("targets", async () => {
		if (typeof kalem.workspace.profiles !== "function") return [];
		const profiles = await kalem.workspace.profiles().catch(() => []);
		return profiles
			.filter((each) => !each.active && each.folders.length > 0 && each.folders[0] !== folder)
			.map((each) => ({ folder: each.folders[0], profile: each.name }));
	});
	await kalem.ui.handle("copyTo", async (input) => {
		let target = String(input?.folder ?? "");
		if (target === "") target = (await kalem.ui.pickPath({ folder: true, title: t("Copy to…") })) ?? "";
		if (target === "") return null;
		if (!(await kalem.fs.exists(target))) throw new Error(t("The folder {0} is not there.", target));
		const file = paths.join(target, ".kalem", "run.json");
		const existing = await readStore(target);
		const incoming = parseStore(JSON.stringify({ configurations: input?.configurations ?? [] })).configurations;
		if (incoming.length === 0) throw new Error(t("Choose a configuration."));
		const taken = new Set(existing.map((each) => each.name));
		const renamed = new Map();
		for (const config of incoming) {
			let name = config.name;
			for (let n = 2; taken.has(name); n++) name = `${config.name} (${n})`;
			taken.add(name);
			renamed.set(config.name, name);
		}
		const copies = incoming.map((config) => {
			const copy = { ...structuredClone(config), name: renamed.get(config.name) };
			for (const key of ["beforeLaunch", "configurations"]) {
				if (Array.isArray(copy[key])) copy[key] = copy[key].map((name) => renamed.get(name) ?? name);
			}
			return copy;
		});
		const list = [...existing, ...copies];
		const names = list.map((each) => each.name);
		for (const config of copies) {
			const problems = problemsOf(config, names, t);
			if (problems.length > 0) throw new Error(`${config.name}: ${problems.join(" ")}`);
		}
		await kalem.fs.writeText(file, `${JSON.stringify({ version: STORE_VERSION, configurations: list }, null, "\t")}\n`);
		return { folder: target, names: copies.map((each) => each.name) };
	});
	await kalem.ui.handle("open", async (url) => {
		if (/^https?:\/\//.test(String(url))) await kalem.ui.openExternal(String(url));
		return null;
	});
	/** The web artifacts of the configuration's working directory and of every open folder. */
	await kalem.ui.handle("artifacts", async (input) => {
		const folders = await kalem.workspace.folders();
		const base = folder ?? folders[0] ?? null;
		const roots = [];
		const workingDir = String(input?.workingDir ?? "").trim();
		if (workingDir !== "" && base !== null) roots.push(paths.resolve(base, workingDir));
		for (const each of folders) if (!roots.includes(each)) roots.push(each);
		const artifacts = [];
		const poms = [];
		for (const root of roots) {
			const scan = await scanArtifacts(root, kalem.fs, paths);
			const inBase = root === base;
			for (const artifact of scan.artifacts) {
				const path = inBase ? artifact.path : paths.join(root, ...artifact.path.split("/"));
				if (artifacts.some((each) => each.path === path)) continue;
				artifacts.push({ ...artifact, path, project: inBase ? "" : root });
			}
			for (const pom of scan.poms) poms.push({ ...pom, root });
		}
		return { artifacts, poms, roots };
	});
	await kalem.ui.handle("tomcatVersion", async (input) => {
		const home = String(input?.home ?? "").trim();
		return home === "" ? null : tomcatVersion(paths.resolve(folder ?? "", home), kalem.fs, paths);
	});
	await kalem.ui.handle("scripts", async (input) => {
		const cwd = paths.resolve(folder ?? "", input?.workingDir);
		const file = paths.join(cwd, "package.json");
		if (!(await kalem.fs.exists(file))) return [];
		try {
			return Object.keys(JSON.parse(await kalem.fs.readText(file)).scripts ?? {});
		} catch {
			return [];
		}
	});

	await kalem.commands.register("run", async () => {
		await load();
		if (selected === null) {
			await kalem.ui.showPane("run");
			await kalem.ui.post({ type: "edit" });
			return;
		}
		await kalem.ui.showPane("run");
		await start(selected);
	});
	await kalem.commands.register("stop", async () => {
		const session = selected === null ? undefined : running(selected);
		if (session !== undefined) await stop(session.id);
	});
	await kalem.commands.register("hotswap", async () => {
		const session = hotSwapTarget();
		if (session === undefined)
			await kalem.ui.showMessage(t("No running configuration has hot swap on."));
		else await hotSwap(session);
	});
	await kalem.commands.register("edit", async () => {
		await kalem.ui.showPane("run");
		await kalem.ui.post({ type: "edit" });
	});

	const lastLines = (session, count) => {
		const text = session.output
			.map((each) => each.text)
			.join("")
			.replace(ANSI, "");
		return text.split("\n").slice(-count).join("\n");
	};

	await kalem.assistant.registerTool(
		{
			name: "run_configurations",
			description:
				"Lists the open folder's run configurations (Tomcat, Java, Maven, Gradle, npm, commands) and what is running now.",
			parameters: { type: "object", properties: {}, required: [] },
		},
		async () => {
			await load();
			if (folder === null) return "No folder is open.";
			if (broken !== null) return `${broken} is not valid JSON (a merge conflict?): the configurations cannot be read until it is put right.`;
			if (configurations.length === 0) return "The folder has no run configurations.";
			return configurations
				.map((config) => {
					const session = [...sessions].reverse().find((each) => each.name === config.name);
					const state =
						session === undefined
							? "not run"
							: session.status === "running"
								? "running"
								: `${session.status} (exit code ${session.code})`;
					return `- ${config.name} [${TYPES[config.type].title}]: ${state}`;
				})
				.join("\n");
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "run_configuration_start",
			description:
				"Runs one of the folder's run configurations by its name (stopping it first if it runs). The user is asked first.",
			parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
			writes: true,
		},
		async (input) => {
			const session = await start(String(input?.name ?? ""));
			await new Promise((resolve) => setTimeout(resolve, 3000));
			return `${session.name}: ${session.status}.\n${lastLines(session, 40)}`;
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "run_configuration_stop",
			description: "Stops a running run configuration by its name. The user is asked first.",
			parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
			writes: true,
		},
		async (input) => {
			await stopByName(String(input?.name ?? ""));
			return `Stopped ${input.name}.`;
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "run_configuration_output",
			description:
				"Returns the last lines a run configuration printed in its latest run (errors, stack traces, startup logs), to see why it failed.",
			parameters: {
				type: "object",
				properties: {
					name: { type: "string" },
					lines: {
						type: "integer",
						description: "How many of the last lines (default 200, at most 2000).",
					},
				},
				required: ["name"],
			},
		},
		async (input) => {
			const session = [...sessions].reverse().find((each) => each.name === input?.name);
			if (session === undefined) return `${input?.name} has not been run since Kalem started.`;
			const count = Math.min(Math.max(Number(input?.lines) || 200, 1), 2000);
			return `${session.name}: ${session.status}${session.code === null ? "" : ` (exit code ${session.code})`}\n${lastLines(session, count)}`;
		},
	);
}
