import {
	base64Decode,
	base64Encode,
	decodeJwt,
	describeMoment,
	formatJson,
	formatXml,
	generateUuids,
	inspectUuid,
	jsonToXml,
	parseMoment,
	verifyJwt,
	xmlToJson,
} from "./tools.js";

export async function activate(kalem) {
	const ui = (name, handler) => kalem.ui.handle(name, handler);
	await ui("loadState", async () => (await kalem.storage.get("state")) ?? {});
	await ui("saveState", (state) => kalem.storage.set("state", state));

	const open = async (tool) => {
		await kalem.ui.showPane("tools");
		if (tool) await kalem.ui.post({ type: "tool", tool });
	};
	await kalem.commands.register("open", () => open(null));
	await kalem.commands.register("jwt", () => open("jwt"));
	await kalem.commands.register("base64", () => open("base64"));
	await kalem.commands.register("convert", () => open("convert"));
	await kalem.commands.register("time", () => open("time"));
	await kalem.commands.register("uuid", () => open("uuid"));

	// --- The assistant's tools: exact answers it would otherwise work out by hand ---------

	const tool = (spec, run) => kalem.assistant.registerTool(spec, run);

	await tool(
		{
			name: "devtools_jwt_decode",
			description:
				"Decodes a JWT: its header and payload as JSON, its times (exp, iat, nbf) as dates, whether it has expired; with a secret (HS256/384/512) or a public key (PEM or JWK, for RS, PS, ES and EdDSA) it also checks the signature.",
			parameters: {
				type: "object",
				properties: {
					token: { type: "string" },
					key: { type: "string", description: "The HMAC secret or the public key, to check the signature" },
				},
				required: ["token"],
			},
		},
		async (input) => {
			const decoded = decodeJwt(input?.token);
			const lines = [
				`Header: ${JSON.stringify(decoded.header, null, 2)}`,
				`Payload: ${JSON.stringify(decoded.payload, null, 2)}`,
				...Object.entries(decoded.times).map(([claim, iso]) => `${claim}: ${iso}`),
				decoded.status === "expired"
					? `Expired ${Math.round(-decoded.expiresIn / 60)} minutes ago.`
					: decoded.status === "early"
						? "Not valid yet (nbf is in the future)."
						: decoded.expiresIn === null
							? "It has no expiry (exp)."
							: `Valid for ${Math.round(decoded.expiresIn / 60)} more minutes.`,
			];
			if (input?.key) lines.push(`Signature: ${(await verifyJwt(input.token, input.key)) ? "valid" : "INVALID for this key"}`);
			return lines.join("\n");
		},
	);

	await tool(
		{
			name: "devtools_timestamp",
			description:
				"Converts a moment: a Unix time (seconds, milliseconds, microseconds or nanoseconds, told apart by length), an ISO 8601 or RFC 2822 date, or \"now\", into all of them, in UTC and in a time zone.",
			parameters: {
				type: "object",
				properties: {
					value: { type: "string" },
					timeZone: { type: "string", description: "IANA name, e.g. Europe/Istanbul (default: this computer's)" },
				},
				required: ["value"],
			},
		},
		async (input) => {
			const timeZone = input?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
			const moment = parseMoment(input?.value);
			const out = describeMoment(moment.ms, { timeZone, language: "en" });
			return [
				`Read as: ${moment.unit}`,
				`UTC: ${out.iso}`,
				`${timeZone}: ${out.zoned} (${out.readable})`,
				`Unix seconds: ${out.seconds}`,
				`Unix milliseconds: ${out.milliseconds}`,
				`RFC 2822: ${out.rfc2822}`,
				`Relative: ${out.relative}`,
				`Day of the year ${out.dayOfYear}, ISO week ${out.isoWeek}`,
			].join("\n");
		},
	);

	await tool(
		{
			name: "devtools_uuid",
			description: "Makes UUIDs (version 4 random, or version 7 sortable by time), or, given one, tells its version, variant and the time it holds.",
			parameters: {
				type: "object",
				properties: {
					inspect: { type: "string", description: "A UUID to look into" },
					version: { type: "number", enum: [4, 7] },
					count: { type: "number" },
				},
				required: [],
			},
		},
		async (input) => {
			if (input?.inspect) {
				const info = inspectUuid(input.inspect);
				return [`${info.canonical}: version ${info.version} (${info.name})`, info.variant && `Variant: ${info.variant}`, info.time && `Time: ${info.time}`]
					.filter(Boolean)
					.join("\n");
			}
			return generateUuids({ version: input?.version === 7 ? 7 : 4, count: input?.count ?? 1 }).join("\n");
		},
	);

	await tool(
		{
			name: "devtools_base64",
			description: "Encodes text as Base64 (UTF-8; URL-safe if asked) or decodes Base64 and Base64URL (hex when the bytes are not text).",
			parameters: {
				type: "object",
				properties: {
					text: { type: "string" },
					action: { type: "string", enum: ["encode", "decode"] },
					urlSafe: { type: "boolean" },
				},
				required: ["text", "action"],
			},
		},
		async (input) => {
			if (input?.action === "decode") {
				const result = base64Decode(input.text);
				return result.binary ? `Not text; ${result.bytes.length} bytes in hex: ${result.hex}` : result.text;
			}
			return base64Encode(String(input?.text ?? ""), { urlSafe: input?.urlSafe === true });
		},
	);

	await tool(
		{
			name: "devtools_json_xml",
			description:
				"Converts JSON to XML or XML to JSON (attributes as \"@name\", text beside elements as \"#text\", repeated elements as arrays), or formats either.",
			parameters: {
				type: "object",
				properties: {
					text: { type: "string" },
					action: { type: "string", enum: ["json-to-xml", "xml-to-json", "format-json", "format-xml"] },
					root: { type: "string", description: "The XML root element's name (json-to-xml)" },
				},
				required: ["text", "action"],
			},
		},
		async (input) => {
			const text = String(input?.text ?? "");
			if (input?.action === "json-to-xml") return jsonToXml(text, { root: input.root ?? "" });
			if (input?.action === "xml-to-json") return JSON.stringify(xmlToJson(text), null, 2);
			if (input?.action === "format-xml") return formatXml(text);
			return formatJson(text);
		},
	);
}
