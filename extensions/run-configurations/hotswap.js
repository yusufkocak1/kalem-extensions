/**
 * Hot swap as JRebel does it: HotswapAgent runs in the application's JVM and
 * reloads the classes that change in its classes folders. Kalem compiles only
 * the sources that changed and copies the new classes and resources in.
 * With JetBrains Runtime (-XX:+AllowEnhancedClassRedefinition) methods and
 * fields can be added, renamed or removed; any other JVM reloads method bodies.
 */

export const AGENT_VERSION = "2.0.5";
export const AGENT_ARTIFACT = `org.hotswapagent:hotswap-agent:${AGENT_VERSION}`;
export const AGENT_FILE = `hotswap-agent-${AGENT_VERSION}.jar`;

const OPENS = [
	"java.base/java.lang",
	"java.base/java.lang.reflect",
	"java.base/java.io",
	"java.base/java.net",
	"java.base/jdk.internal.loader",
	"java.base/sun.security.action",
	"java.desktop/java.beans",
	"java.desktop/com.sun.beans",
	"java.desktop/com.sun.beans.introspect",
	"java.desktop/com.sun.beans.util",
].map((module) => `--add-opens=${module}=ALL-UNNAMED`);

/** What to ask the JVM, from the best to the least: each is tried with `-version`. */
export const PROBES = [
	{
		mode: "full",
		probe: ["-XX:+AllowEnhancedClassRedefinition", "-XX:HotswapAgent=external"],
		options: ["-XX:+AllowEnhancedClassRedefinition", "-XX:HotswapAgent=external"],
	},
	{
		mode: "full",
		probe: ["-XX:+AllowEnhancedClassRedefinition"],
		options: ["-XX:+AllowEnhancedClassRedefinition", ...OPENS],
	},
	{ mode: "bodies", probe: [OPENS[0]], options: OPENS },
	{ mode: "bodies", probe: [], options: [] },
];

export const agentOption = (jar) => `-javaagent:${jar}=autoHotswap=true`;

/** The command that fetches the agent with the user's own Maven (its mirrors and proxy). */
export function agentDownload(dir, platform) {
	return {
		title: `Hot swap: downloading HotswapAgent ${AGENT_VERSION} (Maven)`,
		command: "mvn",
		args: [
			"-q",
			"-B",
			"org.apache.maven.plugins:maven-dependency-plugin:3.8.1:copy",
			`-Dartifact=${AGENT_ARTIFACT}`,
			`-DoutputDirectory=${dir}`,
		],
		shell: platform === "win32",
		cwd: dir,
	};
}

const MAVEN_COMPILE = ["-q", "compile", "-Dmaven.compiler.useIncrementalCompilation=false"];

/** Compiles only the changed sources of a module, from the root project when it is one. */
export async function compileStep(build, root, module, fs, paths, platform) {
	const win = platform === "win32";
	const moduleDir = paths.join(
		root,
		...String(module ?? "")
			.split("/")
			.filter(Boolean),
	);
	if (build === "maven") {
		const wrapper = paths.join(root, win ? "mvnw.cmd" : "mvnw");
		const rootIsProject = await fs.exists(paths.join(root, "pom.xml"));
		const inModule = !rootIsProject || !module;
		return {
			command: (await fs.exists(wrapper)) && rootIsProject ? wrapper : "mvn",
			args: [...MAVEN_COMPILE, ...(inModule ? [] : ["-pl", module, "-am"])],
			cwd: inModule ? moduleDir : root,
			shell: win,
		};
	}
	if (build === "gradle") {
		const wrapper = paths.join(root, win ? "gradlew.bat" : "gradlew");
		const hasWrapper = await fs.exists(wrapper);
		const task = hasWrapper && module ? `:${module.replace(/\//g, ":")}:classes` : "classes";
		return {
			command: hasWrapper ? wrapper : "gradle",
			args: ["-q", task],
			cwd: hasWrapper ? root : moduleDir,
			shell: win,
		};
	}
	return null;
}

const SOURCE_DIRS = ["src/main", "src"];

async function sourcesOf(moduleDir, fs, paths) {
	for (const dir of SOURCE_DIRS) {
		const path = paths.join(moduleDir, ...dir.split("/"));
		if (await fs.exists(path)) return [path];
	}
	return [];
}

/**
 * An Application's hot swap: its classpath folders run from copies of their
 * own, so a build that rewrites every class reloads only the ones that changed.
 */
