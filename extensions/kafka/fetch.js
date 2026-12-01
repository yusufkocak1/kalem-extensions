import { ownFile } from "./java.js";

/**
 * Downloads (once) the jars a helper needs from the Maven repository in the settings, the way
 * Maven would (mirrors, credentials, checksums), and returns their paths.
 */
export async function fetchJars(kalem, t, { java, home, join, folder, coordinates, onProgress = () => {} }) {
	const repository = String((await kalem.settings.get("mavenRepository")) || "https://repo1.maven.org/maven2");
	const dir = join(home, folder);
	const jars = join(dir, "lib");
	await kalem.fs.mkdir(jars);
	const wanted = coordinates.map((each) => {
		const [, artifact, version] = each.split(":");
		return join(jars, `${artifact}-${version}.jar`);
	});
	const present = await Promise.all(wanted.map((file) => kalem.fs.exists(file)));
	if (present.every(Boolean)) return wanted;
	const source = join(dir, "Fetch.java");
	await kalem.fs.writeText(source, await ownFile("Fetch.java"));
	const lines = await new Promise((resolve, reject) => {
		let text = "";
		let errors = "";
		kalem.process
			.spawn({ command: java, args: ["-Dfile.encoding=UTF-8", "-Djava.net.useSystemProxies=true", source, repository, jars, ...coordinates] }, (event) => {
				if (event.type === "output" && event.stream === "stdout") {
					text += event.text;
					for (const match of event.text.matchAll(/"event":"downloading","file":"([^"]+)"|"file":"([^"]+)","event":"downloading"/g)) onProgress(match[1] ?? match[2]);
				} else if (event.type === "output") errors += event.text.replace(/^Picked up .*\r?\n/gm, "");
				else if (event.type === "error") reject(new Error(event.message));
				else if (event.type === "exit") resolve({ text, errors, code: event.code });
			})
			.catch(reject);
	});
	const results = lines.text
		.split(/\r?\n/)
		.filter((line) => line.startsWith("{"))
		.map((line) => JSON.parse(line))
		.filter((line) => line.coordinates);
	const failed = results.find((line) => !line.ok);
	if (failed) throw new Error(t("{0} could not be downloaded from {1}: {2}. Set a Maven repository you can reach in the extension's settings.", failed.coordinates, repository, failed.error));
	if (results.length !== coordinates.length) throw new Error(lines.errors.trim() || t("The libraries could not be downloaded."));
	return wanted;
}
