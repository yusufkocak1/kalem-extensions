import { javaCommand, javaMajor, javaProperties, ownFile, startHelper } from "./java.js";

/**
 * The extension's Java helper, started on first use: `command(op, input)` sends it one command
 * and resolves with its answer. `onEvent` gets what it sends on its own (`{ event: … }`).
 */
export function javaBridge(kalem, t, { file, folder, title, classpath = async () => [], onEvent = () => {}, onExit = () => {} }) {
	const sep = kalem.platform === "win32" ? "\\" : "/";
	const join = (...parts) => parts.map((part, index) => (index === 0 ? part.replace(/[\\/]+$/, "") : part)).join(sep);
	let helper = null;
	let starting = null;
	let home = null;
	let next = 0;
	const waiting = new Map();

	async function javaHome() {
		const java = javaCommand(await kalem.settings.get("java"), kalem.platform);
		let properties;
		try {
			properties = await javaProperties(kalem, java);
		} catch (error) {
			throw new Error(t("Java was not found ({0}). The {1} extension needs Java 17 or later: set it in the extension's settings, or put java on the PATH.", error.message.split("\n")[0], title));
		}
		if (javaMajor(properties) < 17) throw new Error(t("The {0} extension needs Java 17 or later; {1} is {2}.", title, java, properties["java.version"] ?? "?"));
		home = join(properties["user.home"], ".kalem");
		return java;
	}

	async function ensure() {
		if (helper !== null) return helper;
		if (starting !== null) return starting;
		starting = (async () => {
			const java = await javaHome();
			const dir = join(home, folder);
			await kalem.fs.mkdir(dir);
			const source = join(dir, file);
			await kalem.fs.writeText(source, await ownFile(file));
			const jars = await classpath({ home, join, java });
			const args = jars.length > 0 ? ["-cp", jars.join(kalem.platform === "win32" ? ";" : ":"), source] : [source];
			helper = await startHelper(kalem, {
				java,
				file: args[0],
				args: args.slice(1),
				onMessage: (message) => {
					if (message.event === "log") {
						kalem.log(message.message);
						return;
					}
					if (message.event) {
						onEvent(message);
						return;
					}
					const wait = waiting.get(message.id);
					if (wait === undefined) return;
					waiting.delete(message.id);
					if (message.ok) wait.resolve(message.result);
					else wait.reject(Object.assign(new Error(message.error), { closed: message.closed === true }));
				},
				onLog: (text) => kalem.log(text),
				onExit: (message) => {
					helper = null;
					for (const wait of waiting.values()) wait.reject(Object.assign(new Error(t("The Java helper stopped: {0}", message)), { closed: true }));
					waiting.clear();
					onExit(message);
				},
			});
			return helper;
		})();
		try {
			return await starting;
		} finally {
			starting = null;
		}
	}

	return {
		ensure,
		join,
		home: async () => {
			if (home === null) await javaHome();
			return home;
		},
		running: () => helper !== null,
		async command(op, input = {}) {
			const bridge = await ensure();
			const id = ++next;
			const result = new Promise((resolve, reject) => waiting.set(id, { resolve, reject }));
			await bridge.send({ ...input, id, op });
			return result;
		},
		async stop() {
			if (helper !== null) await helper.stop();
		},
	};
}
