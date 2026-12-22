import { button, confirmButton, copyText, el, held, icon, iconButton, mount, prettyJson } from "./dom.js";

const PAGE = 50;
const TIME_FIELDS = ["@timestamp", "timestamp", "time", "date", "created_at", "createdAt", "updated_at"];

/** `a.b.c` of a document's source. */
const pick = (source, path) => path.split(".").reduce((value, part) => (value === null || value === undefined ? undefined : value[part]), source) ?? source?.[path];
const cellText = (value) => (value === undefined || value === null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value));

/** An index's tab: its documents (searched), its mapping and settings. */
export function startIndex(kalem, t, app) {
	let target = null;
	let readOnly = false;
	let tab = "documents";
	let fields = null;
	let mapping = null;
	let settings = null;
	let result = null;
	let columns = [];
	let sort = "";
	let query = "";
	let from = 0;
	let selected = null;
	let editing = null;
	let error = "";
	let status = "";
	let loading = false;

	kalem.onEditorData(async (data) => {
		target = data;
		readOnly = await kalem.call("readOnly", { id: data.id });
		try {
			const found = await kalem.call("fields", { id: data.id, index: data.index });
			fields = found.fields;
			mapping = found.mapping;
			sort = TIME_FIELDS.find((name) => fields[name] === "date") ?? Object.keys(fields).find((name) => fields[name] === "date") ?? "";
		} catch (failure) {
			error = failure.message;
			fields = {};
		}
		await search();
	});

	function flash(text) {
		status = text;
		render();
		setTimeout(() => {
			if (status === text) {
				status = "";
				render();
			}
		}, 2500);
	}

	/** Only the latest search is shown: an answer that comes after a newer question is dropped. */
	let latest = 0;
	async function search(page = 0) {
		const mine = ++latest;
		loading = true;
		error = "";
		from = page;
		render();
		try {
			const found = await kalem.call("search", { id: target.id, index: target.index, query, size: PAGE, from, sort });
			if (mine !== latest) return;
			result = found;
			if (columns.length === 0) columns = chooseColumns();
			if (!result.hits.some((hit) => `${hit.index}/${hit.id}` === selected)) selected = null;
		} catch (failure) {
			if (mine !== latest) return;
			error = failure.message;
		}
		loading = false;
		render();
	}

	function chooseColumns() {
		const seen = new Map();
		for (const hit of result?.hits ?? []) for (const name of Object.keys(hit.source)) seen.set(name, (seen.get(name) ?? 0) + 1);
		const names = [...seen.keys()];
		const first = names.filter((name) => TIME_FIELDS.includes(name));
		const rest = names.filter((name) => !TIME_FIELDS.includes(name)).sort((a, b) => (seen.get(b) ?? 0) - (seen.get(a) ?? 0));
		return [...first, ...rest].slice(0, 6);
	}

	async function saveDocument(docId, source, index = target.index) {
		try {
			JSON.parse(source);
		} catch (failure) {
			error = t("The document is not JSON: {0}", failure.message);
			render();
			return;
		}
		try {
			await kalem.call("saveDocument", { id: target.id, index, docId, source });
			editing = null;
			flash(t("Saved"));
			await search(from);
		} catch (failure) {
			error = failure.message;
			render();
		}
	}

	function documents() {
		const hits = result?.hits ?? [];
		const queryBox = el("textarea", {
			class: "k-textarea k-mono es-query",
			rows: query.includes("\n") ? 4 : 1,
			spellcheck: "false",
			placeholder: t('A query string (status:500 AND service:"api") or a JSON query; Enter searches'),
			"aria-label": t("Query"),
			oninput: (event) => (query = event.target.value),
			onkeydown: (event) => {
				if (event.key === "Enter" && !event.shiftKey && !query.trim().startsWith("{")) {
					event.preventDefault();
					search();
				} else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
					event.preventDefault();
					search();
				}
			},
		});
		queryBox.value = query;
		const hit = hits.find((each) => `${each.index}/${each.id}` === selected);
		return [
			el("div", { class: "es-search" }, [
				queryBox,
				el(
					"select",
					{ class: "k-select", "aria-label": t("Sort by"), onchange: (event) => ((sort = event.target.value), search()) },
					[el("option", { value: "", text: t("By relevance") }), ...Object.entries(fields ?? {}).filter(([, type]) => ["date", "long", "integer", "keyword", "double", "float", "short"].includes(type)).map(([name]) => el("option", { value: name, text: t("Newest {0}", name), selected: sort === name }))],
				),
				button(t("Search"), () => search(), "primary small", "search"),
				readOnly ? null : button(t("New document"), () => ((editing = { docId: "", source: "{\n  \n}" }), render()), "small", "plus"),
			]),
			el("div", { class: "es-columns" }, [
				el("span", { class: "k-muted k-small", text: t("Columns") }),
				...columns.map((name) => el("span", { class: "es-chip" }, [el("span", { text: name }), el("button", { type: "button", "aria-label": t("Remove {0}", name), onclick: () => ((columns = columns.filter((each) => each !== name)), render()) }, [icon("close")])])),
				el(
					"select",
					{ class: "k-select es-add-column", "aria-label": t("Add a column"), onchange: (event) => (event.target.value && (columns = [...columns, event.target.value]), render()) },
					[el("option", { value: "", text: t("Add a column…") }), ...Object.keys(fields ?? {}).filter((name) => !columns.includes(name)).map((name) => el("option", { value: name, text: name }))],
				),
			]),
			el("div", { class: "x-table-wrap es-hits" }, [
				el("table", { class: "x-table" }, [
					el("thead", {}, [el("tr", {}, [el("th", { text: "_id" }), ...columns.map((name) => el("th", { text: name })), columns.length === 0 ? el("th", { text: "_source" }) : null])]),
					el(
						"tbody",
						{},
						hits.map((each) => {
							const key = `${each.index}/${each.id}`;
							return el("tr", { class: "clickable es-hit", "aria-selected": String(selected === key), onclick: () => ((selected = selected === key ? null : key), (editing = null), render()) }, [
								el("td", { class: "x-mono", text: each.id }),
								...columns.map((name) => el("td", { text: cellText(pick(each.source, name)).slice(0, 300) })),
								columns.length === 0 ? el("td", { class: "x-mono", text: JSON.stringify(each.source).slice(0, 300) }) : null,
							]);
						}),
					),
				]),
				!loading && hits.length === 0 ? el("div", { class: "x-empty-small", text: t("No documents match.") }) : null,
			]),
			el("div", { class: "k-statusline x-status" }, [
				loading ? el("span", { class: "k-spinner" }) : null,
				result ? el("span", { text: t("{0} documents{1} · {2} ms", result.total, result.relation === "gte" ? "+" : "", result.took) }) : null,
				el("span", { class: "k-spacer" }),
				result && from > 0 ? button(t("Previous"), () => search(Math.max(0, from - PAGE)), "small ghost") : null,
				result && hits.length > 0 ? el("span", { text: `${from + 1}–${from + hits.length}` }) : null,
				result && from + hits.length < result.total ? button(t("Next"), () => search(from + PAGE), "small ghost") : null,
			]),
			editing ? editor() : hit ? detail(hit) : null,
			result?.aggregations ? el("div", { class: "es-detail" }, [el("strong", { text: t("Aggregations") }), el("pre", { class: "x-pre es-json", text: JSON.stringify(result.aggregations, null, 2) })]) : null,
		];
	}

	function detail(hit) {
		const text = JSON.stringify(hit.source, null, 2);
		return el("div", { class: "es-detail" }, [
			el("div", { class: "x-inline" }, [
				el("strong", { class: "x-mono", text: hit.id }),
				hit.index !== target.index ? el("span", { class: "k-muted k-small", text: hit.index }) : null,
				el("span", { class: "k-spacer" }),
				button(t("Copy"), () => copyText(text) && flash(t("Copied")), "small ghost", "copy"),
				readOnly ? null : button(t("Edit"), () => ((editing = { docId: hit.id, source: text, index: hit.index }), render()), "small ghost", "edit"),
				readOnly
					? null
					: confirmButton("trash", t("Delete"), t("Delete?"), async () => {
							try {
								await kalem.call("deleteDocument", { id: target.id, index: hit.index, docId: hit.id });
								flash(t("Deleted"));
								await search(from);
							} catch (failure) {
								error = failure.message;
								render();
							}
						}),
				iconButton("close", t("Close"), () => ((selected = null), render())),
			]),
			el("pre", { class: "x-pre es-json", text }),
		]);
	}

	function editor() {
		const area = el("textarea", { class: "k-textarea k-mono es-editor", spellcheck: "false", "aria-label": t("Document") });
		area.value = editing.source;
		area.addEventListener("input", () => (editing.source = area.value));
		const idInput = el("input", { class: "k-input k-mono", placeholder: t("ID (empty: one is made)"), "aria-label": t("Document ID"), value: editing.docId, oninput: (event) => (editing.docId = event.target.value) });
		return el("div", { class: "es-detail" }, [
			el("div", { class: "x-inline" }, [
				el("strong", { text: editing.index ? t("Edit {0}", editing.docId) : t("New document") }),
				editing.index ? null : idInput,
				el("span", { class: "k-spacer" }),
				prettyJson(area.value) ? button(t("Format JSON"), () => ((editing.source = prettyJson(area.value)), render()), "small ghost") : null,
				button(t("Save"), () => saveDocument(editing.docId, area.value, editing.index ?? target.index), "primary small", "save"),
				button(t("Cancel"), () => ((editing = null), render()), "small ghost"),
			]),
			area,
		]);
	}

	function json(value, empty) {
		return value ? el("div", { class: "x-scroll" }, [el("pre", { class: "x-pre", text: JSON.stringify(value, null, 2) })]) : el("div", { class: "x-empty-small", text: empty });
	}

	function mappingTab() {
		const entries = Object.entries(fields ?? {});
		return [
			el("div", { class: "x-table-wrap es-fields" }, [
				el("table", { class: "x-table" }, [
					el("thead", {}, [el("tr", {}, [el("th", { text: t("Field") }), el("th", { text: t("Type") })])]),
					el("tbody", {}, entries.map(([name, type]) => el("tr", {}, [el("td", { class: "x-mono", text: name }), el("td", { class: "k-muted", text: type })]))),
				]),
			]),
			el("details", { class: "es-raw" }, [el("summary", { text: t("The mapping as JSON") }), el("pre", { class: "x-pre", text: JSON.stringify(mapping, null, 2) })]),
		];
	}

	function render() {
		if (held(render)) return;
		if (!target) return;
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar" }, [
				icon("search"),
				el("span", { class: "x-title", text: target.index }),
				readOnly ? el("span", { class: "k-badge warn", text: t("read-only") }) : null,
				el("span", { class: "k-spacer" }),
				status ? el("span", { class: "k-badge ok", role: "status", text: status }) : null,
				iconButton("refresh", t("Refresh"), () => search(from)),
				readOnly
					? null
					: confirmButton("trash", t("Delete the index"), t("Delete the index?"), async () => {
							try {
								await kalem.call("deleteIndex", { id: target.id, index: target.index });
							} catch (failure) {
								error = failure.message;
								render();
							}
						}),
			]),
			el(
				"div",
				{ class: "k-tabs es-tabs", role: "tablist" },
				[
					["documents", t("Documents")],
					["mapping", t("Mapping")],
					["settings", t("Settings")],
				].map(([id, label]) =>
					el("button", {
						class: "k-tab",
						role: "tab",
						type: "button",
						"aria-selected": String(tab === id),
						onclick: async () => {
							tab = id;
							if (id === "settings" && settings === null) settings = await kalem.call("settings", { id: target.id, index: target.index }).catch((failure) => ((error = failure.message), null));
							render();
						},
						text: label,
					}),
				),
			),
			error ? el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("span", { text: error }), iconButton("close", t("Close"), () => ((error = ""), render()))]) : null,
			...(tab === "documents" ? documents() : tab === "mapping" ? mappingTab() : [json(settings, t("Loading…"))]),
		);
	}
}
