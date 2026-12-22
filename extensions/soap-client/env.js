/** Environments (Dev, Test, Prod…): a server address, `${properties}` and credentials of their own. */

import { normalizeAuth } from "./auth.js";
import { fillAuth } from "./inline.js";

export const newEnvId = () => `e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export function normalizeEnvironment(raw = {}) {
	return {
		id: String(raw.id || newEnvId()),
		name: String(raw.name ?? "").trim() || "Environment",
		prod: raw.prod === true,
		baseUrl: String(raw.baseUrl ?? "").trim(),
		properties: (Array.isArray(raw.properties) ? raw.properties : []).map((row) => ({
			key: String(row?.key ?? ""),
			value: String(row?.value ?? ""),
			on: row?.on !== false,
		})),
		auth: normalizeAuth(raw.auth),
	};
}

export function normalizeEnvironments(raw) {
	const list = (Array.isArray(raw?.list) ? raw.list : []).map(normalizeEnvironment);
	const active = list.some((each) => each.id === raw?.active) ? raw.active : "";
	return { list, active };
}

export const valuesOfEnvironment = (env) =>
	Object.fromEntries(
		(env?.properties ?? []).filter((row) => row.on && row.key !== "").map((row) => [row.key, row.value]),
	);

const PROPERTY = /\$\{(?:#Env#)?([^}#]+)\}/g;

/** `${name}` and `${#Env#name}` from the environment; others stay as written. */
export function expandEnvironment(text, values) {
	return String(text ?? "").replace(PROPERTY, (whole, name) =>
		Object.hasOwn(values, name.trim()) ? values[name.trim()] : whole,
	);
}

/** The endpoint on the environment's server: its scheme, host and port, the path kept. */
export function rebase(endpoint, baseUrl) {
	if (!baseUrl) return endpoint;
	try {
		const target = new URL(endpoint);
		const base = new URL(baseUrl);
		const prefix = base.pathname.replace(/\/+$/, "");
		const path = prefix && !target.pathname.startsWith(`${prefix}/`) ? `${prefix}${target.pathname}` : target.pathname;
		return `${base.origin}${path}${target.search}`;
	} catch {
		return endpoint;
	}
}

/** A request as it goes in the environment: its texts filled by `fill`, server and credentials its own. */
export async function inEnvironment(request, env, fill) {
	const auth = env && env.auth.type !== "none" ? env.auth : normalizeAuth(request.auth, request);
	const headers = {};
	for (const [key, value] of Object.entries(request.headers ?? {})) headers[await fill(key)] = await fill(value);
	return {
		...request,
		endpoint: rebase(await fill(request.endpoint), env?.baseUrl),
		action: await fill(request.action),
		envelope: await fill(request.envelope),
		headers,
		auth: await fillAuth(auth, fill),
	};
}
