/**
 * The connections the user saved, kept in the extension's storage. A password (or token) is kept
 * with them only when the user asks; otherwise it is asked once per session and kept in memory.
 * Kept ones are encrypted where Kalem and the computer can (Kalem 3.57 on).
 */
const KEPT = "connection-secrets";

export async function connectionStore(kalem, t, { normalize, secrets = ["password"], needsSecret = () => true }) {
	const encrypts = (await kalem.storage.canEncrypt?.().catch(() => false)) === true;
	const stored = (await kalem.storage.get("connections")) ?? [];
	const kept = (encrypts && (await kalem.storage.get(KEPT))) || {};
	/** Connections whose kept secret cannot be read here: it was encrypted on another computer. */
	const lost = new Set(stored.filter((each) => each.encrypted && !kept[each.id]).map((each) => each.id));
	let connections = stored.map((each) => normalize({ ...each, ...kept[each.id] }));
	const typed = new Map();
	await kalem.ui.handle("encryptsSecrets", () => encrypts);

	async function persist() {
		if (!encrypts) {
			await kalem.storage.set("connections", connections);
			return;
		}
		const saved = connections.filter((each) => each.savePassword && !lost.has(each.id));
		const secretsOf = (each) => Object.fromEntries(secrets.map((key) => [key, each[key] ?? ""]));
		await kalem.storage.set(KEPT, saved.length === 0 ? null : Object.fromEntries(saved.map((each) => [each.id, secretsOf(each)])), { encrypted: true });
		await kalem.storage.set(
			"connections",
			connections.map((each) => (each.savePassword ? { ...each, ...Object.fromEntries(secrets.map((key) => [key, ""])), encrypted: true } : each)),
		);
	}
	if (encrypts && stored.some((each) => each.savePassword && !each.encrypted)) await persist();

	const secretOf = (connection, key = secrets[0]) =>
		(connection.savePassword ? connection[key] : "") || (typed.get(connection.id)?.[key] ?? "");
	const hasSecret = (connection) =>
		!needsSecret(connection) || (connection.savePassword && !lost.has(connection.id)) || typed.has(connection.id);

	return {
		all: () => connections,
		get(id) {
			const found = connections.find((each) => each.id === id);
			if (found === undefined) throw new Error(t("This connection is not there any more."));
			return found;
		},
		/** By id or name, or the only one when none is named (for the assistant's tools). */
		find(key) {
			const wanted = String(key ?? "").trim();
			const found =
				wanted === ""
					? connections.length === 1
						? connections[0]
						: undefined
					: connections.find((each) => each.id === wanted || each.name.toLowerCase() === wanted.toLowerCase());
			if (found === undefined)
				throw new Error(
					wanted === ""
						? t("Name the connection: {0}.", connections.map((each) => each.name).join(", ") || t("there is none yet"))
						: t("No connection is called {0}.", wanted),
				);
			return found;
		},
		async save(raw) {
			const typedNow = Object.fromEntries(secrets.map((key) => [key, String(raw[key] ?? "")]));
			const connection = normalize(raw);
			if (!connection.savePassword) for (const key of secrets) connection[key] = "";
			lost.delete(connection.id);
			const at = connections.findIndex((each) => each.id === connection.id);
			if (at === -1) connections = [...connections, connection];
			else connections = connections.map((each) => (each.id === connection.id ? connection : each));
			if (!connection.savePassword) {
				const given = Object.fromEntries(Object.entries(typedNow).filter(([, value]) => value !== ""));
				if (Object.keys(given).length > 0) typed.set(connection.id, { ...typed.get(connection.id), ...given });
			}
			await persist();
			return connection;
		},
		async remove(id) {
			connections = connections.filter((each) => each.id !== id);
			typed.delete(id);
			await persist();
		},
		/** Keeps a typed secret, an empty one too, until Kalem closes. */
		remember(id, given) {
			typed.set(id, { ...typed.get(id), ...given });
		},
		hasSecret,
		/** A connection as it is used: with its secrets, from storage or typed this session. */
		resolved(connection, given) {
			if (given && Object.values(given).some((value) => value !== undefined && value !== "")) {
				if (!connection.savePassword || lost.has(connection.id)) typed.set(connection.id, { ...typed.get(connection.id), ...given });
			}
			const out = { ...connection };
			for (const key of secrets) out[key] = given?.[key] || secretOf(connection, key);
			return out;
		},
		forget(id) {
			typed.delete(id);
		},
		/** What a pane may see: no secrets, and whether one has to be asked. */
		view: () =>
			connections.map((each) => {
				const out = { ...each, hasSecret: hasSecret(each) };
				for (const key of secrets) out[key] = each.savePassword ? each[key] : "";
				return out;
			}),
	};
}

let counter = 0;
export const newId = (prefix = "c") => `${prefix}${Date.now().toString(36)}${(++counter).toString(36)}`;
