import { javaBridge } from "./bridge.js";
import { connectionStore, newId } from "./connections.js";
import { fetchJars } from "./fetch.js";
import { translator } from "./i18n.js";

const JSCH = "com.github.mwiede:jsch:2.28.8";
const MARK = "\u001fKALEM-CWD ";
const TOOL_TEXT = 60_000;

function normalize(raw = {}) {
	const port = Number(raw.port);
	return {
		id: typeof raw.id === "string" && raw.id !== "" ? raw.id : newId(),
		name: String(raw.name ?? "").trim() || `${String(raw.user ?? "").trim() || "user"}@${String(raw.host ?? "").trim() || "host"}`,
		host: String(raw.host ?? "").trim(),
		port: Number.isInteger(port) && port > 0 ? port : 22,
		user: String(raw.user ?? "").trim(),
		auth: raw.auth === "key" ? "key" : "password",
		keyFile: String(raw.keyFile ?? "").trim(),
		savePassword: raw.savePassword === true,
		password: String(raw.password ?? ""),
		passphrase: String(raw.passphrase ?? ""),
		fingerprint: String(raw.fingerprint ?? "").trim(),
		startPath: String(raw.startPath ?? "").trim(),
		readOnly: raw.readOnly === true,
	};
}

const quote = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;
const parentOf = (path) => {
	const trimmed = path.replace(/\/+$/, "");
	const at = trimmed.lastIndexOf("/");
	return at <= 0 ? "/" : trimmed.slice(0, at);
};
const joinRemote = (folder, name) => (folder.endsWith("/") ? `${folder}${name}` : `${folder}/${name}`);

