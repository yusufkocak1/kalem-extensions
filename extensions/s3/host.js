import { javaBridge } from "./bridge.js";
import { connectionStore, newId } from "./connections.js";
import { translator } from "./i18n.js";

const MAX_FILES = 5000;
const TOOL_TEXT = 100_000;
const WEEK = 7 * 24 * 3600;

function normalize(raw = {}) {
	return {
		id: typeof raw.id === "string" && raw.id !== "" ? raw.id : newId(),
		name: String(raw.name ?? "").trim() || String(raw.endpoint ?? "").trim() || "AWS S3",
		endpoint: String(raw.endpoint ?? "").trim(),
		region: String(raw.region ?? "").trim() || "us-east-1",
		accessKey: String(raw.accessKey ?? "").trim(),
		savePassword: raw.savePassword === true,
		secretKey: String(raw.secretKey ?? ""),
		sessionToken: String(raw.sessionToken ?? "").trim(),
		pathStyle: raw.pathStyle !== false,
		trustAll: raw.trustAll === true,
		readOnly: raw.readOnly === true,
		buckets: String(raw.buckets ?? "").trim(),
	};
}

const baseName = (path) => path.replace(/\/+$/, "").split("/").at(-1);

export async function activate(kalem) {
	const t = translator(kalem.language);
	const sep = kalem.platform === "win32" ? "\\" : "/";
	const store = await connectionStore(kalem, t, { normalize, secrets: ["secretKey"] });
	const bridge = javaBridge(kalem, t, { file: "S3Bridge.java", folder: "s3", title: "S3" });

	const snapshot = () => ({ type: "state", connections: store.view() });
	const push = () => kalem.ui.post(snapshot());

	function conn(connection, given) {
		const used = store.resolved(connection, given);
		if (used.secretKey === "") throw Object.assign(new Error(t("Type the secret key of {0}: it is not saved.", connection.name)), { needsSecret: true });
		return { endpoint: used.endpoint, region: used.region, accessKey: used.accessKey, secretKey: used.secretKey, sessionToken: used.sessionToken, pathStyle: used.pathStyle, trustAll: used.trustAll };
	}

	const s3 = (connection, op, input = {}) => bridge.command(op, { conn: conn(connection), ...input });

	function writable(connection) {
		if (connection.readOnly) throw new Error(t("{0} is read-only.", connection.name));
	}

	async function buckets(connection) {
		const listed = connection.buckets
			.split(/[\s,]+/)
			.filter(Boolean)
			.map((name) => ({ name }));
		if (listed.length > 0) return listed;
		return s3(connection, "buckets");
	}

	/** Every object under a prefix. */
	async function everything(connection, bucket, prefix) {
		const out = [];
		let token = "";
		do {
			const page = await s3(connection, "list", { bucket, prefix, token, delimit: false });
			out.push(...page.objects);
			token = page.next;
		} while (token && out.length < MAX_FILES);
		if (token) throw new Error(t("More than {0} objects are under {1}.", MAX_FILES, prefix));
		return out;
	}

	async function pickFolder(title) {
		return kalem.ui.pickPath({ folder: true, title });
	}

	/** A local folder's files, with their paths relative to it. */
	async function localFiles(folder, relative = "", out = []) {
		for (const entry of await kalem.fs.list(folder + (relative ? sep + relative : ""))) {
			const path = relative ? `${relative}/${entry.name}` : entry.name;
			if (entry.type === "folder") await localFiles(folder, path, out);
			else out.push(path);
			if (out.length > MAX_FILES) throw new Error(t("More than {0} files are in {1}.", MAX_FILES, folder));
		}
		return out;
	}

	const ui = (name, handler) => kalem.ui.handle(name, handler);
	ui("state", async () => snapshot());
	ui("save", async (input) => {
		const saved = await store.save(input);
		await push();
		return saved.id;
	});
	ui("removeConnection", async ({ id }) => {
		await store.remove(id);
		await push();
	});
	ui("test", async (input) => {
		const connection = normalize(input);
		const raw = { endpoint: connection.endpoint, region: connection.region, accessKey: connection.accessKey, secretKey: String(input.secretKey ?? ""), sessionToken: connection.sessionToken, pathStyle: connection.pathStyle, trustAll: connection.trustAll };
		const named = connection.buckets.split(/[\s,]+/).filter(Boolean);
		if (named.length > 0) {
			await bridge.command("list", { conn: raw, bucket: named[0], max: 1 });
			return named.length;
		}
		return (await bridge.command("buckets", { conn: raw })).length;
	});
	ui("buckets", async ({ id, secretKey }) => {
		const connection = store.get(id);
		if (secretKey) store.resolved(connection, { secretKey });
		return buckets(connection);
	});
	ui("createBucket", async ({ id, name }) => {
		const connection = store.get(id);
		writable(connection);
		await s3(connection, "createBucket", { bucket: name });
	});
	ui("openBucket", async ({ id, bucket, prefix = "" }) => {
		const connection = store.get(id);
		await kalem.ui.openEditor("browser", {
			key: `${id}:${bucket}`,
			title: bucket,
			tooltip: `${connection.name} › ${bucket}`,
			data: { id, root: bucket, path: prefix, rootLabel: bucket, base: "" },
		});
	});

	ui("caps", async ({ id }) => ({ caps: { link: true, uploadFolder: true }, readOnly: store.get(id).readOnly }));
	ui("ls", async ({ id, root, path, token }) => {
		const connection = store.get(id);
		const prefix = path && !path.endsWith("/") ? `${path}/` : (path ?? "");
		const page = await s3(connection, "list", { bucket: root, prefix, token: token ?? "", delimit: true });
		return {
			path: prefix,
			next: page.next,
			entries: [
				...page.folders.map((folder) => ({ name: baseName(folder), path: folder, dir: true, copyPath: `s3://${root}/${folder}` })),
				...page.objects
					.filter((object) => object.key !== prefix)
					.map((object) => ({ name: baseName(object.key), path: object.key, size: object.size, modified: object.modified, copyPath: `s3://${root}/${object.key}` })),
			],
		};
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
	async function isTaken(connection, bucket, key) {
		// The key itself comes first of those that begin with it.
		const { objects } = await s3(connection, "list", { bucket, prefix: key, delimit: false, max: 1 });
		return objects.length > 0 && (key.endsWith("/") || objects[0].key === key);
	}

	ui("taken", async ({ id, root, path, names }) => {
		const out = [];
		for (const name of names) if (await isTaken(store.get(id), root, `${path}${name}`)) out.push(name);
		return out;
	});
	ui("download", async ({ id, root, paths, replace }) => {
		const connection = store.get(id);
		const folder = replace ? accepted(replace) : await pickFolder(t("Download to"));
		if (!folder) return null;
		if (!replace) {
			const exists = [];
			for (const { name } of paths) if (await kalem.fs.exists(folder + sep + name)) exists.push(name);
			if (exists.length > 0) return { exists, into: folder, token: offer(folder) };
		}
		let files = 0;
		for (const item of paths) {
			if (item.dir) {
				const parent = item.path.slice(0, item.path.length - item.name.length - 1);
				for (const object of await everything(connection, root, item.path)) {
					if (object.key.endsWith("/")) continue;
					const relative = object.key.slice(parent.length).split("/").join(sep);
					await s3(connection, "download", { bucket: root, key: object.key, file: folder + sep + relative });
					files++;
				}
			} else {
				await s3(connection, "download", { bucket: root, key: item.path, file: folder + sep + item.name });
				files++;
			}
		}
		return { files, folder };
	});
	ui("upload", async ({ id, root, path, kind, replace }) => {
		const connection = store.get(id);
		writable(connection);
		const picked = replace ? accepted(replace) : await kalem.ui.pickPath({ folder: kind === "folder", title: kind === "folder" ? t("Upload a folder") : t("Upload a file") });
		if (!picked) return null;
		const name = picked.split(/[\\/]/).at(-1);
		if (!replace && (await isTaken(connection, root, `${path}${name}${kind === "folder" ? "/" : ""}`))) return { exists: [name], folder: kind === "folder", token: offer(picked) };
		if (kind !== "folder") {
			await s3(connection, "upload", { bucket: root, key: `${path}${name}`, file: picked });
			return { name, files: 1 };
		}
		const files = await localFiles(picked);
		for (const relative of files) await s3(connection, "upload", { bucket: root, key: `${path}${name}/${relative}`, file: picked + sep + relative.split("/").join(sep) });
		return { name, files: files.length };
	});
	ui("uploadData", async ({ id, root, path, name, data, contentType }) => {
		const connection = store.get(id);
		writable(connection);
		await s3(connection, "putBase64", { bucket: root, key: `${path}${name}`, data, contentType });
	});
	ui("mkdir", async ({ id, root, path, name }) => {
		const connection = store.get(id);
		writable(connection);
		await s3(connection, "putText", { bucket: root, key: `${path}${name.replace(/\/+$/, "")}/`, text: "" });
	});
	ui("remove", async ({ id, root, paths }) => {
		const connection = store.get(id);
		writable(connection);
		const keys = [];
		for (const item of paths) {
			if (item.dir) keys.push(...(await everything(connection, root, item.path)).map((object) => object.key), item.path);
			else keys.push(item.path);
		}
		await s3(connection, "delete", { bucket: root, keys: [...new Set(keys)] });
		return { deleted: paths.length };
	});
	ui("rename", async ({ id, root, from, name, dir }) => {
		const connection = store.get(id);
		writable(connection);
		const parent = from.replace(/\/$/, "").split("/").slice(0, -1).join("/");
		const to = `${parent ? `${parent}/` : ""}${name}${dir ? "/" : ""}`;
		if (await isTaken(connection, root, to)) throw new Error(t("{0} is already here.", name));
		const moves = dir ? (await everything(connection, root, from)).map((object) => [object.key, to + object.key.slice(from.length)]) : [[from, to]];
		for (const [source, target] of moves) await s3(connection, "copy", { bucket: root, from: source, key: target });
		await s3(connection, "delete", { bucket: root, keys: moves.map(([source]) => source) });
	});
	ui("openFile", async ({ id, root, path, name }) => {
		await kalem.ui.openEditor("file", { key: `${id}:${root}:${path}`, title: name, tooltip: `s3://${root}/${path}`, data: { id, root, path } });
	});
	ui("readFile", async ({ id, root, path }) => s3(store.get(id), "text", { bucket: root, key: path }));
	ui("writeFile", async ({ id, root, path, text, contentType }) => {
		const connection = store.get(id);
		writable(connection);
		await s3(connection, "putText", { bucket: root, key: path, text, contentType });
	});
	ui("info", async ({ id, root, path, dir }) => {
		const base = { [t("Address")]: `s3://${root}/${path}` };
		if (dir) return base;
		return { ...base, ...(await s3(store.get(id), "head", { bucket: root, key: path })) };
	});
	ui("link", async ({ id, root, path }) => s3(store.get(id), "presign", { bucket: root, key: path, expires: WEEK }));

	await kalem.commands.register("open", () => kalem.ui.showPane("buckets"));

	const connectionParam = { type: "string", description: "The connection's name (may be left out when there is only one)" };
	await kalem.assistant.registerTool(
		{
			name: "s3_buckets",
			description: "The S3 connections set up in Kalem's S3 pane and their buckets.",
			parameters: { type: "object", properties: { connection: connectionParam }, required: [] },
		},
		async (input) => {
			const all = input?.connection ? [store.find(input.connection)] : store.all();
			if (all.length === 0) return "No S3 connection is set up.";
			const lines = [];
			for (const connection of all) {
				const head = `${connection.name} (${connection.endpoint || `AWS ${connection.region}`}${connection.readOnly ? ", read-only" : ""})`;
				try {
					lines.push(`${head}: ${(await buckets(connection)).map((bucket) => bucket.name).join(", ") || "no buckets"}`);
				} catch (error) {
					lines.push(`${head}: ${error.message}`);
				}
			}
			return lines.join("\n");
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "s3_list",
			description: "Lists a bucket's folders and objects under a prefix (like a folder), with sizes and dates.",
			parameters: { type: "object", properties: { connection: connectionParam, bucket: { type: "string" }, prefix: { type: "string" } }, required: ["bucket"] },
		},
		async (input) => {
			const connection = store.find(input?.connection);
			const prefix = input.prefix ? (input.prefix.endsWith("/") ? input.prefix : `${input.prefix}/`) : "";
			const page = await s3(connection, "list", { bucket: input.bucket, prefix, delimit: true });
			const lines = [...page.folders.map((folder) => `${folder} (folder)`), ...page.objects.filter((object) => object.key !== prefix).map((object) => `${object.key} ${object.size} bytes, ${object.modified}`)];
			return lines.length === 0 ? `Nothing is under s3://${input.bucket}/${prefix}.` : `${lines.join("\n")}${page.next ? "\n… more" : ""}`;
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "s3_read",
			description: "Reads a text object (JSON, CSV, logs, configuration) from S3, at most 100 KB of it.",
			parameters: { type: "object", properties: { connection: connectionParam, bucket: { type: "string" }, key: { type: "string" } }, required: ["bucket", "key"] },
		},
		async (input) => {
			const file = await s3(store.find(input?.connection), "text", { bucket: input.bucket, key: input.key });
			if (file.binary) return `s3://${input.bucket}/${input.key} is not text (${file.size} bytes, ${file.contentType}).`;
			const text = file.text.length > TOOL_TEXT ? `${file.text.slice(0, TOOL_TEXT)}\n… (${file.size} bytes in all)` : file.text;
			return file.clipped ? `${text}\n… (${file.size} bytes in all)` : text;
		},
	);
	await kalem.assistant.registerTool(
		{
			name: "s3_write",
			description: "Writes a text object to S3 (creating or replacing it). The user is asked first; read-only connections refuse it.",
			parameters: { type: "object", properties: { connection: connectionParam, bucket: { type: "string" }, key: { type: "string" }, text: { type: "string" }, contentType: { type: "string" } }, required: ["bucket", "key", "text"] },
			writes: true,
		},
		async (input) => {
			const connection = store.find(input?.connection);
			writable(connection);
			const result = await s3(connection, "putText", { bucket: input.bucket, key: input.key, text: String(input.text), contentType: input.contentType ?? "" });
			return `Wrote ${result.bytes} bytes to s3://${input.bucket}/${input.key}.`;
		},
	);
}
