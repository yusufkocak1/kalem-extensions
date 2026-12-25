import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { exactJson } from "../shared/layout-json.js";

// A stand-in Couchbase Server for the NoSQL extension's tests: the management REST API (pools,
// buckets, scopes) and a query service that understands the SQL++ statements the extension sends,
// and a few written by hand. Both on one port.

type Doc = Record<string, unknown>;
export const COUCHBASE_USER = "Administrator";
export const COUCHBASE_PASSWORD = "s3cret";

export async function fakeCouchbase(buckets: Record<string, Record<string, Record<string, Record<string, Doc>>>>) {
	const primary = new Set<string>();
	const statements: { statement: string; readonly: boolean }[] = [];
	const space = /`([^`]+)`\.`([^`]+)`\.`([^`]+)`/;
	const keyspaceOf = (statement: string) => {
		const match = space.exec(statement);
		if (!match) throw Object.assign(new Error("Keyspace not found"), { code: 12003 });
		const [, bucket, scope, collection] = match;
		const docs = buckets[bucket]?.[scope]?.[collection];
		if (!docs) throw Object.assign(new Error(`Keyspace not found in CB datastore: default:${bucket}.${scope}.${collection}`), { code: 12003 });
		return { key: `${bucket}.${scope}.${collection}`, docs };
	};
	const condition = (where: string | undefined) => {
		if (!where) return () => true;
		const match = /^d\.(\w+)\s*=\s*"([^"]*)"$/.exec(where.trim());
		if (!match) throw Object.assign(new Error(`syntax error - near ${where}`), { code: 3000 });
		return (doc: Doc) => String(doc[match[1]]) === match[2];
	};

	function query(statement: string, args: unknown[], readonly: boolean) {
		statements.push({ statement, readonly });
		const text = statement.trim().replace(/;$/, "");
		if (readonly && !/^(select|with|explain|infer)\b/i.test(text)) throw Object.assign(new Error("The server or request is read-only and cannot accept this write statement."), { code: 1000 });
		if (/^SELECT idx\.\* FROM system:indexes/i.test(text)) {
			return [...primary].filter((each) => each.startsWith(`${args[0]}.`)).map((each) => {
				const [bucket, scope, collection] = each.split(".");
				return { name: "#primary", is_primary: true, bucket_id: bucket, scope_id: scope, keyspace_id: collection, index_key: [], state: "online", using: "gsi" };
			});
		}
		if (/^CREATE PRIMARY INDEX ON/i.test(text)) {
			primary.add(keyspaceOf(text).key);
			return [];
		}
		if (/USE KEYS \$1/.test(text) && /^SELECT/i.test(text)) {
			const { docs } = keyspaceOf(text);
			const key = String(args[0]);
			return docs[key] ? [{ id: key, doc: docs[key] }] : [];
		}
		if (/^UPSERT INTO/i.test(text)) {
			keyspaceOf(text).docs[String(args[0])] = args[1] as Doc;
			return [];
		}
		if (/^DELETE FROM .* USE KEYS \$1/i.test(text)) {
			const { docs } = keyspaceOf(text);
			const key = String(args[0]);
			if (!docs[key]) return [];
			delete docs[key];
			return [{ id: key }];
		}
		const listing = /^SELECT META\(d\)\.id AS id, d AS doc FROM (\S+) AS d(?: WHERE (.+?))? ORDER BY META\(d\)\.id LIMIT (\d+) OFFSET (\d+)$/i.exec(text);
		const console = /^SELECT META\(d\)\.id, d\.\*\s+FROM (\S+) AS d\s+LIMIT (\d+)$/i.exec(text);
		const grouped = /^SELECT d\.(\w+), COUNT\(\*\) AS n FROM (\S+) AS d GROUP BY d\.\1(?: ORDER BY n DESC)?$/i.exec(text);
		if (listing || console || grouped) {
			const { key, docs } = keyspaceOf(text);
			if (!primary.has(key)) throw Object.assign(new Error(`No index available on keyspace \`default\`:\`${key.replaceAll(".", "`.`")}\` that matches your query. Use CREATE PRIMARY INDEX ON \`default\`:\`${key.replaceAll(".", "`.`")}\` to create a primary index, or check that your expected index is online.`), { code: 4000 });
			const entries = Object.entries(docs).sort(([a], [b]) => a.localeCompare(b));
			if (listing) {
				const keep = condition(listing[2]);
				return entries.filter(([, doc]) => keep(doc)).slice(Number(listing[4]), Number(listing[4]) + Number(listing[3])).map(([id, doc]) => ({ id, doc }));
			}
			if (console) return entries.slice(0, Number(console[2])).map(([id, doc]) => ({ id, ...doc }));
			const counts = new Map<string, number>();
			for (const [, doc] of entries) counts.set(String(doc[grouped?.[1] as string]), (counts.get(String(doc[grouped?.[1] as string])) ?? 0) + 1);
			return [...counts].sort((a, b) => b[1] - a[1]).map(([value, n]) => ({ [grouped?.[1] as string]: value, n }));
		}
		throw Object.assign(new Error(`The stand-in does not understand: ${text}`), { code: 3000 });
	}

	const expected = `Basic ${Buffer.from(`${COUCHBASE_USER}:${COUCHBASE_PASSWORD}`).toString("base64")}`;
	const server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => {
			const json = (status: number, value: unknown) => {
				response.writeHead(status, { "Content-Type": "application/json" });
				response.end(JSON.stringify(value));
			};
			if (request.headers.authorization !== expected) {
				response.writeHead(401);
				response.end();
				return;
			}
			const url = new URL(request.url ?? "/", "http://couchbase");
			if (url.pathname === "/pools") return json(200, { implementationVersion: "7.6.2-3721-enterprise", isAdminCreds: true });
			if (url.pathname === "/pools/default/buckets") return json(200, Object.entries(buckets).map(([name, scopes]) => ({ name, bucketType: "membase", basicStats: { itemCount: Object.values(scopes).flatMap((each) => Object.values(each)).reduce((sum, docs) => sum + Object.keys(docs).length, 0), quotaPercentUsed: 3.2 } })));
			const scopes = /^\/pools\/default\/buckets\/([^/]+)\/scopes$/.exec(url.pathname);
			if (scopes) {
				const bucket = buckets[decodeURIComponent(scopes[1])];
				return json(200, { uid: "1", scopes: Object.entries(bucket).map(([name, collections]) => ({ name, uid: "0", collections: Object.keys(collections).map((each) => ({ name: each, uid: "0" })) })) });
			}
			if (url.pathname === "/query/service" && request.method === "POST") {
				const input = exactJson(body);
				try {
					const results = query(String(input.statement), input.args ?? [], input.readonly === true);
					return json(200, { requestID: "r1", results, status: "success", metrics: { elapsedTime: "1.2ms", executionTime: "1.1ms", resultCount: results.length, ...(/^(UPSERT|DELETE)/i.test(input.statement) ? { mutationCount: 1 } : {}) } });
				} catch (error) {
					return json(200, { requestID: "r1", errors: [{ code: (error as { code?: number }).code ?? 5000, msg: (error as Error).message }], status: "fatal" });
				}
			}
			json(404, { errors: ["not found"] });
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		port: (server.address() as AddressInfo).port,
		buckets,
		primary,
		statements,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}
