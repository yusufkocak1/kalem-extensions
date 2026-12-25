/** The tools themselves, for the pane and the assistant: JWT, Base64, JSON ↔ XML, timestamps, UUIDs. */
import { layoutJson } from "./layout-json.js";

// --- Bytes and Base64 ---------------------------------------------------------------------

export const utf8 = (text) => new TextEncoder().encode(text);

export function bytesToText(bytes) {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return null;
	}
}

export function bytesToBase64(bytes, { urlSafe = false, wrap = 0 } = {}) {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	let out = btoa(binary);
	if (urlSafe) out = out.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
	if (wrap > 0) out = out.match(new RegExp(`.{1,${wrap}}`, "g"))?.join("\n") ?? "";
	return out;
}

/** Base64 or Base64URL, with or without padding, line breaks and spaces. */
export function base64ToBytes(text) {
	const clean = String(text).replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
	if (clean === "") return new Uint8Array();
	if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.replace(/=+$/, "").length % 4 === 1)
		throw new Error("This is not Base64: only A–Z, a–z, 0–9, +, /, - and _ (and = at the end) belong in it.");
	const padded = clean.replace(/=+$/, "").padEnd(Math.ceil(clean.replace(/=+$/, "").length / 4) * 4, "=");
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

export const toHex = (bytes, separator = " ") => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join(separator);

export function base64Encode(text, options) {
	return bytesToBase64(utf8(text), options);
}

/** Text when the bytes are UTF-8, else their hex. */
export function base64Decode(text) {
	const bytes = base64ToBytes(text);
	const decoded = bytesToText(bytes);
	return decoded === null ? { binary: true, bytes, hex: toHex(bytes) } : { binary: false, bytes, text: decoded };
}

// --- JWT ----------------------------------------------------------------------------------

const TIME_CLAIMS = ["exp", "iat", "nbf", "auth_time", "updated_at"];

export const CLAIM_NAMES = {
	iss: "Issuer",
	sub: "Subject",
	aud: "Audience",
	exp: "Expires",
	nbf: "Not before",
	iat: "Issued at",
	jti: "Token ID",
	auth_time: "Signed in at",
	azp: "Authorized party",
	scope: "Scopes",
	scp: "Scopes",
	roles: "Roles",
	name: "Name",
	email: "E-mail",
	preferred_username: "User name",
	sid: "Session",
	nonce: "Nonce",
	typ: "Type",
	alg: "Algorithm",
	kid: "Key ID",
};

/** Ids past 2^53 keep their digits when the claims are written out again. */
const wholeIds = (_key, value, context) => (typeof value === "number" && Math.abs(value) > Number.MAX_SAFE_INTEGER && context?.source !== undefined ? JSON.rawJSON(context.source) : value);

export function decodeJwt(token, now = Date.now()) {
	const raw = String(token ?? "").trim().replace(/^Bearer\s+/i, "");
	const parts = raw.split(".");
	if (parts.length === 5) throw new Error("This is an encrypted token (JWE): its payload cannot be read without the key.");
	if (parts.length !== 3) throw new Error(`A JWT has three parts separated by dots; this has ${parts.length}.`);
	const part = (index, name) => {
		let text;
		try {
			text = bytesToText(base64ToBytes(parts[index]));
		} catch {
			throw new Error(`The ${name} is not Base64URL.`);
		}
		if (text === null) throw new Error(`The ${name} is not text.`);
		try {
			return JSON.parse(text, wholeIds);
		} catch {
			throw new Error(`The ${name} is not JSON: ${text.slice(0, 80)}`);
		}
	};
	const header = part(0, "header");
	const payload = part(1, "payload");
	const seconds = now / 1000;
	let status = "valid";
	if (typeof payload.exp === "number" && payload.exp <= seconds) status = "expired";
	else if (typeof payload.nbf === "number" && payload.nbf > seconds) status = "early";
	const times = {};
	for (const claim of TIME_CLAIMS) {
		if (typeof payload[claim] === "number") times[claim] = new Date(payload[claim] * 1000).toISOString();
	}
	return {
		header,
		payload,
		signature: parts[2],
		signatureHex: parts[2] === "" ? "" : toHex(base64ToBytes(parts[2]), ""),
		status,
		times,
		expiresIn: typeof payload.exp === "number" ? payload.exp - seconds : null,
		parts,
	};
}

const HASH = { 256: "SHA-256", 384: "SHA-384", 512: "SHA-512" };

