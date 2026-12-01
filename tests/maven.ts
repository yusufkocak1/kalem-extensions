import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXTENSIONS } from "./paths.js";

/** Where jars from Maven Central are kept between test runs. */
const CACHE = join(tmpdir(), "kalem-test-maven");

/**
 * Jars from Maven Central (downloaded once into a cache, with the extensions' own Fetch.java),
 * or null when Maven Central cannot be reached.
 */
export async function centralJars(coordinates: readonly string[]): Promise<Map<string, string> | null> {
	await mkdir(CACHE, { recursive: true });
	const files = new Map(coordinates.map((each) => {
		const [, artifact, version] = each.split(":");
		return [each, join(CACHE, `${artifact}-${version}.jar`)];
	}));
	if ([...files.values()].every((file) => existsSync(file))) return files;
	try {
		execFileSync("java", [join(EXTENSIONS, "ssh", "Fetch.java"), "https://repo1.maven.org/maven2", CACHE, ...coordinates], { stdio: "pipe", timeout: 240_000 });
	} catch {
		return null;
	}
	return [...files.values()].every((file) => existsSync(file)) ? files : null;
}

/** A Maven repository on this computer that serves the given jars (and their .sha1) at their Maven paths. */
export async function fakeMaven(jars: Map<string, string>) {
	const served = new Map<string, Buffer>();
	for (const [coordinates, file] of jars) {
		const [group, artifact, version] = coordinates.split(":");
		const path = `/repo/${group.replaceAll(".", "/")}/${artifact}/${version}/${artifact}-${version}.jar`;
		const bytes = await readFile(file);
		served.set(path, bytes);
		served.set(`${path}.sha1`, Buffer.from(createHash("sha1").update(bytes).digest("hex")));
	}
	const seen: string[] = [];
	const server = createServer((request, response) => {
		seen.push(request.url ?? "");
		const body = served.get(request.url ?? "");
		response.writeHead(body ? 200 : 404);
		response.end(body);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/repo`,
		seen,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}
