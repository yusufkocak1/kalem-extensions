/** Authentication for a SOAP call: HTTP (Basic, Bearer, API key) or WS-Security in the envelope. */

export const AUTH_TYPES = ["none", "basic", "bearer", "apikey", "wsse"];
export const WSSE_PASSWORD_TYPES = ["PasswordText", "PasswordDigest"];

const WSSE = "http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd";
const WSU = "http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd";
const TOKEN_PROFILE =
	"http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0";
const BASE64_BINARY =
	"http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary";

/** Any stored shape (the old `username`/`password` pair too) as a complete auth object. */
export function normalizeAuth(source, legacy = {}) {
	const auth = source && typeof source === "object" ? source : {};
	let type = AUTH_TYPES.includes(auth.type) ? auth.type : null;
	if (type === null) type = legacy.username ? "basic" : "none";
	return {
		type,
		username: String(auth.username ?? legacy.username ?? ""),
		password: String(auth.password ?? legacy.password ?? ""),
		token: String(auth.token ?? ""),
		key: String(auth.key ?? ""),
		value: String(auth.value ?? ""),
		passwordType: auth.passwordType === "PasswordText" ? "PasswordText" : "PasswordDigest",
		timestamp: auth.timestamp !== false,
		ttl: String(auth.ttl ?? "300"),
	};
}

/** The same auth with every text run through `change` (e.g. to expand `${properties}`). */
export function mapAuth(auth, change) {
	const out = { ...auth };
	for (const field of ["username", "password", "token", "key", "value", "ttl"])
		out[field] = change(out[field]);
	return out;
}

/** `https://user:pass@host/…` as `{ url, username, password }` with the pair taken out; null if it has none. */
export function splitCredentials(address) {
	let parsed;
	try {
		parsed = new URL(address);
	} catch {
		return null;
	}
	if (!/^https?:$/.test(parsed.protocol) || (parsed.username === "" && parsed.password === ""))
		return null;
	const decode = (text) => {
		try {
			return decodeURIComponent(text);
		} catch {
			return text;
		}
	};
	const username = decode(parsed.username);
	const password = decode(parsed.password);
	parsed.username = "";
	parsed.password = "";
	return { url: parsed.toString(), username, password };
}

const toBase64 = (bytes) => {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
};

/** The HTTP headers the auth adds (nothing for WS-Security, which goes in the envelope). */
export function authHeaders(auth) {
	switch (auth?.type) {
		case "basic":
			return {
				Authorization: `Basic ${toBase64(new TextEncoder().encode(`${auth.username}:${auth.password}`))}`,
			};
		case "bearer":
			return auth.token.trim() === ""
				? {}
				: { Authorization: `Bearer ${auth.token.trim().replace(/^bearer\s+/i, "")}` };
		case "apikey":
			return auth.key.trim() === "" ? {} : { [auth.key.trim()]: auth.value };
		default:
			return {};
	}
}

const escapeXml = (text) =>
	String(text)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");

const isoSeconds = (date) => date.toISOString().replace(/\.\d{3}Z$/, "Z");

async function passwordDigest(nonce, created, password) {
	const encoder = new TextEncoder();
	const tail = encoder.encode(created + password);
	const bytes = new Uint8Array(nonce.length + tail.length);
	bytes.set(nonce);
	bytes.set(tail, nonce.length);
	return toBase64(new Uint8Array(await crypto.subtle.digest("SHA-1", bytes)));
}

/** A `wsse:Security` header block, as SoapUI writes it. `now` and `nonce` are for tests. */
export async function securityHeader(auth, envPrefix, options = {}) {
	const now = options.now ?? new Date();
	const nonce = options.nonce ?? crypto.getRandomValues(new Uint8Array(16));
	const id = () => Math.random().toString(16).slice(2, 10).toUpperCase();
	const created = isoSeconds(now);
	const ttl = Math.max(1, Number(auth.ttl) || 300);
	const digest = auth.passwordType === "PasswordDigest";
	const mustUnderstand = envPrefix ? ` ${envPrefix}:mustUnderstand="1"` : "";
	const timestamp = auth.timestamp
		? `<wsu:Timestamp wsu:Id="TS-${id()}"><wsu:Created>${created}</wsu:Created><wsu:Expires>${isoSeconds(new Date(now.getTime() + ttl * 1000))}</wsu:Expires></wsu:Timestamp>`
		: "";
	const password = digest
		? await passwordDigest(nonce, created, auth.password)
		: escapeXml(auth.password);
	return (
		`<wsse:Security xmlns:wsse="${WSSE}" xmlns:wsu="${WSU}"${mustUnderstand}>${timestamp}` +
		`<wsse:UsernameToken wsu:Id="UsernameToken-${id()}">` +
		`<wsse:Username>${escapeXml(auth.username)}</wsse:Username>` +
		`<wsse:Password Type="${TOKEN_PROFILE}#${digest ? "PasswordDigest" : "PasswordText"}">${password}</wsse:Password>` +
		`<wsse:Nonce EncodingType="${BASE64_BINARY}">${toBase64(nonce)}</wsse:Nonce>` +
		`<wsu:Created>${created}</wsu:Created>` +
		`</wsse:UsernameToken></wsse:Security>`
	);
}

/** The envelope with a WS-Security header put in (unless it already has one). */
export async function withSecurity(envelope, auth, options = {}) {
	const text = String(envelope ?? "");
	if (/<(?:[\w.-]+:)?Security\b[^>]*\bxmlns(?::[\w.-]+)?="[^"]*oasis-200401-wss/.test(text))
		return text;
	const root = /<(?:([\w.-]+):)?Envelope\b[^>]*>/.exec(text);
	if (root === null) return text;
	const prefix = root[1] ?? "";
	const tag = (name) => (prefix ? `${prefix}:${name}` : name);
	const security = await securityHeader(auth, prefix, options);
	const header = new RegExp(`<${tag("Header")}\\b[^>]*?(/?)>`).exec(text);
	if (header !== null) {
		const at = header.index;
		if (header[1] === "/")
			return `${text.slice(0, at)}<${tag("Header")}>${security}</${tag("Header")}>${text.slice(at + header[0].length)}`;
		const end = at + header[0].length;
		return `${text.slice(0, end)}${security}${text.slice(end)}`;
	}
	const body = new RegExp(`<${tag("Body")}\\b`).exec(text);
	const at = body?.index ?? root.index + root[0].length;
	return `${text.slice(0, at)}<${tag("Header")}>${security}</${tag("Header")}>${text.slice(at)}`;
}

/** Headers and envelope as they go out with the auth applied. */
export async function applyAuth(auth, request, options = {}) {
	const headers = { ...request.headers };
	const added = authHeaders(auth);
	for (const name of Object.keys(added))
		for (const existing of Object.keys(headers))
			if (existing.toLowerCase() === name.toLowerCase()) delete headers[existing];
	Object.assign(headers, added);
	const envelope =
		auth?.type === "wsse" && auth.username !== ""
			? await withSecurity(request.envelope, auth, options)
			: String(request.envelope ?? "");
	return { headers, envelope };
}

/** A short label for the auth tab. */
export const authLabel = (auth) =>
	({ basic: "Basic", bearer: "Bearer", apikey: "Key", wsse: "WSS" })[auth?.type] ?? "";