function pemBytes(pem) {
	const body = pem.replace(/-----(BEGIN|END)[^-]+-----/g, "").replace(/\s+/g, "");
	return base64ToBytes(body);
}

/**
 * Checks a JWT's signature: HS* with the secret, RS*, PS*, ES* and EdDSA with a public key
 * (PEM "PUBLIC KEY" or a JWK). `true` or `false`; an error says why it could not be checked.
 */
export async function verifyJwt(token, key, { secretIsBase64 = false } = {}) {
	const subtle = globalThis.crypto?.subtle;
	if (!subtle) throw new Error("Signatures cannot be checked here: the Web Crypto API is not available.");
	const { header, parts } = decodeJwt(token);
	const alg = String(header.alg ?? "");
	if (alg === "none") throw new Error('The token is not signed ("alg": "none").');
	const data = utf8(`${parts[0]}.${parts[1]}`);
	const signature = base64ToBytes(parts[2]);
	const family = alg.slice(0, 2);
	const bits = alg.slice(2);
	const text = String(key ?? "").trim();
	if (text === "") throw new Error(family === "HS" ? "Give the secret." : "Give the public key (PEM or JWK).");
	if (family === "HS") {
		if (!HASH[bits]) throw new Error(`Unknown algorithm: ${alg}`);
		const secret = secretIsBase64 ? base64ToBytes(text) : utf8(String(key));
		const imported = await subtle.importKey("raw", secret, { name: "HMAC", hash: HASH[bits] }, false, ["verify"]);
		return subtle.verify("HMAC", imported, signature, data);
	}
	const jwk = text.startsWith("{") ? JSON.parse(text) : null;
	const algorithm =
		family === "RS"
			? { name: "RSASSA-PKCS1-v1_5", hash: HASH[bits] }
			: family === "PS"
				? { name: "RSA-PSS", hash: HASH[bits] }
				: family === "ES"
					? { name: "ECDSA", namedCurve: { 256: "P-256", 384: "P-384", 512: "P-521" }[bits], hash: HASH[bits] }
					: alg === "EdDSA" || alg === "Ed25519"
						? { name: "Ed25519" }
						: null;
	if (algorithm === null || (algorithm.hash === undefined && algorithm.name !== "Ed25519")) throw new Error(`Unknown algorithm: ${alg}`);
	if (!jwk && /PRIVATE KEY/.test(text)) throw new Error("Give the public key, not the private one.");
	if (!jwk && /CERTIFICATE/.test(text)) throw new Error("Give the public key (-----BEGIN PUBLIC KEY-----), not a certificate.");
	const imported = jwk
		? await subtle.importKey("jwk", jwk, algorithm, false, ["verify"])
		: await subtle.importKey("spki", pemBytes(text), algorithm, false, ["verify"]);
	const params =
		family === "PS"
			? { name: "RSA-PSS", saltLength: Number(bits) / 8 }
			: family === "ES"
				? { name: "ECDSA", hash: HASH[bits] }
				: algorithm;
	return subtle.verify(params, imported, signature, data);
}

/** A JWT signed with HS256/384/512, for trying an API. */
export async function signJwt(header, payload, secret) {
	const alg = header.alg ?? "HS256";
	if (!/^HS(256|384|512)$/.test(alg)) throw new Error("Only HS256, HS384 and HS512 tokens can be signed here.");
	const encode = (value) => bytesToBase64(utf8(JSON.stringify(value)), { urlSafe: true });
	const head = `${encode({ typ: "JWT", ...header, alg })}.${encode(payload)}`;
	const key = await crypto.subtle.importKey("raw", utf8(secret), { name: "HMAC", hash: HASH[alg.slice(2)] }, false, ["sign"]);
	const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(head)));
	return `${head}.${bytesToBase64(signature, { urlSafe: true })}`;
}

// --- JSON ↔ XML ---------------------------------------------------------------------------

const xmlEscape = (text, attribute = false) =>
	String(text)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, attribute ? "&quot;" : '"');

const xmlName = (name) => {
	let clean = String(name).replace(/[^\w.:-]/g, "_");
	if (!/^[A-Za-z_]/.test(clean)) clean = `_${clean}`;
	return clean;
};

/** Numbers as the text they were written as: a long id would come out changed. */
const asWritten = (_key, value, context) => (typeof value === "number" && context?.source !== undefined ? context.source : value);

