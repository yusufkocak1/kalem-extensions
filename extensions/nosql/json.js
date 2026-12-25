import { confirmButton, copyText, el, icon, iconButton } from "./dom.js";

const span = (kind, text) => el("span", { class: `tok-${kind}`, text });

/** A number kept as it was written: see exactJson. */
const isRaw = (item) => JSON.isRawJSON(item);

/** A value as indented, coloured JSON; Extended JSON wrappers ($oid, $date…) shown as what they are. */
export function jsonNodes(value, indent = "") {
	const fragment = document.createDocumentFragment();
	const write = (item, pad) => {
		if (item === null) fragment.append(span("literal", "null"));
		else if (typeof item === "string") fragment.append(span("string", JSON.stringify(item)));
		else if (typeof item === "number" || typeof item === "bigint") fragment.append(span("number", String(item)));
		else if (isRaw(item)) fragment.append(span("number", item.rawJSON));
		else if (typeof item === "boolean") fragment.append(span("literal", String(item)));
		else if (Array.isArray(item)) {
			if (item.length === 0) return fragment.append(span("punct", "[]"));
			fragment.append(span("punct", "["), "\n");
			item.forEach((each, index) => {
				fragment.append(`${pad}  `);
				write(each, `${pad}  `);
				fragment.append(index < item.length - 1 ? span("punct", ",") : "", "\n");
			});
			fragment.append(pad, span("punct", "]"));
		} else {
			const special = specialOf(item);
			if (special) return fragment.append(el("span", { class: `tok-special`, title: special.title, text: special.text }));
			const keys = Object.keys(item);
			if (keys.length === 0) return fragment.append(span("punct", "{}"));
			fragment.append(span("punct", "{"), "\n");
			keys.forEach((key, index) => {
				fragment.append(`${pad}  `, span("key", JSON.stringify(key)), span("punct", ": "));
				write(item[key], `${pad}  `);
				fragment.append(index < keys.length - 1 ? span("punct", ",") : "", "\n");
			});
			fragment.append(pad, span("punct", "}"));
		}
	};
	write(value, indent);
	return fragment;
}

/** ObjectId("…"), ISODate("…"), NumberLong(…)…: how the shell writes Extended JSON wrappers. */
export function specialOf(item) {
	const keys = Object.keys(item ?? {});
	if (keys.length !== 1) return null;
	const [key] = keys;
	const value = item[key];
	if (key === "$oid") return { text: `ObjectId("${value}")`, title: "ObjectId" };
	if (key === "$date") return { text: `ISODate("${typeof value === "object" ? (value.$numberLong ? new Date(Number(value.$numberLong)).toISOString() : JSON.stringify(value)) : value}")`, title: "Date" };
	if (key === "$numberLong") return { text: String(value), title: "64-bit integer" };
	if (key === "$numberDecimal") return { text: `NumberDecimal("${value}")`, title: "Decimal128" };
	if (key === "$numberDouble") return { text: String(value), title: "Double" };
	if (key === "$binary") return { text: `BinData(${value.subType}, "${String(value.base64).slice(0, 40)}${String(value.base64).length > 40 ? "…" : ""}")`, title: "Binary" };
	if (key === "$uuid") return { text: `UUID("${value}")`, title: "UUID" };
	if (key === "$timestamp") return { text: `Timestamp(${value.t}, ${value.i})`, title: "Timestamp" };
	return null;
}

/** A cell's short text for a table. */
export function cellText(value) {
	if (value === null || value === undefined) return "";
	if (typeof value !== "object") return String(value);
	if (isRaw(value)) return value.rawJSON;
	const special = specialOf(value);
	if (special) return special.text.replace(/^ObjectId\("(.*)"\)$/, "$1").replace(/^ISODate\("(.*)"\)$/, "$1");
	return JSON.stringify(value);
}

/** One document as a card: its id, the JSON folded after a few lines, and copy / edit / delete. */
export function documentCard(t, { id, document, onEdit, onDelete, open = false }) {
	const pre = el("pre", { class: "k-code ns-json" });
	pre.append(jsonNodes(document));
	const card = el("article", { class: `ns-doc${open ? " open" : ""}`, "data-id": typeof id === "string" ? id : cellText(id) }, [
		el("div", { class: "ns-doc-head" }, [
			el("button", { type: "button", class: "ns-fold", "aria-label": t("Show all"), onclick: () => card.classList.toggle("open") }, [icon("chevron")]),
			el("span", { class: "k-mono ns-doc-id", text: typeof id === "string" ? id : cellText(id) }),
			el("span", { class: "k-spacer" }),
			iconButton("copy", t("Copy as JSON"), () => copyText(JSON.stringify(document, null, 2))),
			onEdit ? iconButton("edit", t("Edit"), onEdit) : null,
			onDelete ? confirmButton("trash", t("Delete"), t("Delete?"), onDelete) : null,
		]),
		pre,
	]);
	return card;
}

/** The documents as a table: one column per top-level field seen. */
export function documentTable(t, documents, { onOpen } = {}) {
	const columns = [];
	documents = documents.map((each) => (each && typeof each === "object" && !Array.isArray(each) && !isRaw(each) ? each : { value: each }));
	for (const each of documents) for (const key of Object.keys(each ?? {})) if (!columns.includes(key) && columns.length < 40) columns.push(key);
	return el("div", { class: "x-table-wrap ns-table-wrap" }, [
		el("table", { class: "x-table ns-table" }, [
			el("thead", {}, [el("tr", {}, columns.map((key) => el("th", { text: key })))]),
			el("tbody", {}, documents.map((each, index) =>
				el("tr", { tabindex: "0", onclick: () => onOpen?.(index), onkeydown: (event) => event.key === "Enter" && onOpen?.(index) }, columns.map((key) => {
					const text = cellText(each?.[key]);
					return el("td", { class: each?.[key] === undefined ? "ns-missing" : "", title: text.length > 60 ? text.slice(0, 1000) : null, text: text.length > 120 ? `${text.slice(0, 120)}…` : text });
				})),
			)),
		]),
	]);
}
