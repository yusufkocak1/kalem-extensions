import { button, el, held, icon, iconButton, mount } from "./dom.js";
import { documentCard, documentTable } from "./json.js";
import { exactJson } from "./layout-json.js";

const quote = (name) => `\`${String(name).replaceAll("`", "``")}\``;

/** A Couchbase collection's tab: its documents by key or condition, SQL++ queries, and its indexes. */
export function startCouchbase(kalem, t, app) {
	let data = null;
	let tab = "documents";
	let readOnly = true;
	let loading = false;
	let error = "";
	let errorCode = null;
	let notice = "";
	const browse = { key: "", where: "", limit: 50, offset: 0 };
	let documents = null;
	let more = false;
	/** { key, text, isNew } */
	let editing = null;
	let statement = "";
	let queried = null;
	let view = "table";
	let indexes = null;

	const target = () => ({ id: data.id, bucket: data.bucket, scope: data.scope, collection: data.collection });
	const space = () => `${quote(data.bucket)}.${quote(data.scope)}.${quote(data.collection)}`;

	async function busy(work) {
		loading = true;
		error = "";
		errorCode = null;
		render();
		try {
			await work();
		} catch (failure) {
			error = failure.message;
			errorCode = /\((\d+)\)$/.exec(failure.message)?.[1] ?? null;
		}
		loading = false;
		render();
	}

	/** Only the latest listing is shown: an answer that comes after a newer question is dropped. */
	let asked = 0;
	const list = (offset = 0) =>
		busy(async () => {
			const mine = ++asked;
			browse.offset = offset;
			if (browse.key.trim()) {
				const key = browse.key.trim();
				const found = await kalem.call("cbGet", { ...target(), key });
				if (mine !== asked) return;
				documents = found ? [exactJson(found)] : [];
				more = false;
				if (!found) notice = t("No document has the key {0}.", key);
				return;
			}
			const reply = await kalem.call("cbDocuments", { ...target(), where: browse.where, limit: browse.limit, offset });
			if (mine !== asked) return;
			documents = reply.documents.map(exactJson);
			more = reply.more;
		});

	async function save() {
		notice = "";
		const document = editing.text;
		try {
			JSON.parse(document);
		} catch (failure) {
			error = t("This is not valid JSON: {0}", failure.message);
			render();
			return;
		}
		if (!editing.key.trim()) {
			error = t("Give the document a key.");
			render();
			return;
		}
		await busy(async () => {
			await kalem.call("cbUpsert", { ...target(), key: editing.key.trim(), document });
			notice = t("Saved {0}.", editing.key.trim());
			editing = null;
		});
		if (!editing) await list(browse.offset);
	}

	const remove = (key) =>
		busy(async () => {
			await kalem.call("cbRemove", { ...target(), key });
			notice = t("Deleted {0}.", key);
			documents = (documents ?? []).filter((each) => each.id !== key);
		});

	const run = () =>
		busy(async () => {
			const reply = await kalem.call("cbQuery", { id: data.id, statement });
			queried = { ...reply, rows: reply.rows.map(exactJson) };
		});

	// --- Views -----------------------------------------------------------------------------------

	function noIndex() {
		if (errorCode !== "4000" || readOnly) return null;
		return el("div", { class: "k-notice ns-hint" }, [
			el("span", { class: "x-grow", text: t("Listing documents needs a primary index on this collection (or give a key). A primary index costs memory: on large collections prefer an index for your query.") }),
			button(t("Create a primary index"), () => void busy(async () => {
				await kalem.call("cbPrimaryIndex", target());
				notice = t("The primary index is made.");
				await list(0);
			}), "small primary"),
		]);
	}

	function editor() {
		return el("section", { class: "ns-editor" }, [
			el("div", { class: "ns-bar" }, [
				editing.isNew
					? el("input", { class: "k-input k-mono ns-key", "aria-label": t("Key"), placeholder: t("Key"), value: editing.key, oninput: (event) => (editing.key = event.target.value) })
					: el("strong", { class: "k-mono", text: editing.key }),
				el("span", { class: "k-spacer" }),
				button(t("Save"), () => void save(), "primary small", "check"),
				button(t("Cancel"), () => ((editing = null), render()), "ghost small"),
			]),
			el("textarea", { class: "k-textarea k-mono ns-editor-area", spellcheck: "false", "aria-label": t("Document"), value: editing.text, oninput: (event) => (editing.text = event.target.value) }),
		]);
	}

	function documentsView() {
		return el("div", { class: "ns-documents" }, [
			el("div", { class: "ns-query" }, [
				el("label", { class: "ns-query-field" }, [
					el("span", { class: "k-muted k-small", text: t("Key") }),
					el("input", { class: "k-input k-mono", "aria-label": t("Document key"), placeholder: "airline_10", value: browse.key, oninput: (event) => (browse.key = event.target.value), onkeydown: (event) => event.key === "Enter" && void list(0) }),
				]),
				el("label", { class: "ns-query-field wide" }, [
					el("span", { class: "k-muted k-small", text: t("Where (SQL++, the document is d)") }),
					el("input", { class: "k-input k-mono", "aria-label": t("Condition"), placeholder: 'd.type = "airline" AND d.country = "France"', value: browse.where, oninput: (event) => (browse.where = event.target.value), onkeydown: (event) => event.key === "Enter" && void list(0) }),
				]),
				button(t("Load"), () => void list(0), "primary small", "search"),
			]),
			noIndex(),
			el("div", { class: "ns-bar" }, [
				el("span", { class: "k-muted k-small ns-count", text: documents === null ? "" : documents.length === 0 ? t("No documents.") : t("{0}–{1}", browse.offset + 1, browse.offset + documents.length) }),
				iconButton("back", t("Previous"), () => void list(Math.max(0, browse.offset - browse.limit)), { disabled: browse.offset === 0 }),
				iconButton("chevron", t("Next"), () => void list(browse.offset + browse.limit), { disabled: !more }),
				el("span", { class: "k-spacer" }),
				readOnly ? null : button(t("New document"), () => ((editing = { key: "", text: "{\n  \n}", isNew: true }), render()), "small", "plus"),
			]),
			editing ? editor() : null,
			el("div", { class: "ns-cards" }, (documents ?? []).map((row) =>
				documentCard(t, {
					id: row.id,
					document: row.doc,
					open: (documents ?? []).length <= 3,
					onEdit: readOnly ? null : () => ((editing = { key: row.id, text: JSON.stringify(row.doc, null, 2), isNew: false }), render()),
					onDelete: readOnly ? null : () => void remove(row.id),
				}),
			)),
		]);
	}

	function queryView() {
		const rows = queried?.rows ?? [];
		return el("div", { class: "ns-aggregate" }, [
			el("div", { class: "ns-bar" }, [
				el("strong", { text: "SQL++" }),
				el("span", { class: "k-muted k-small", text: readOnly ? t("Read-only: only statements that read run.") : t("Ctrl+Enter runs it.") }),
				el("span", { class: "k-spacer" }),
				button(t("Run"), () => void run(), "primary small", "play"),
			]),
			el("textarea", {
				class: "k-textarea k-mono ns-pipeline",
				spellcheck: "false",
				"aria-label": t("Statement"),
				value: statement,
				oninput: (event) => (statement = event.target.value),
				onkeydown: (event) => (event.ctrlKey || event.metaKey) && event.key === "Enter" && void run(),
			}),
			queried
				? el("div", {}, [
						el("div", { class: "ns-bar" }, [
							el("span", { class: "k-muted k-small ns-count", text: [t("{0} rows", rows.length), queried.metrics.elapsedTime, queried.metrics.mutationCount ? t("{0} changed", queried.metrics.mutationCount) : ""].filter(Boolean).join(" · ") }),
							el("span", { class: "k-spacer" }),
							el("div", { class: "k-segmented" }, [["table", t("Table")], ["documents", "JSON"]].map(([id, text]) => el("button", { type: "button", "aria-pressed": String(view === id), onclick: () => ((view = id), render()), text }))),
						]),
						queried.warnings?.length ? el("div", { class: "k-notice warn", text: queried.warnings.join("\n") }) : null,
						view === "table" ? documentTable(t, rows) : el("div", { class: "ns-cards" }, rows.map((row, index) => documentCard(t, { id: `#${index + 1}`, document: row, open: true }))),
					])
				: null,
		]);
	}

	function indexesView() {
		return el("div", { class: "ns-indexes" }, [
			(indexes ?? []).length === 0
				? el("p", { class: "k-muted", text: t("No index on this collection: only documents read by key can be found quickly.") })
				: el("table", { class: "x-table" }, [
						el("thead", {}, [el("tr", {}, [t("Name"), t("Keys"), t("Condition"), t("State")].map((text) => el("th", { text })))]),
						el("tbody", {}, indexes.map((index) =>
							el("tr", { "data-index": index.name }, [
								el("td", { class: "k-mono", text: `${index.name}${index.is_primary ? " (primary)" : ""}` }),
								el("td", { class: "k-mono", text: (index.index_key ?? []).join(", ") }),
								el("td", { class: "k-mono", text: index.condition ?? "" }),
								el("td", { text: index.state ?? "" }),
							]),
						)),
					]),
			readOnly || (indexes ?? []).some((index) => index.is_primary)
				? null
				: button(t("Create a primary index"), () => void busy(async () => {
						await kalem.call("cbPrimaryIndex", target());
						indexes = await kalem.call("cbIndexes", target());
					}), "small", "plus"),
		]);
	}

	function render() {
		if (held(render)) return;
		if (!data) return;
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar ns-head" }, [
				icon("stack"),
				el("strong", { class: "x-title", text: data.collection === "_default" && data.scope === "_default" ? data.bucket : data.collection }),
				el("span", { class: "k-muted k-small k-mono", text: `${data.bucket}.${data.scope}.${data.collection} · ${data.name}` }),
				readOnly ? el("span", { class: "k-badge warn", text: t("read-only") }) : null,
				el("span", { class: "k-spacer" }),
				loading ? el("span", { class: "k-spinner" }) : null,
			]),
			el("div", { class: "k-tabs ns-tabs", role: "tablist" }, [["documents", t("Documents")], ["query", t("Query")], ["indexes", t("Indexes")]].map(([id, text]) =>
				el("button", {
					class: "k-tab",
					type: "button",
					role: "tab",
					"data-tab": id,
					"aria-selected": String(tab === id),
					onclick: async () => {
						tab = id;
						notice = "";
						if (id === "indexes") await busy(async () => (indexes = await kalem.call("cbIndexes", target())));
						else render();
					},
					text,
				}),
			)),
			notice ? el("div", { class: "k-notice ns-notice", role: "status" }, [el("span", { class: "x-grow", text: notice }), iconButton("close", t("Close"), () => ((notice = ""), render()))]) : null,
			error ? el("div", { class: "k-notice error x-notice ns-error", role: "alert" }, [icon("alert"), el("span", { class: "x-grow", text: error })]) : null,
			el("div", { class: "ns-content x-scroll" }, [tab === "query" ? queryView() : tab === "indexes" ? indexesView() : documentsView()]),
		);
	}

	kalem.onEditorData(async (next) => {
		data = next;
		statement = `SELECT META(d).id, d.*\nFROM ${space()} AS d\nLIMIT 20;`;
		readOnly = await kalem.call("readOnly", { id: next.id });
		await list(0);
	});
}
