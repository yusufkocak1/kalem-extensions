import { createHash, createHmac } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest();
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** The signature AWS Signature V4 gives a request, worked out from the request as S3 sees it. */
export function signature(
	secret: string,
	{ method, path, query, headers, signed, payload, stamp, region }: { method: string; path: string; query: [string, string][]; headers: Record<string, string>; signed: string[]; payload: string; stamp: string; region: string },
): string {
	const canonicalQuery = query
		.map(([name, value]) => [encode(name), encode(value)])
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([name, value]) => `${name}=${value}`)
		.join("&");
	const canonicalHeaders = signed.map((name) => `${name}:${String(headers[name] ?? "").trim()}\n`).join("");
	const canonical = [method, path, canonicalQuery, canonicalHeaders, signed.join(";"), payload].join("\n");
	const date = stamp.slice(0, 8);
	const scope = `${date}/${region}/s3/aws4_request`;
	const toSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256(canonical)].join("\n");
	let key = hmac(`AWS4${secret}`, date);
	for (const part of [region, "s3", "aws4_request"]) key = hmac(key, part);
	return createHmac("sha256", key).update(toSign).digest("hex");
}

interface S3Object {
	body: Buffer;
	type: string;
	modified: Date;
	meta: Record<string, string>;
}

const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A stand-in S3 (path-style, one region) that checks each request's signature. */
export async function fakeS3({ accessKey = "AKIDEXAMPLE", secretKey = "secret/key", region = "eu-central-1" } = {}) {
	const buckets = new Map<string, Map<string, S3Object>>();
	const requests: { method: string; url: string }[] = [];
	/** Folders whose listing waits until it is let go. */
	const held = new Map<string, Promise<void>>();
	const put = (bucket: string, key: string, body: string, type = "text/plain") => {
		if (!buckets.has(bucket)) buckets.set(bucket, new Map());
		buckets.get(bucket)?.set(key, { body: Buffer.from(body), type, modified: new Date("2026-11-20T10:00:00Z"), meta: {} });
	};
	put("reports", "2026/11/summary.json", '{"total":42,"ok":true}', "application/json");
	put("reports", "2026/11/raw.csv", "id,amount\n1,10\n2,32\n");
	put("reports", "2026/10/summary.json", '{"total":7}', "application/json");
	put("reports", "readme.txt", "Monthly reports.");
	put("reports", "logo.bin", "\u0000\u0001\u0002binary");
	put("archive", "old.txt", "old");

	const fail = (response: import("node:http").ServerResponse, status: number, code: string, message: string) => {
		response.writeHead(status, { "Content-Type": "application/xml" });
		response.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${xml(message)}</Message></Error>`);
	};

	function verify(request: IncomingMessage, url: URL, body: Buffer): string | null {
		const auth = String(request.headers.authorization ?? "");
		const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(auth);
		if (!match) return "AuthorizationHeaderMalformed";
		const [, key, , signedRegion, signedHeaders, given] = match;
		if (key !== accessKey) return "InvalidAccessKeyId";
		if (signedRegion !== region) return "AuthorizationHeaderMalformed";
		const payload = String(request.headers["x-amz-content-sha256"] ?? "");
		if (payload !== "UNSIGNED-PAYLOAD" && payload !== sha256(body)) return "XAmzContentSHA256Mismatch";
		const expected = signature(secretKey, {
			method: request.method ?? "GET",
			path: url.pathname,
			query: [...url.searchParams],
			headers: request.headers as Record<string, string>,
			signed: signedHeaders.split(";"),
			payload,
			stamp: String(request.headers["x-amz-date"] ?? ""),
			region,
		});
		return expected === given ? null : "SignatureDoesNotMatch";
	}

	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const body = Buffer.concat(chunks);
		const url = new URL(request.url ?? "/", "http://localhost");
		requests.push({ method: request.method ?? "", url: request.url ?? "" });
		const refused = verify(request, url, body);
		if (refused) return fail(response, 403, refused, "The request signature we calculated does not match the signature you provided.");
		const [, bucketName = "", ...rest] = url.pathname.split("/").map(decodeURIComponent);
		const key = rest.join("/");
		if (bucketName === "") {
			response.writeHead(200, { "Content-Type": "application/xml" });
			return response.end(
				`<ListAllMyBucketsResult><Owner><ID>me</ID></Owner><Buckets>${[...buckets.keys()].map((name) => `<Bucket><Name>${name}</Name><CreationDate>2026-01-01T00:00:00.000Z</CreationDate></Bucket>`).join("")}</Buckets></ListAllMyBucketsResult>`,
			);
		}
		const bucket = buckets.get(bucketName);
		if (request.method === "PUT" && key === "") {
			buckets.set(bucketName, bucket ?? new Map());
			response.writeHead(200);
			return response.end();
		}
		if (!bucket) return fail(response, 404, "NoSuchBucket", "The specified bucket does not exist");
		if (request.method === "GET" && key === "") {
			const prefix = url.searchParams.get("prefix") ?? "";
			await held.get(prefix);
			const delimiter = url.searchParams.get("delimiter") ?? "";
			const folders = new Set<string>();
			const objects: [string, S3Object][] = [];
			for (const [name, object] of [...bucket].sort(([a], [b]) => a.localeCompare(b))) {
				if (!name.startsWith(prefix)) continue;
				const rest = name.slice(prefix.length);
				const at = delimiter ? rest.indexOf(delimiter) : -1;
				if (at !== -1) folders.add(prefix + rest.slice(0, at + 1));
				else objects.push([name, object]);
			}
			response.writeHead(200, { "Content-Type": "application/xml" });
			return response.end(
				`<ListBucketResult><Name>${bucketName}</Name><Prefix>${xml(prefix)}</Prefix><IsTruncated>false</IsTruncated>${objects
					.map(([name, object]) => `<Contents><Key>${xml(name)}</Key><LastModified>${object.modified.toISOString()}</LastModified><ETag>"${createHash("md5").update(object.body).digest("hex")}"</ETag><Size>${object.body.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`)
					.join("")}${[...folders].map((folder) => `<CommonPrefixes><Prefix>${xml(folder)}</Prefix></CommonPrefixes>`).join("")}</ListBucketResult>`,
			);
		}
		const object = bucket.get(key);
		if (request.method === "PUT") {
			const source = request.headers["x-amz-copy-source"];
			if (typeof source === "string") {
				const [, fromBucket, ...fromKey] = decodeURIComponent(source).split("/");
				const from = buckets.get(fromBucket)?.get(fromKey.join("/"));
				if (!from) return fail(response, 404, "NoSuchKey", "The specified key does not exist.");
				bucket.set(key, { ...from, modified: new Date() });
				response.writeHead(200, { "Content-Type": "application/xml" });
				return response.end("<CopyObjectResult><ETag>\"x\"</ETag></CopyObjectResult>");
			}
			bucket.set(key, { body, type: String(request.headers["content-type"] ?? "binary/octet-stream"), modified: new Date(), meta: {} });
			response.writeHead(200, { ETag: '"x"' });
			return response.end();
		}
		if (request.method === "DELETE") {
			bucket.delete(key);
			response.writeHead(204);
			return response.end();
		}
		if (!object) return fail(response, 404, "NoSuchKey", "The specified key does not exist.");
		const headers = { "Content-Type": object.type, "Last-Modified": object.modified.toUTCString(), ETag: '"etag"', "x-amz-meta-owner": "finance" };
		if (request.method === "HEAD") {
			response.writeHead(200, { ...headers, "Content-Length": String(object.body.length) });
			return response.end();
		}
		const range = /^bytes=(\d+)-(\d+)$/.exec(String(request.headers.range ?? ""));
		if (range) {
			const end = Math.min(Number(range[2]), object.body.length - 1);
			response.writeHead(206, { ...headers, "Content-Range": `bytes ${range[1]}-${end}/${object.body.length}` });
			return response.end(object.body.subarray(Number(range[1]), end + 1));
		}
		response.writeHead(200, headers);
		response.end(object.body);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		accessKey,
		secretKey,
		region,
		requests,
		hold: (prefix: string) => {
			let release = () => {};
			held.set(prefix, new Promise((resolve) => (release = resolve)));
			return release;
		},
		object: (bucket: string, key: string) => buckets.get(bucket)?.get(key),
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}
