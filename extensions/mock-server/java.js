/** Runs a Java helper shipped with the extension (`java Helper.java`) and talks to it in JSON lines. */

const PROPERTY = /^\s*([\w.]+) = (.*)$/;

/** Asks a JVM for its properties: the user's home, the Java version. */
export function javaProperties(kalem, java) {
	return new Promise((resolve, reject) => {
		let text = "";
		kalem.process
			.spawn({ command: java, args: ["-XshowSettings:properties", "-version"] }, (event) => {
				if (event.type === "output") text += event.text;
				else if (event.type === "error") reject(new Error(event.message));
				else if (event.type === "exit") {
					const properties = {};
					for (const line of text.split(/\r?\n/)) {
						const match = PROPERTY.exec(line);
						if (match) properties[match[1]] = match[2].trim();
					}
					if (event.code !== 0 || !properties["user.home"])
						reject(new Error(text.trim() || `${java} exited with ${event.code}`));
					else resolve(properties);
				}
			})
			.catch(reject);
	});
}

export const javaMajor = (properties) =>
	Number(String(properties["java.specification.version"] ?? "0").replace(/^1\./, "")) || 0;

/** `java` from a setting: a JDK folder, a java executable, or empty for the PATH's. */
export function javaCommand(setting, platform) {
	const value = String(setting ?? "").trim();
	if (value === "") return "java";
	if (/[\\/]java(?:\.exe)?$/i.test(value) || value === "java") return value;
	const sep = platform === "win32" ? "\\" : "/";
	return `${value.replace(/[\\/]+$/, "")}${sep}bin${sep}java${platform === "win32" ? ".exe" : ""}`;
}

/** The text of one of the extension's own files. */
export async function ownFile(name) {
	const response = await fetch(`/${name}`);
	if (!response.ok) throw new Error(`${name} is missing from the extension.`);
	return response.text();
}

/**
 * Starts the helper; `onMessage` gets each JSON line it writes, `onExit` its end.
 * Resolves once the helper says it is ready.
 */
export function startHelper(kalem, { java, file, args = [], onMessage, onExit, onLog }) {
	return new Promise((resolve, reject) => {
		let buffer = "";
		let ready = false;
		let id = null;
		let errors = "";
		const helper = {
			send: (message) => kalem.process.write(id, `${JSON.stringify(message)}\n`),
			stop: () => (id === null ? Promise.resolve() : kalem.process.kill(id)),
			info: null,
		};
		kalem.process
			.spawn(
				{ command: java, args: ["-Dfile.encoding=UTF-8", "-Djava.net.useSystemProxies=true", file, ...args] },
				(event) => {
					if (event.type === "output" && event.stream === "stdout") {
						buffer += event.text;
						let end = buffer.indexOf("\n");
						while (end !== -1) {
							const line = buffer.slice(0, end).trim();
							buffer = buffer.slice(end + 1);
							end = buffer.indexOf("\n");
							if (line === "") continue;
							let message;
							try {
								message = JSON.parse(line);
							} catch {
								onLog?.(line);
								continue;
							}
							if (!ready && message.event === "ready") {
								ready = true;
								helper.info = message;
								resolve(helper);
								continue;
							}
							onMessage(message);
						}
					} else if (event.type === "output") {
						const text = event.text.replace(/^Picked up .*\r?\n/gm, "");
						if (text.trim() === "") return;
						errors = (errors + text).slice(-8000);
						onLog?.(text);
					} else if (event.type === "exit" || event.type === "error") {
						const message =
							event.type === "error" ? event.message : errors.trim() || `exited with ${event.code}`;
						if (!ready) reject(new Error(message));
						onExit?.(message);
					}
				},
			)
			.then(
				(pid) => {
					id = pid;
				},
				reject,
			);
	});
}
