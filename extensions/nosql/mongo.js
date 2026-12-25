import { button, confirmButton, el, held, icon, iconButton, mount } from "./dom.js";
import { cellText, documentCard, documentTable } from "./json.js";
import { exactJson, layoutJson } from "./layout-json.js";

const LIMITS = [20, 50, 100, 500];
const STARTER_PIPELINE = '[\n  { "$match": {} },\n  { "$group": { "_id": "$status", "count": { "$sum": 1 } } },\n  { "$sort": { "count": -1 } }\n]';

/** A MongoDB collection's tab: find and page its documents, edit them, aggregate, and its indexes. */
export function startMongo(kalem, t, app) {
	let data = null;
	let tab = "documents";
	let readOnly = true;
	const query = { filter: "", projection: "", sort: "", limit: 50, skip: 0 };
	let view = "documents";
	let result = null;
	let total = null;
	let loading = false;
	let error = "";
	let notice = "";
	/** The document being edited: { document (null for a new one), text } */
	let editing = null;
	let pipeline = STARTER_PIPELINE;
	let aggregated = null;
	let indexes = null;
	const newIndex = { keys: '{ "field": 1 }', unique: false, name: "" };

	const target = () => ({ id: data.id, db: data.db, collection: data.collection });

	async function busy(work) {
		loading = true;
		error = "";
		render();
		try {
			await work();
		} catch (failure) {
			error = failure.message;
		}
		loading = false;
		render();
	}

	/** Only the latest search is shown: an answer that comes after a newer question is dropped. */
	let asked = 0;
	const find = (skip = 0) =>
		busy(async () => {
			const mine = ++asked;
			query.skip = skip;
			const answer = await Promise.all([
				kalem.call("find", { ...target(), filter: query.filter, projection: query.projection, sort: query.sort, skip, limit: query.limit }),
				kalem.call("count", { ...target(), filter: query.filter }),
			]);
			if (mine !== asked) return;
			result = { documents: answer[0].documents.map(exactJson), more: answer[0].more };
			total = answer[1];
		});

	/** The document is read whole: the list may show only the projection's fields of it. */
	const edit = (document) =>
		busy(async () => {
			const whole = await kalem.call("find", { ...target(), filter: JSON.stringify({ _id: document._id }), limit: 1 });
			if (whole.documents.length === 0) throw new Error(t("The document is not there any more."));
			editing = { document, text: layoutJson(whole.documents[0]) };
		});

	async function save() {
		notice = "";
		const text = editing.text;
		try {
			JSON.parse(text.replace(/\b(ObjectId|ISODate|NumberLong|NumberDecimal|NumberInt)\(([^)]*)\)/g, "$2"));
		} catch (failure) {
			if (!/ObjectId|ISODate|Number(Long|Decimal|Int)/.test(text)) {
				error = t("This is not valid JSON: {0}", failure.message);
				render();
				return;
			}
		}
		await busy(async () => {
			if (editing.document === null) {
				const inserted = await kalem.call("insert", { ...target(), document: text });
				notice = t("Inserted {0}.", cellText(JSON.parse(inserted.id)._id));
			} else {
				await kalem.call("replace", { ...target(), documentId: JSON.stringify({ _id: editing.document._id }), document: text });
				notice = t("Saved.");
			}
			editing = null;
		});
		if (!editing) await find(query.skip);
	}

	async function remove(document) {
		notice = "";
		await busy(async () => {
			await kalem.call("delete", { ...target(), documentId: JSON.stringify({ _id: document._id }) });
			notice = t("Deleted.");
		});
		await find(query.skip);
	}

	// --- Views -------------------------------------------------------------------------------

	function queryBar() {
		const input = (key, label, placeholder, wide = true) =>
			el("label", { class: `ns-query-field${wide ? " wide" : ""}` }, [
				el("span", { class: "k-muted k-small", text: label }),
				el("input", {
					class: "k-input k-mono",
					"aria-label": label,
					placeholder,
					value: query[key],
					spellcheck: "false",
					oninput: (event) => (query[key] = event.target.value),
					onkeydown: (event) => event.key === "Enter" && void find(0),
				}),
			]);
		return el("div", { class: "ns-query" }, [
			input("filter", t("Filter"), '{ "status": "NEW", "total": { "$gt": 100 } }'),
			input("projection", t("Projection"), '{ "name": 1 }', false),
			input("sort", t("Sort"), '{ "_id": -1 }', false),
			el("label", { class: "ns-query-field" }, [
				el("span", { class: "k-muted k-small", text: t("Limit") }),
				el("select", { class: "k-select", "aria-label": t("Limit"), onchange: (event) => ((query.limit = Number(event.target.value)), void find(0)) }, LIMITS.map((value) => el("option", { value: String(value), selected: value === query.limit, text: String(value) }))),
			]),
			button(t("Find"), () => void find(0), "primary small", "search"),
		]);
	}

	function editor() {
		const area = el("textarea", { class: "k-textarea k-mono ns-editor-area", spellcheck: "false", "aria-label": t("Document"), value: editing.text, oninput: (event) => (editing.text = event.target.value) });
		setTimeout(() => area.focus(), 0);
		return el("section", { class: "ns-editor" }, [
			el("div", { class: "ns-bar" }, [
				el("strong", { text: editing.document === null ? t("New document") : t("Edit the document") }),
				el("span", { class: "k-muted k-small", text: t('Extended JSON: { "$oid": "…" }, { "$date": "…" }, or ObjectId("…"), ISODate("…").') }),
				el("span", { class: "k-spacer" }),
				button(editing.document === null ? t("Insert") : t("Save"), () => void save(), "primary small", "check"),
				button(t("Cancel"), () => ((editing = null), render()), "ghost small"),
			]),
			area,
		]);
	}

	function documentsView() {
		const documents = result?.documents ?? [];
		const from = query.skip + 1;
		const to = query.skip + documents.length;
		return el("div", { class: "ns-documents" }, [
			queryBar(),
			el("div", { class: "ns-bar" }, [
				el("div", { class: "k-segmented" }, [["documents", t("Documents")], ["table", t("Table")]].map(([id, text]) => el("button", { type: "button", "aria-pressed": String(view === id), onclick: () => ((view = id), render()), text }))),
				el("span", { class: "k-muted k-small ns-count", text: result ? (documents.length === 0 ? t("No document matches.") : t("{0}–{1} of {2}", from, to, total ?? "?")) : "" }),
				iconButton("back", t("Previous"), () => void find(Math.max(0, query.skip - query.limit)), { disabled: query.skip === 0 }),
				iconButton("chevron", t("Next"), () => void find(query.skip + query.limit), { disabled: !result?.more }),
				el("span", { class: "k-spacer" }),
				readOnly ? null : button(t("Insert a document"), () => ((editing = { document: null, text: "{\n  \n}" }), render()), "small", "plus"),
			]),
			editing ? editor() : null,
			view === "table"
				? documentTable(t, documents, { onOpen: (index) => ((view = "documents"), render(), app.querySelectorAll(".ns-doc")[index]?.classList.add("open")) })
				: el("div", { class: "ns-cards" }, documents.map((document) =>
						documentCard(t, {
							id: document._id,
							document,
							open: documents.length <= 3,
							onEdit: readOnly ? null : () => void edit(document),
							onDelete: readOnly ? null : () => void remove(document),
						}),
					)),
		]);
	}

	function aggregateView() {
		return el("div", { class: "ns-aggregate" }, [
			el("div", { class: "ns-bar" }, [
				el("strong", { text: t("Pipeline") }),
				el("span", { class: "k-muted k-small", text: t("A JSON array of stages: $match, $group, $sort, $project, $lookup, $unwind… (Ctrl+Enter runs it)") }),
				el("span", { class: "k-spacer" }),
				button(t("Run"), () => void runPipeline(), "primary small", "play"),
			]),
			el("textarea", {
				class: "k-textarea k-mono ns-pipeline",
				spellcheck: "false",
				"aria-label": t("Pipeline"),
				value: pipeline,
				oninput: (event) => (pipeline = event.target.value),
				onkeydown: (event) => (event.ctrlKey || event.metaKey) && event.key === "Enter" && void runPipeline(),
			}),
			aggregated
				? el("div", {}, [
						el("p", { class: "k-muted k-small ns-count", text: t("{0}{1} results", aggregated.documents.length, aggregated.more ? "+" : "") }),
						el("div", { class: "ns-cards" }, aggregated.documents.map((document, index) => documentCard(t, { id: document._id ?? `#${index + 1}`, document, open: true }))),
					])
				: null,
		]);
	}

	const runPipeline = () =>
		busy(async () => {
			const answer = await kalem.call("aggregate", { ...target(), pipeline, limit: 200 });
			aggregated = { documents: answer.documents.map(exactJson), more: answer.more };
		});

	function indexesView() {
		return el("div", { class: "ns-indexes" }, [
			el("table", { class: "x-table" }, [
				el("thead", {}, [el("tr", {}, [t("Name"), t("Keys"), t("Options"), ""].map((text) => el("th", { text })))]),
				el("tbody", {}, (indexes ?? []).map((index) =>
					el("tr", { "data-index": index.name }, [
						el("td", { class: "k-mono", text: index.name }),
						el("td", { class: "k-mono", text: JSON.stringify(index.key) }),
						el("td", { text: [index.unique ? "unique" : "", index.sparse ? "sparse" : "", index.expireAfterSeconds !== undefined ? `TTL ${index.expireAfterSeconds}s` : ""].filter(Boolean).join(", ") }),
						el("td", { class: "ns-actions-cell" }, [index.name === "_id_" || readOnly ? null : confirmButton("trash", t("Drop"), t("Drop?"), () => void busy(async () => {
							await kalem.call("dropIndex", { ...target(), name: index.name });
							indexes = await kalem.call("indexes", target());
						}))]),
					]),
				)),
			]),
			readOnly
				? null
				: el("div", { class: "ns-index-form" }, [
						el("input", { class: "k-input k-mono", "aria-label": t("Index keys"), value: newIndex.keys, oninput: (event) => (newIndex.keys = event.target.value) }),
						el("input", { class: "k-input k-mono", "aria-label": t("Index name"), placeholder: t("name (optional)"), value: newIndex.name, oninput: (event) => (newIndex.name = event.target.value) }),
						el("label", { class: "k-check k-small" }, [el("input", { type: "checkbox", checked: newIndex.unique, onchange: (event) => (newIndex.unique = event.target.checked) }), el("span", { text: t("Unique") })]),
						button(t("Create index"), () => void busy(async () => {
							const name = await kalem.call("createIndex", { ...target(), ...newIndex });
							notice = t("Index {0} created.", name);
							indexes = await kalem.call("indexes", target());
						}), "small", "plus"),
					]),
		]);
	}

	function render() {
		if (held(render)) return;
		if (!data) return;
		const scroll = app.querySelector(".ns-content")?.scrollTop ?? 0;
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar ns-head" }, [
				icon("stack"),
				el("strong", { class: "x-title", text: data.collection }),
				el("span", { class: "k-muted k-small", text: `${data.db} · ${data.name}` }),
				total !== null ? el("span", { class: "k-badge", text: t("{0} documents", new Intl.NumberFormat(kalem.language).format(total)) }) : null,
				readOnly ? el("span", { class: "k-badge warn", text: t("read-only") }) : null,
				el("span", { class: "k-spacer" }),
				loading ? el("span", { class: "k-spinner" }) : null,
			]),
			el("div", { class: "k-tabs ns-tabs", role: "tablist" }, [["documents", t("Documents")], ["aggregate", t("Aggregate")], ["indexes", t("Indexes")]].map(([id, text]) =>
				el("button", {
					class: "k-tab",
					type: "button",
					role: "tab",
					"data-tab": id,
					"aria-selected": String(tab === id),
					onclick: async () => {
						tab = id;
						notice = "";
						if (id === "indexes") await busy(async () => (indexes = await kalem.call("indexes", target())));
						else render();
					},
					text,
				}),
			)),
			notice ? el("div", { class: "k-notice ns-notice", role: "status" }, [el("span", { class: "x-grow", text: notice }), iconButton("close", t("Close"), () => ((notice = ""), render()))]) : null,
			error ? el("div", { class: "k-notice error x-notice ns-error", role: "alert" }, [icon("alert"), el("span", { class: "x-grow", text: error })]) : null,
			el("div", { class: "ns-content x-scroll" }, [tab === "aggregate" ? aggregateView() : tab === "indexes" ? indexesView() : documentsView()]),
		);
		const content = app.querySelector(".ns-content");
		if (content) content.scrollTop = scroll;
	}

	kalem.onEditorData(async (next) => {
		data = next;
		readOnly = await kalem.call("readOnly", { id: next.id });
		await find(0);
	});
}