/**
 * JSON as XML: keys starting with @ become attributes, #text the text, arrays repeated
 * elements. One top key is the root; otherwise the root is `root`.
 */
export function jsonToXml(json, { root = "", indent = "  ", declaration = true } = {}) {
	const value = typeof json === "string" ? JSON.parse(json, asWritten) : json;
	const nl = indent === "" ? "" : "\n";
	const lines = [];
	const element = (name, item, depth) => {
		const pad = indent.repeat(depth);
		const tag = xmlName(name);
		if (Array.isArray(item)) {
			for (const each of item) element(name, each, depth);
			return;
		}
		if (item === null || item === undefined) {
			lines.push(`${pad}<${tag}/>`);
			return;
		}
		if (typeof item !== "object") {
			lines.push(`${pad}<${tag}>${xmlEscape(item)}</${tag}>`);
			return;
		}
		const attributes = Object.entries(item)
			.filter(([key]) => key.startsWith("@"))
			.map(([key, attribute]) => ` ${xmlName(key.slice(1))}="${xmlEscape(attribute ?? "", true)}"`)
			.join("");
		const children = Object.entries(item).filter(([key]) => !key.startsWith("@") && key !== "#text");
		const text = item["#text"];
		if (children.length === 0) {
			lines.push(text === undefined || text === null ? `${pad}<${tag}${attributes}/>` : `${pad}<${tag}${attributes}>${xmlEscape(text)}</${tag}>`);
			return;
		}
		lines.push(`${pad}<${tag}${attributes}>`);
		if (text !== undefined && text !== null) lines.push(`${indent.repeat(depth + 1)}${xmlEscape(text)}`);
		for (const [key, child] of children) element(key, child, depth + 1);
		lines.push(`${pad}</${tag}>`);
	};
	const keys = value !== null && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : [];
	if (root === "" && keys.length === 1 && !keys[0].startsWith("@") && !Array.isArray(value[keys[0]])) element(keys[0], value[keys[0]], 0);
	else element(root || "root", Array.isArray(value) ? { item: value } : value, 0);
	return `${declaration ? `<?xml version="1.0" encoding="UTF-8"?>${nl}` : ""}${lines.join(nl)}${nl}`;
}

const typed = (text) => {
	if (/^-?(?:0|[1-9]\d{0,14})(?:\.\d+)?$/.test(text)) return Number(text);
	if (text === "true") return true;
	if (text === "false") return false;
	return text;
};

/** XML as JSON, the other way round: attributes as @name, text beside elements as #text, repeated elements as arrays. */
export function xmlToJson(xml, { types = false } = {}) {
	const document = new DOMParser().parseFromString(String(xml), "application/xml");
	const error = document.getElementsByTagName("parsererror")[0];
	if (error) throw new Error(`This is not well-formed XML: ${error.textContent.replace(/\s+/g, " ").replace(/^.*?error[^:]*:\s*/i, "").trim().slice(0, 200)}`);
	const value = (text) => (types ? typed(text) : text);
	const convert = (node) => {
		const out = {};
		for (const attribute of node.attributes) out[`@${attribute.name}`] = value(attribute.value);
		const elements = [...node.childNodes].filter((child) => child.nodeType === 1);
		const text = [...node.childNodes]
			.filter((child) => child.nodeType === 3 || child.nodeType === 4)
			.map((child) => child.nodeValue)
			.join("")
			.trim();
		if (elements.length === 0) {
			if (node.attributes.length === 0) return text === "" ? null : value(text);
			if (text !== "") out["#text"] = value(text);
			return out;
		}
		if (text !== "") out["#text"] = value(text);
		const repeated = new Set();
		for (const child of elements) {
			const converted = convert(child);
			const name = child.tagName;
			if (!Object.hasOwn(out, name)) out[name] = converted;
			else {
				if (!repeated.has(name)) {
					out[name] = [out[name]];
					repeated.add(name);
				}
				out[name].push(converted);
			}
		}
		return out;
	};
	const root = document.documentElement;
	return { [root.tagName]: convert(root) };
}

export function formatJson(text, indent = "  ") {
	return layoutJson(text, indent);
}