export async function applicationTargets(cwd, entries, base, fs, paths, platform) {
	const build = (await fs.exists(paths.join(cwd, "pom.xml")))
		? "maven"
		: (await fs.exists(paths.join(cwd, "build.gradle"))) ||
				(await fs.exists(paths.join(cwd, "build.gradle.kts")))
			? "gradle"
			: null;
	const copies = [];
	const classpath = [];
	for (const entry of entries) {
		const info = await fs.stat(entry);
		if (info !== null && info.type === "file") {
			classpath.push(entry);
			continue;
		}
		const to = paths.join(base, `classes-${copies.length + 1}`);
		copies.push({ from: entry, to });
		classpath.push(to);
	}
	const compile = await compileStep(build, cwd, "", fs, paths, platform);
	return {
		classpath,
		targets: [
			{
				name: cwd.split(/[\\/]/).pop(),
				compile,
				copies,
				watch: compile === null ? copies.map((each) => each.from) : await sourcesOf(cwd, fs, paths),
				initial: "copy",
			},
		],
	};
}

/** A Tomcat's hot swap: each exploded artifact a build tool makes gets the new classes and web files. */
export async function tomcatTargets(deployments, folder, fs, paths, platform) {
	const targets = [];
	const skipped = [];
	for (const each of deployments) {
		if (each.kind !== "exploded" || each.build !== "maven") {
			skipped.push(each.id ?? each.artifact);
			continue;
		}
		const root = each.project ? paths.resolve(folder, each.project) : folder;
		const moduleDir = paths.join(
			root,
			...String(each.module ?? "")
				.split("/")
				.filter(Boolean),
		);
		targets.push({
			name: each.id ?? each.artifact,
			compile: await compileStep("maven", root, each.module, fs, paths, platform),
			copies: [
				{
					from: paths.join(moduleDir, "target", "classes"),
					to: paths.join(each.path, "WEB-INF", "classes"),
				},
				{ from: paths.join(moduleDir, "src", "main", "webapp"), to: each.path },
			],
			watch: await sourcesOf(moduleDir, fs, paths),
			initial: "record",
		});
	}
	return { targets, skipped };
}

/**
 * Copies what changed in `from` since it was last seen to `to`; `seen` keeps
 * each file's time. With `record`, only remembers the times. Returns the count.
 */
export async function syncTree(fs, paths, from, to, seen, record = false) {
	let count = 0;
	const walk = async (source, target) => {
		let entries;
		try {
			entries = await fs.list(source);
		} catch {
			return;
		}
		for (const entry of entries) {
			const path = paths.join(source, entry.name);
			const copy = paths.join(target, entry.name);
			if (entry.type === "folder") {
				await walk(path, copy);
				continue;
			}
			const info = await fs.stat(path);
			if (info === null || seen.get(path) === info.modified) continue;
			seen.set(path, info.modified);
			if (record) continue;
			await fs.copy(path, copy);
			count++;
		}
	};
	await walk(from, to);
	return count;
}

/** A small Java program that says "changed" each time the folders settle after a change. */
export const WATCHER_CLASS = "KalemWatch";
export const WATCHER_SOURCE = `import java.io.IOException;
import java.nio.file.*;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.TimeUnit;

public class KalemWatch {
    public static void main(String[] args) throws Exception {
        WatchService watcher = FileSystems.getDefault().newWatchService();
        Map<WatchKey, Path> keys = new HashMap<>();
        for (String arg : args) register(Paths.get(arg), watcher, keys);
        System.out.println("watching " + keys.size());
        System.out.flush();
        int changes = 0;
        while (true) {
            WatchKey key = changes == 0 ? watcher.take() : watcher.poll(400, TimeUnit.MILLISECONDS);
            if (key == null) {
                System.out.println("changed");
                System.out.flush();
                changes = 0;
                continue;
            }
            Path dir = keys.get(key);
            for (WatchEvent<?> event : key.pollEvents()) {
                if (event.kind() == StandardWatchEventKinds.OVERFLOW || dir == null) {
                    changes++;
                    continue;
                }
                Path path = dir.resolve((Path) event.context());
                String name = path.getFileName().toString();
                if (name.startsWith(".") || name.endsWith("~") || name.endsWith(".tmp")
                        || name.endsWith(".kalem-tmp") || name.endsWith(".swp")) continue;
                if (event.kind() == StandardWatchEventKinds.ENTRY_CREATE && Files.isDirectory(path))
                    register(path, watcher, keys);
                changes++;
            }
            if (!key.reset()) keys.remove(key);
        }
    }

    static void register(Path root, WatchService watcher, Map<WatchKey, Path> keys) throws IOException {
        if (!Files.isDirectory(root)) return;
        Files.walkFileTree(root, new SimpleFileVisitor<Path>() {
            @Override
            public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) throws IOException {
                keys.put(dir.register(watcher, StandardWatchEventKinds.ENTRY_CREATE,
                        StandardWatchEventKinds.ENTRY_MODIFY, StandardWatchEventKinds.ENTRY_DELETE), dir);
                return FileVisitResult.CONTINUE;
            }
        });
    }
}
`;
