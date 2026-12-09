/**
 * The connections the user saved, kept in the extension's storage. A password (or token) is kept
 * with them only when the user asks; otherwise it is asked once per session and kept in memory.
 */
export async function connectionStore(kalem, t, { normalize, secrets = ["password"], needsSecret = () => true }) {
	let connections = ((await kalem.storage.get("connections")) ?? []).map(normalize);
	const typed = new Map();

	const secretOf = (connection, key = secrets[0]) =>
		connection.savePassword ? (connection[key] ?? "") : (typed.get(connection.id)?.[key] ?? "");
	const hasSecret = (connection) =>
		!needsSecret(connection) || connection.savePassword || typed.has(connection.id);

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
			const at = connections.findIndex((each) => each.id === connection.id);
			if (at === -1) connections = [...connections, connection];
			else connections = connections.map((each) => (each.id === connection.id ? connection : each));
			if (!connection.savePassword) {
				const given = Object.fromEntries(Object.entries(typedNow).filter(([, value]) => value !== ""));
				if (Object.keys(given).length > 0) typed.set(connection.id, { ...typed.get(connection.id), ...given });
			}
			await kalem.storage.set("connections", connections);
			return connection;
		},
		async remove(id) {
			connections = connections.filter((each) => each.id !== id);
			typed.delete(id);
			await kalem.storage.set("connections", connections);
		},
		/** A connection as it is used: with its secrets, from storage or typed this session. */
		resolved(connection, given) {
			if (given && Object.values(given).some((value) => value !== undefined && value !== "")) {
				if (!connection.savePassword) typed.set(connection.id, { ...typed.get(connection.id), ...given });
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