/** XML laid out with one element a line, or on one line when `indent` is empty. */
export function formatXml(xml, indent = "  ") {
	const document = new DOMParser().parseFromString(String(xml), "application/xml");
	const error = document.getElementsByTagName("parsererror")[0];
	if (error) throw new Error(`This is not well-formed XML: ${error.textContent.replace(/\s+/g, " ").trim().slice(0, 200)}`);
	const declaration = /^\s*<\?xml[^>]*\?>/.exec(String(xml))?.[0].trim();
	const nl = indent === "" ? "" : "\n";
	const lines = [];
	const write = (node, depth) => {
		const pad = indent.repeat(depth);
		if (node.nodeType === 8) {
			lines.push(`${pad}<!--${node.nodeValue}-->`);
			return;
		}
		if (node.nodeType === 4) {
			lines.push(`${pad}<![CDATA[${node.nodeValue}]]>`);
			return;
		}
		if (node.nodeType === 3) {
			const text = node.nodeValue.trim();
			if (text !== "") lines.push(`${pad}${xmlEscape(text)}`);
			return;
		}
		if (node.nodeType !== 1) return;
		const attributes = [...node.attributes].map((attribute) => ` ${attribute.name}="${xmlEscape(attribute.value, true)}"`).join("");
		const children = [...node.childNodes].filter((child) => child.nodeType !== 3 || child.nodeValue.trim() !== "");
		if (children.length === 0) lines.push(`${pad}<${node.tagName}${attributes}/>`);
		else if (children.length === 1 && children[0].nodeType === 3)
			lines.push(`${pad}<${node.tagName}${attributes}>${xmlEscape(children[0].nodeValue.trim())}</${node.tagName}>`);
		else {
			lines.push(`${pad}<${node.tagName}${attributes}>`);
			for (const child of children) write(child, depth + 1);
			lines.push(`${pad}</${node.tagName}>`);
		}
	};
	for (const node of document.childNodes) write(node, 0);
	return `${declaration ? `${declaration}${nl}` : ""}${lines.join(nl)}${nl}`;
}

// --- Timestamps ---------------------------------------------------------------------------

/**
 * A moment from what is typed: Unix time in seconds, milliseconds, microseconds or nanoseconds
 * (told apart by their length), an ISO 8601 or RFC 2822 date, or "now".
 */
export function parseMoment(input, now = Date.now()) {
	const text = String(input ?? "").trim();
	if (text === "" || /^now$/i.test(text)) return { ms: now, unit: "now" };
	if (/^-?\d+(?:\.\d+)?$/.test(text)) {
		const number = Number(text);
		const digits = text.replace(/^-/, "").split(".")[0].length;
		if (digits <= 11) return { ms: number * 1000, unit: "seconds" };
		if (digits <= 14) return { ms: number, unit: "milliseconds" };
		if (digits <= 17) return { ms: number / 1000, unit: "microseconds" };
		return { ms: number / 1_000_000, unit: "nanoseconds" };
	}
	const ms = Date.parse(text.replace(/^(\d{4}-\d{2}-\d{2}) (\d)/, "$1T$2"));
	if (Number.isNaN(ms)) throw new Error(`Not a date or a Unix time: ${text}`);
	return { ms, unit: "date" };
}

const pad = (value, length = 2) => String(value).padStart(length, "0");

function isoWeek(date) {
	const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
	const weekday = day.getUTCDay() || 7;
	day.setUTCDate(day.getUTCDate() + 4 - weekday);
	const yearStart = new Date(Date.UTC(day.getUTCFullYear(), 0, 1));
	return Math.ceil(((day - yearStart) / 86_400_000 + 1) / 7);
}

/** The parts of a time zone's wall clock at a moment, and its offset from UTC. */
function zoned(ms, timeZone) {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-US", {
			timeZone,
			hourCycle: "h23",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
		})
			.formatToParts(new Date(ms))
			.map((part) => [part.type, part.value]),
	);
	const wall = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
	const offset = Math.round((wall - Math.floor(ms / 1000) * 1000) / 60_000);
	const sign = offset < 0 ? "-" : "+";
	return { parts, offset: `${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}` };
}

export function relative(ms, now = Date.now(), language = "en") {
	const seconds = Math.round((ms - now) / 1000);
	const format = new Intl.RelativeTimeFormat(language, { numeric: "auto" });
	const abs = Math.abs(seconds);
	if (abs < 45) return format.format(seconds, "second");
	if (abs < 45 * 60) return format.format(Math.round(seconds / 60), "minute");
	if (abs < 22 * 3600) return format.format(Math.round(seconds / 3600), "hour");
	if (abs < 26 * 86_400) return format.format(Math.round(seconds / 86_400), "day");
	if (abs < 320 * 86_400) return format.format(Math.round(seconds / (86_400 * 30.44)), "month");
	return format.format(Math.round(seconds / (86_400 * 365.25)), "year");
}

