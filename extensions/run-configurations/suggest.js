/** Configurations for the npm, Maven and Gradle projects of a folder and of the folders in it. */
const SCRIPTS = ["dev", "start", "serve", "test", "build"];
const LEFT_OUT = new Set(["node_modules", "target", "build", "dist", "out"]);
const MOST = 8;

export async function suggestions(folder, fs, paths) {
	const inside = (await fs.list(folder).catch(() => [])).filter((entry) => entry.type === "folder" && !entry.name.startsWith(".") && !LEFT_OUT.has(entry.name));
	const found = [];
	for (const name of ["", ...inside.map((entry) => entry.name)]) {
		const dir = name === "" ? folder : paths.join(folder, name);
		const read = (file) => fs.readText(paths.join(dir, file)).catch(() => null);
		const add = (type, what, fields) => found.push({ name: name === "" ? what : `${name}: ${what}`, type, ...fields, ...(name === "" ? {} : { workingDir: name }) });
		const [npm, pom, groovy, kotlin] = await Promise.all(["package.json", "pom.xml", "build.gradle", "build.gradle.kts"].map(read));
		if (npm !== null) {
			let scripts = {};
			try {
				scripts = JSON.parse(npm).scripts ?? {};
			} catch {}
			for (const script of SCRIPTS.filter((each) => typeof scripts[each] === "string").slice(0, 3)) add("npm", `npm ${script}`, { script });
		}
		if (pom !== null) {
			const goals = pom.includes("spring-boot-maven-plugin") ? "spring-boot:run" : "clean install";
			add("maven", `mvn ${goals}`, { goals });
		}
		const gradle = groovy ?? kotlin;
		if (gradle !== null) {
			const tasks = gradle.includes("org.springframework.boot") ? "bootRun" : "build";
			add("gradle", `gradle ${tasks}`, { tasks });
		}
		if (found.length >= MOST) break;
	}
	return found.slice(0, MOST);
}