export async function activate(kalem) {
	const t = translator(kalem.language);
	const sep = kalem.platform === "win32" ? "\\" : "/";
	const store = await connectionStore(kalem, t, {
		normalize,
		secrets: ["password", "passphrase"],
		needsSecret: (connection) => connection.auth === "password",
	});
	/** id → { home, server, cwd } */
	const sessions = new Map();

	const bridge = javaBridge(kalem, t, {
		file: "SshBridge.java",
		folder: "ssh",
		title: "SSH",
		classpath: ({ home, join, java }) =>
			fetchJars(kalem, t, { java, home, join, folder: "ssh", coordinates: [JSCH], onProgress: (file) => kalem.ui.post({ type: "progress", text: t("Downloading {0}…", file) }) }),
		onExit: () => {
			sessions.clear();
			void push();
		},
	});

	const snapshot = () => ({ type: "state", connections: store.view(), sessions: Object.fromEntries(sessions) });
	const push = () => kalem.ui.post(snapshot());

	async function connect(id, given) {
		const connection = store.get(id);
		const used = store.resolved(connection, given);
		try {
			const info = await bridge.command("connect", { cid: id, host: used.host, port: used.port, user: used.user, password: used.auth === "password" ? used.password : "", keyFile: used.auth === "key" ? used.keyFile : "", passphrase: used.auth === "key" ? used.passphrase : "", fingerprint: connection.fingerprint });
			if (!connection.fingerprint && info.fingerprint) await store.save({ ...connection, fingerprint: info.fingerprint, password: connection.password, passphrase: connection.passphrase });
			sessions.set(id, { home: info.home, server: info.server, cwd: info.home });
			return info;
		} finally {
			await push();
		}
	}

	async function ensure(connection) {
		if (!sessions.has(connection.id)) await connect(connection.id);
	}

	async function ssh(connection, op, input = {}) {
		await ensure(connection);
		try {
			return await bridge.command(op, { cid: connection.id, ...input });
		} catch (error) {
			if (!error.closed) throw error;
			sessions.delete(connection.id);
			await connect(connection.id);
			return bridge.command(op, { cid: connection.id, ...input });
		}
	}

	function writable(connection) {
		if (connection.readOnly) throw new Error(t("{0} is read-only.", connection.name));
	}

	async function exec(connection, command, cwd, timeout = 120) {
		const script = `cd ${quote(cwd || ".")} 2>/dev/null; ${command}\n__kalem_status=$?; printf '\\n${MARK.replace("\u001f", "\\037")}%s\\n' "$(pwd)"; exit $__kalem_status`;
		const result = await ssh(connection, "exec", { command: script, timeout });
		let stdout = result.stdout;
		let where = cwd;
		const at = stdout.lastIndexOf(`\n${MARK}`);
		if (at !== -1) {
			where = stdout.slice(at + MARK.length + 1).trim();
			stdout = stdout.slice(0, at);
		}
		return { ...result, stdout, cwd: where };
	}

	async function openFiles(id, path) {
		const connection = store.get(id);
		await ensure(connection);
		const start = path || connection.startPath || sessions.get(id)?.home || "/";
		await kalem.ui.openEditor("browser", {
			key: `files:${id}`,
			title: connection.name,
			tooltip: `${connection.user}@${connection.host}:${connection.port}`,
			data: { id, root: "", path: start, rootLabel: "/", base: "/", crumbs: "slash" },
		});
	}

	async function openTerminal(id) {
		const connection = store.get(id);
		await ensure(connection);
		await kalem.ui.openEditor("terminal", { key: `terminal:${id}`, title: `${connection.name} $`, tooltip: `${connection.user}@${connection.host}`, data: { id } });
	}

	const ui = (name, handler) => kalem.ui.handle(name, handler);
	ui("state", async () => snapshot());
	ui("save", async (input) => {
		const before = store.all().find((each) => each.id === input.id);
		const saved = await store.save(input);
		if (before && (before.host !== saved.host || before.port !== saved.port || before.user !== saved.user || before.auth !== saved.auth)) {
			sessions.delete(saved.id);
			await bridge.command("close", { cid: saved.id }).catch(() => {});
		}
		await push();
		return saved.id;
	});
	ui("removeConnection", async ({ id }) => {
		sessions.delete(id);
		await bridge.command("close", { cid: id }).catch(() => {});
		await store.remove(id);
		await push();
	});
	ui("test", async (input) => {
		const connection = normalize(input);
		const cid = newId("test");
		const info = await bridge.command("connect", { cid, host: connection.host, port: connection.port, user: connection.user, password: connection.auth === "password" ? String(input.password ?? "") : "", keyFile: connection.auth === "key" ? connection.keyFile : "", passphrase: connection.auth === "key" ? String(input.passphrase ?? "") : "", fingerprint: connection.fingerprint });
		await bridge.command("close", { cid }).catch(() => {});
		return info;
	});
	ui("connect", async ({ id, password, passphrase }) => {
		await connect(id, { password, passphrase });
		await openFiles(id);
	});
	ui("disconnect", async ({ id }) => {
		sessions.delete(id);
		store.forget(id);
		await bridge.command("close", { cid: id }).catch(() => {});
		await push();
	});
	ui("openFiles", async ({ id }) => openFiles(id));
	ui("openTerminal", async ({ id }) => openTerminal(id));

	ui("caps", async ({ id }) => ({ caps: { mode: true, uploadFolder: true }, readOnly: store.get(id).readOnly }));
	ui("ls", async ({ id, path }) => {
		const result = await ssh(store.get(id), "ls", { path });
		return { path: result.path, entries: result.entries.map((entry) => ({ ...entry, copyPath: entry.path })) };
	});
	/** What was picked while something of its name is there already: token → path, until the answer. */
	const offered = new Map();
	function offer(path) {
		const token = newId("offer");
		offered.set(token, path);
		return token;
	}
	function accepted(token) {
		const path = offered.get(token);
		offered.delete(token);
		return path;
	}
	async function taken(connection, path, names) {
		const there = new Set((await ssh(connection, "ls", { path })).entries.map((entry) => entry.name));
		return names.filter((name) => there.has(name));
	}

	ui("taken", async ({ id, path, names }) => taken(store.get(id), path, names));
	ui("download", async ({ id, paths, replace }) => {
		const connection = store.get(id);
		const folder = replace ? accepted(replace) : await kalem.ui.pickPath({ folder: true, title: t("Download to") });
		if (!folder) return null;
		if (!replace) {
			const exists = [];
			for (const { name } of paths) if (await kalem.fs.exists(folder + sep + name)) exists.push(name);
			if (exists.length > 0) return { exists, into: folder, token: offer(folder) };
		}
		let files = 0;
		for (const item of paths) files += (await ssh(connection, "download", { path: item.path, file: folder + sep + item.name })).files;
		return { files, folder };
	});
	ui("upload", async ({ id, path, kind, replace }) => {
		const connection = store.get(id);
		writable(connection);
		const picked = replace ? accepted(replace) : await kalem.ui.pickPath({ folder: kind === "folder", title: kind === "folder" ? t("Upload a folder") : t("Upload a file") });
		if (!picked) return null;
		const name = picked.split(/[\\/]/).at(-1);
		if (!replace && (await taken(connection, path, [name])).length > 0) return { exists: [name], folder: kind === "folder", token: offer(picked) };
		const result = await ssh(connection, "upload", { file: picked, path: joinRemote(path, name) });
		return { name, files: result.files };
	});
	ui("uploadData", async ({ id, path, name, data }) => {
		const connection = store.get(id);
		writable(connection);
		await ssh(connection, "putBase64", { path: joinRemote(path, name), data });
	});
	ui("mkdir", async ({ id, path, name }) => {
		const connection = store.get(id);
		writable(connection);
		await ssh(connection, "mkdir", { path: joinRemote(path, name) });
	});
	ui("remove", async ({ id, paths }) => {
		const connection = store.get(id);
		writable(connection);
		for (const item of paths) await ssh(connection, "remove", { path: item.path });
		return { deleted: paths.length };
	});
	ui("rename", async ({ id, from, name }) => {
		const connection = store.get(id);
		writable(connection);
		if ((await taken(connection, parentOf(from), [name])).length > 0) throw new Error(t("{0} is already here.", name));
		await ssh(connection, "rename", { path: from, to: joinRemote(parentOf(from), name) });
	});
	ui("openFile", async ({ id, path, name }) => {
		const connection = store.get(id);
		await kalem.ui.openEditor("file", { key: `${id}:${path}`, title: name, tooltip: `${connection.user}@${connection.host}:${path}`, data: { id, root: "", path } });
	});
	ui("readFile", async ({ id, path }) => ssh(store.get(id), "readText", { path }));
	ui("writeFile", async ({ id, path, text }) => {
		const connection = store.get(id);
		writable(connection);
		await ssh(connection, "writeText", { path, text });
	});
	ui("info", async ({ id, path }) => {
		const stat = await ssh(store.get(id), "stat", { path });
		return { [t("Path")]: stat.path, [t("Size")]: stat.size, [t("Modified")]: stat.modified, [t("Permissions")]: stat.mode, UID: stat.owner, GID: stat.group };
	});

	ui("terminalState", async ({ id }) => {
		const connection = store.get(id);
		await ensure(connection);
		const session = sessions.get(id);
		return { name: connection.name, prompt: `${connection.user}@${connection.host}`, cwd: session.cwd, readOnly: connection.readOnly };
	});
	ui("exec", async ({ id, command }) => {
		const connection = store.get(id);
		await ensure(connection);
		const session = sessions.get(id);
		const result = await exec(connection, command, session.cwd);
		session.cwd = result.cwd || session.cwd;
		return result;
	});

	await kalem.commands.register("open", () => kalem.ui.showPane("hosts"));

	const connectionParam = { type: "string", description: "The connection's name (may be left out when there is only one)" };
	await kalem.assistant.registerTool(
		{ name: "ssh_connections", description: "The SSH servers set up in Kalem's SSH pane: address, user, whether they are read-only and connected.", parameters: { type: "object", properties: {}, required: [] } },
		async () => {
			const all = store.all();
			if (all.length === 0) return "No SSH server is set up.";
			return all.map((each) => `- ${each.name}: ${each.user}@${each.host}:${each.port}${each.readOnly ? ", read-only" : ""}, ${sessions.has(each.id) ? `connected (${sessions.get(each.id).server})` : "not connected"}`).join("\n");
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "ssh_list",
			description: "Lists a folder on an SSH server: names, sizes, dates and permissions. Without a path, the user's home folder.",
			parameters: { type: "object", properties: { connection: connectionParam, path: { type: "string" } }, required: [] },
		},
		async (input) => {
			const result = await ssh(store.find(input?.connection), "ls", { path: input?.path ?? "" });
			const lines = result.entries
				.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1))
				.map((entry) => `${entry.mode} ${String(entry.size).padStart(10)} ${entry.modified} ${entry.name}${entry.dir ? "/" : ""}`);
			return `${result.path}\n${lines.join("\n") || "(empty)"}`;
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "ssh_read",
			description: "Reads a text file (a log, a configuration) on an SSH server, at most 60 000 characters of it.",
			parameters: { type: "object", properties: { connection: connectionParam, path: { type: "string" } }, required: ["path"] },
		},
		async (input) => {
			const file = await ssh(store.find(input?.connection), "readText", { path: input.path });
			if (file.binary) return `${input.path} is not text (${file.size} bytes).`;
			return file.text.length > TOOL_TEXT || file.clipped ? `${file.text.slice(0, TOOL_TEXT)}\n… (${file.size} bytes in all)` : file.text;
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "ssh_run",
			description: "Runs a shell command on an SSH server (in the user's home folder, or the given folder) and returns its output and exit status. The user is asked first; read-only connections refuse it.",
			parameters: { type: "object", properties: { connection: connectionParam, command: { type: "string" }, cwd: { type: "string" } }, required: ["command"] },
			writes: true,
		},
		async (input) => {
			const connection = store.find(input?.connection);
			writable(connection);
			await ensure(connection);
			const result = await exec(connection, String(input.command), input.cwd || sessions.get(connection.id)?.home);
			const out = [`exit ${result.exit ?? "(timed out)"}`, result.stdout.trimEnd(), result.stderr.trim() ? `stderr:\n${result.stderr.trimEnd()}` : ""].filter(Boolean).join("\n");
			return out.length > TOOL_TEXT ? `${out.slice(0, TOOL_TEXT)}\n…` : out;
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "ssh_write",
			description: "Writes a text file on an SSH server (creating or replacing it). The user is asked first; read-only connections refuse it.",
			parameters: { type: "object", properties: { connection: connectionParam, path: { type: "string" }, text: { type: "string" } }, required: ["path", "text"] },
			writes: true,
		},
		async (input) => {
			const connection = store.find(input?.connection);
			writable(connection);
			const result = await ssh(connection, "writeText", { path: input.path, text: String(input.text) });
			return `Wrote ${result.bytes} bytes to ${input.path}.`;
		},
	);
}