/** A moment written every way it is usually needed. */
export function describeMoment(ms, { timeZone = "UTC", language = "en", now = Date.now() } = {}) {
	if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) throw new Error("That moment is out of range.");
	const date = new Date(ms);
	const { parts, offset } = zoned(ms, timeZone);
	const fraction = pad(((ms % 1000) + 1000) % 1000, 3);
	const start = Date.UTC(date.getUTCFullYear(), 0, 1);
	return {
		iso: date.toISOString(),
		zoned: `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}.${fraction}${offset === "+00:00" ? "Z" : offset}`,
		readable: new Intl.DateTimeFormat(language, { timeZone, dateStyle: "full", timeStyle: "long" }).format(date),
		rfc2822: date.toUTCString().replace("GMT", "+0000"),
		seconds: Math.floor(ms / 1000),
		milliseconds: Math.round(ms),
		microseconds: `${Math.round(ms)}000`,
		relative: relative(ms, now, language),
		dayOfYear: Math.floor((Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) - start) / 86_400_000) + 1,
		isoWeek: isoWeek(date),
		offset,
	};
}

// --- UUIDs --------------------------------------------------------------------------------

const random = (length) => crypto.getRandomValues(new Uint8Array(length));

const format = (bytes) => {
	const hex = toHex(bytes, "");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

export function uuidV4() {
	const bytes = random(16);
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	return format(bytes);
}

/** Version 7: the time in milliseconds first, so they sort in the order they were made. */
export function uuidV7(ms = Date.now()) {
	const bytes = random(16);
	const time = BigInt(Math.floor(ms));
	for (let i = 0; i < 6; i++) bytes[i] = Number((time >> BigInt(8 * (5 - i))) & 0xffn);
	bytes[6] = (bytes[6] & 0x0f) | 0x70;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	return format(bytes);
}

export function generateUuids({ version = 4, count = 1, upper = false, hyphens = true, braces = false } = {}) {
	const total = Math.max(1, Math.min(1000, Math.floor(Number(count) || 1)));
	const out = [];
	for (let i = 0; i < total; i++) {
		let id = version === 7 ? uuidV7() : uuidV4();
		if (!hyphens) id = id.replace(/-/g, "");
		if (upper) id = id.toUpperCase();
		if (braces) id = `{${id}}`;
		out.push(id);
	}
	if (version === 7) out.sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1));
	return out;
}

const VARIANTS = (nibble) => (nibble < 8 ? "NCS (reserved)" : nibble < 12 ? "RFC 9562" : nibble < 14 ? "Microsoft (reserved)" : "future (reserved)");

/** What a UUID says about itself: version, variant, and the moment for versions 1, 6 and 7. */
export function inspectUuid(text) {
	const hex = String(text ?? "").trim().replace(/^urn:uuid:/i, "").replace(/[{}-]/g, "").toLowerCase();
	if (!/^[0-9a-f]{32}$/.test(hex)) throw new Error("A UUID has 32 hexadecimal digits, e.g. 123e4567-e89b-12d3-a456-426614174000.");
	const canonical = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
	if (/^0+$/.test(hex)) return { canonical, version: 0, name: "Nil UUID", variant: "", time: null };
	if (/^f+$/.test(hex)) return { canonical, version: 15, name: "Max UUID", variant: "", time: null };
	const version = Number.parseInt(hex[12], 16);
	const variant = VARIANTS(Number.parseInt(hex[16], 16));
	let time = null;
	const gregorian = (ticks) => new Date(Number((ticks - 0x01b21dd213814000n) / 10000n)).toISOString();
	if (version === 7) time = new Date(Number.parseInt(hex.slice(0, 12), 16)).toISOString();
	else if (version === 1) time = gregorian(BigInt(`0x${hex.slice(13, 16)}${hex.slice(8, 12)}${hex.slice(0, 8)}`));
	else if (version === 6) time = gregorian(BigInt(`0x${hex.slice(0, 12)}${hex.slice(13, 16)}`));
	const names = { 1: "time-based", 2: "DCE security", 3: "name-based (MD5)", 4: "random", 5: "name-based (SHA-1)", 6: "time-based, sortable", 7: "Unix time, sortable", 8: "custom" };
	return { canonical, version, name: names[version] ?? "unknown", variant, time };
}
