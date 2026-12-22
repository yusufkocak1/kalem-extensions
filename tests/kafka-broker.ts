import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tempDir } from "./launch.js";

const JARS = join(tmpdir(), "kalem-test-kafka");

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as { port: number }).port;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}

async function listening(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = new Socket();
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => resolve(false));
		socket.connect(port, "127.0.0.1");
	});
}

/** The broker's jars (tests/fake-kafka/pom.xml, gathered by Maven once), or null without Maven. */
export function brokerJars(): string | null {
	if (existsSync(JARS) && readdirSync(JARS).some((name) => name.startsWith("kafka_2.13"))) return JARS;
	try {
		execFileSync("mvn", ["-q", "-B", "-f", join(import.meta.dirname, "fake-kafka", "pom.xml"), "dependency:copy-dependencies", `-DoutputDirectory=${JARS}`], { stdio: "pipe", timeout: 300_000 });
	} catch {
		return null;
	}
	return JARS;
}

/** A one-node Kafka (KRaft, broker and controller in one) on free ports; with `acls`, it keeps ACLs (everyone is a super user). */
export async function kafkaBroker(jars: string, { acls = false } = {}) {
	const [port, controller] = [await freePort(), await freePort()];
	const dir = await tempDir("kafka");
	await mkdir(join(dir, "data"));
	const config = join(dir, "server.properties");
	await writeFile(
		config,
		[
			"process.roles=broker,controller",
			"node.id=1",
			`controller.quorum.bootstrap.servers=127.0.0.1:${controller}`,
			`listeners=PLAINTEXT://127.0.0.1:${port},CONTROLLER://127.0.0.1:${controller}`,
			`advertised.listeners=PLAINTEXT://127.0.0.1:${port}`,
			"controller.listener.names=CONTROLLER",
			"listener.security.protocol.map=PLAINTEXT:PLAINTEXT,CONTROLLER:PLAINTEXT",
			`log.dirs=${join(dir, "data")}`,
			"offsets.topic.replication.factor=1",
			"offsets.topic.num.partitions=1",
			"transaction.state.log.replication.factor=1",
			"transaction.state.log.min.isr=1",
			"group.initial.rebalance.delay.ms=0",
			...(acls ? ["authorizer.class.name=org.apache.kafka.metadata.authorizer.StandardAuthorizer", "super.users=User:ANONYMOUS", "allow.everyone.if.no.acl.found=true"] : []),
		].join("\n"),
	);
	const classpath = join(jars, "*");
	execFileSync("java", ["-cp", classpath, "kafka.tools.StorageTool", "format", "-t", "kalemTestCluster00000A", "-c", config, "--standalone"], { stdio: "pipe" });
	const broker = spawn("java", ["-Xmx512m", "-cp", classpath, "kafka.Kafka", config], { stdio: "ignore" });
	const deadline = Date.now() + 60_000;
	while (!(await listening(port))) {
		if (Date.now() > deadline || broker.exitCode !== null) throw new Error("The Kafka broker did not start.");
		await new Promise((resolve) => setTimeout(resolve, 300));
	}
	return {
		bootstrap: `127.0.0.1:${port}`,
		/** Commits an offset for a group, as a consumer would. */
		commit: (group: string, topic: string, partition: number, offset: number) =>
			execFileSync("java", ["-cp", classpath, join(import.meta.dirname, "fake-kafka", "CommitGroup.java"), `127.0.0.1:${port}`, group, topic, String(partition), String(offset)], { stdio: "pipe" }),
		close: async () => {
			if (broker.exitCode !== null || broker.signalCode !== null) return;
			const ended = new Promise((resolve) => broker.once("exit", resolve));
			broker.kill();
			await ended;
		},
	};
}
