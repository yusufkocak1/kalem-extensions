/** Requests through Kalem (its proxy settings, the hosts the user allowed) and the usual sign-ins. */

export function base64(text) {
	let binary = "";
	for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
	return btoa(binary);
}

export const AUTH_FIELDS = (t, { apiKey = true } = {}) => [
	{
		key: "auth",
		label: t("Authentication"),
		type: "select",
		options: [
			{ value: "none", label: t("None") },
			{ value: "basic", label: t("Basic (user and password)") },
			{ value: "bearer", label: t("Bearer token") },
			...(apiKey ? [{ value: "apikey", label: t("API key") }] : []),
		],
	},
	{ key: "user", label: t("User"), mono: true, show: (values) => values.auth === "basic" },
	{ key: "password", label: t("Password"), type: "password", show: (values) => values.auth === "basic" },
	{ key: "token", label: (values) => (values.auth === "apikey" ? t("API key") : t("Token")), type: "password", show: (values) => values.auth === "bearer" || values.auth === "apikey" },
	{ key: "savePassword", label: t("Save the password or token (kept with Kalem's data, not encrypted)"), type: "check", show: (values) => values.auth !== "none" && values.auth !== undefined },
];

/** The Authorization header of a connection: basic, a bearer token or an API key (`ApiKey …`). */
export function authorization(auth, user, secret, apiKeyScheme = "ApiKey") {
	if (auth === "basic") return { Authorization: `Basic ${base64(`${user}:${secret}`)}` };
	if (auth === "bearer" && secret) return { Authorization: `Bearer ${secret}` };
	if (auth === "apikey" && secret) return { Authorization: `${apiKeyScheme} ${secret}` };
	return {};
}

/** Sends a request and reads JSON back when there is some; `status` and `text` always. */
export async function request(kalem, url, { method = "GET", headers = {}, body, timeoutMs = 60_000 } = {}) {
	let response;
	try {
		response = await kalem.http.fetch(url, {
			method,
			headers: { Accept: "application/json", ...(body === undefined || body === null ? {} : { "Content-Type": "application/json" }), ...headers },
			body: body === undefined || body === null ? null : typeof body === "string" ? body : JSON.stringify(body),
			timeoutMs,
		});
	} catch (error) {
		throw new Error(String(error?.message ?? error).replace(/^(?:Error: )+/, ""));
	}
	let json = null;
	try {
		json = response.body === "" ? null : JSON.parse(response.body);
	} catch {
		// Not JSON: the text is there.
	}
	return { status: response.status, ok: response.ok, json, text: response.body, headers: response.headers };
}

/** The base address as typed: a scheme added when missing, no trailing slash. */
export const baseUrl = (text) => {
	const trimmed = String(text ?? "").trim().replace(/\/+$/, "");
	if (trimmed === "") return "";
	return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
};
