const MAX_DEPTH = 12;
const SNAPSHOT_BYTES = 300_000;

const digestOf = (fields) => {
	let hash = 0x811c9dc5;
	const text = JSON.stringify(fields);
	for (let at = 0; at < text.length; at++) hash = Math.imul(hash ^ text.charCodeAt(at), 0x01000193);
	return (hash >>> 0).toString(36);
};

const digestOfEntry = (entry) => entry.digest ?? digestOf(entry.fields ?? {});

const describe = (field) =>
	[
		field.type,
		field.min === 0 ? "optional" : "",
		field.max === 1 ? "" : "list",
		field.enum?.length ? `enum(${field.enum.join("|")})` : "",
	]
		.filter(Boolean)
		.join(" ");

function flatten(fields, prefix, into, depth) {
	for (const field of fields ?? []) {
		const path = prefix ? `${prefix}/${field.name}` : field.name;
		into[path] = describe(field);
		if (!field.recursive && depth < MAX_DEPTH) flatten(field.children, path, into, depth + 1);
	}
	return into;
}

/**
 * What is worth comparing in a loaded WSDL: operations by name, with action, endpoint and request fields.
 * A WSDL too big to keep its fields keeps a digest of them instead.
 */
export function snapshotOf(workspace, budget = SNAPSHOT_BYTES) {
	const operations = {};
	for (const service of workspace.services ?? [])
		for (const port of service.ports ?? [])
			for (const operation of port.operations ?? [])
				operations[operation.name] ??= {
					action: operation.action ?? "",
					endpoint: port.endpoint ?? "",
					fields: flatten(operation.shape, "", {}, 0),
				};
	if (JSON.stringify(operations).length > budget)
		for (const entry of Object.values(operations)) {
			entry.digest = digestOf(entry.fields);
			delete entry.fields;
		}
	return { at: Date.now(), operations };
}

/** Differences between two snapshots, or null when nothing changed. */
export function diffSnapshots(before, after) {
	const was = before?.operations ?? {};
	const now = after?.operations ?? {};
	const added = Object.keys(now).filter((name) => !(name in was));
	const removed = Object.keys(was).filter((name) => !(name in now));
	const changed = [];
	for (const name of Object.keys(now)) {
		if (!(name in was)) continue;
		const old = was[name];
		const next = now[name];
		const fields = [];
		let fieldsChanged = false;
		if (old.fields && next.fields) {
			for (const [path, type] of Object.entries(next.fields))
				if (!(path in old.fields)) fields.push({ kind: "added", path, to: type });
				else if (old.fields[path] !== type) fields.push({ kind: "changed", path, from: old.fields[path], to: type });
			for (const [path, type] of Object.entries(old.fields))
				if (!(path in next.fields)) fields.push({ kind: "removed", path, from: type });
		} else fieldsChanged = digestOfEntry(old) !== digestOfEntry(next);
		const entry = { name, fields };
		if (fieldsChanged) entry.fieldsChanged = true;
		if (old.action !== next.action) entry.action = { from: old.action, to: next.action };
		if (old.endpoint !== next.endpoint) entry.endpoint = { from: old.endpoint, to: next.endpoint };
		if (fields.length > 0 || fieldsChanged || entry.action || entry.endpoint) changed.push(entry);
	}
	if (added.length + removed.length + changed.length === 0) return null;
	return { since: before.at, added, removed, changed };
}
