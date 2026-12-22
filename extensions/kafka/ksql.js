import { button, copyText, el, held, icon, iconButton, mount } from "./dom.js";

const cell = (value) => (value === null || value === undefined ? "null" : typeof value === "string" ? value : JSON.stringify(value));

/** The rows of an entity ksqlDB answered: the first list it holds (streams, tables, queries…). */
function listOf(entity) {
	for (const [key, value] of Object.entries(entity)) if (key !== "warnings" && Array.isArray(value)) return { key, rows: value };
	return null;
}

/** A ksqlDB server's tab: its streams, tables and queries, and a console for statements. */
export function startKsql(kalem, t, app) {
	let target = null;
	let readOnly = false;
	let info = null;
	let lists = { streams: null, tables: null, queries: null };
	let statement = "SHOW STREAMS;";
	let earliest = false;
	let result = null;
	let error = "";
	let running = false;
	let history = [];

	kalem.onEditorData(async (data) => {
		target = data;
		readOnly = await kalem.call("readOnly", { id: data.id });
		await Promise.all([loadInfo(), loadLists()]);
	});

	async function loadInfo() {
		try {
			info = (await kalem.call("ksqlInfo", { id: target.id }))?.KsqlServerInfo ?? null;
		} catch (failure) {
			error = failure.message;
		}
		render();
	}

	async function loadLists() {
		const run = async (text) => {
			try {
				const answer = await kalem.call("ksql", { id: target.id, statement: text });
				return listOf(answer.entities?.[0] ?? {})?.rows ?? [];
			} catch {
				return [];
			}
		};
		const [streams, tables, queries] = await Promise.all([run("SHOW STREAMS;"), run("SHOW TABLES;"), run("SHOW QUERIES;")]);
		lists = { streams, tables, queries };
		render();
	}

	async function execute(text = statement) {
		if (running || text.trim() === "") return;
		statement = text;
		running = true;
		error = "";
		render();
		try {
			result = await kalem.call("ksql", { id: target.id, statement: text, earliest });
			history = [text, ...history.filter((each) => each !== text)].slice(0, 20);
			if (/^\s*(?:CREATE|DROP|TERMINATE|INSERT|ALTER)\b/i.test(text)) void loadLists();
		} catch (failure) {
			error = failure.message;
			result = null;
		}
		running = false;
		render();
	}

	const put = (text) => {
		statement = text;
		render();
		app.querySelector(".kf-ksql-input")?.focus();
	};

	function side() {
		const group = (label, rows, describe) =>
			el("div", { class: "kf-ksql-group" }, [
				el("div", { class: "x-section", text: `${label}${rows ? ` (${rows.length})` : ""}` }),
				...(rows ?? []).map((row) => {
					const [name, meta, text] = describe(row);
					return el("div", { class: "x-row clickable kf-ksql-item", title: meta, onclick: () => put(text) }, [el("span", { class: "x-name", text: name }), el("span", { class: "x-meta", text: meta })]);
				}),
			]);
		return el("div", { class: "kf-ksql-side" }, [
			group(t("Streams"), lists.streams, (row) => [row.name, `${row.topic ?? ""}`, `SELECT * FROM ${row.name} EMIT CHANGES LIMIT 20;`]),
			group(t("Tables"), lists.tables, (row) => [row.name, `${row.topic ?? ""}`, `SELECT * FROM ${row.name};`]),
			group(t("Queries"), lists.queries, (row) => [row.id, row.state ?? row.queryType ?? "", `EXPLAIN ${row.id};`]),
		]);
	}

	function table(columns, rows) {
		return el("div", { class: "x-table-wrap kf-ksql-result" }, [
			el("table", { class: "x-table" }, [
				el("thead", {}, [el("tr", {}, columns.map((name) => el("th", { text: name })))]),
				el("tbody", {}, rows.map((row) => el("tr", {}, row.map((value) => el("td", { class: "x-mono", text: cell(value) }))))),
			]),
		]);
	}

	function entity(item) {
		if (item.commandStatus) return el("div", { class: `x-test-result ${item.commandStatus.status === "SUCCESS" ? "ok" : "error"}`, text: item.commandStatus.message || item.commandStatus.status });
		if (item.sourceDescription) {
			const source = item.sourceDescription;
			return el("div", {}, [
				el("div", { class: "x-inline k-small" }, [el("strong", { text: source.name }), el("span", { class: "k-muted", text: `${source.type ?? ""} · ${source.topic ?? ""} · ${source.keyFormat ?? ""}/${source.valueFormat ?? ""}` })]),
				table([t("Field"), t("Type")], (source.fields ?? []).map((field) => [field.name, `${field.schema?.type ?? ""}${field.type === "KEY" ? " (key)" : ""}`])),
			]);
		}
		const list = listOf(item);
		if (list) {
			const columns = [...new Set(list.rows.flatMap((row) => Object.keys(row)))];
			return table(columns, list.rows.map((row) => columns.map((column) => row[column])));
		}
		return el("pre", { class: "x-pre kf-value", text: JSON.stringify(item, null, 2) });
	}

	function output() {
		if (running) return el("div", { class: "x-empty-small" }, [el("span", { class: "k-spinner" })]);
		if (!result) return null;
		if (result.kind === "text") return el("pre", { class: "x-pre kf-value kf-ksql-print", text: result.text });
		if (result.kind === "rows")
			return el("div", { class: "kf-ksql-rows" }, [
				el("div", { class: "x-inline k-small k-muted" }, [
					el("span", { text: t("{0} rows", result.rows.length) }),
					result.limited ? el("span", { text: t("(LIMIT {0} was added: a push query runs until it is stopped)", result.limited) }) : null,
					result.message ? el("span", { text: result.message }) : null,
					el("span", { class: "k-spacer" }),
					iconButton("copy", t("Copy as JSON"), () => copyText(JSON.stringify(result.rows.map((row) => Object.fromEntries(result.columns.map((name, index) => [name, row[index]]))), null, 2))),
				]),
				table(result.columns, result.rows),
			]);
		return el("div", { class: "kf-ksql-entities" }, result.entities.map(entity));
	}

	function render() {
		if (held(render)) return;
		if (!target) return;
		const input = el("textarea", {
			class: "k-textarea k-mono kf-ksql-input",
			rows: 5,
			spellcheck: "false",
			"aria-label": t("Statement"),
			oninput: (event) => (statement = event.target.value),
			onkeydown: (event) => {
				if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
					event.preventDefault();
					void execute(event.target.value);
				}
			},
		});
		input.value = statement;
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar" }, [
				icon("terminal"),
				el("span", { class: "x-title", text: t("ksqlDB") }),
				info ? el("span", { class: "k-small k-muted", text: t("version {0}", info.version) }) : null,
				readOnly ? el("span", { class: "k-badge warn", title: t("Only SELECT, SHOW, LIST, DESCRIBE, EXPLAIN and PRINT run."), text: t("read-only") }) : null,
				el("span", { class: "k-spacer" }),
				iconButton("refresh", t("Refresh"), () => Promise.all([loadInfo(), loadLists()])),
			]),
			el("div", { class: "kf-ksql" }, [
				side(),
				el("div", { class: "kf-ksql-main" }, [
					input,
					el("div", { class: "x-inline" }, [
						button(t("Run"), () => execute(), "primary small", "play", { title: "Ctrl+Enter" }),
						el("label", { class: "k-check k-small" }, [el("input", { type: "checkbox", checked: earliest, onchange: (event) => (earliest = event.target.checked) }), el("span", { text: t("Read from the beginning") })]),
						history.length > 0
							? el(
									"select",
									{ class: "k-select", "aria-label": t("History"), onchange: (event) => event.target.value && put(event.target.value) },
									[el("option", { value: "", text: t("History") }), ...history.map((each) => el("option", { value: each, text: each.length > 80 ? `${each.slice(0, 80)}…` : each }))],
								)
							: null,
						el("span", { class: "k-spacer" }),
						el("span", { class: "k-small k-muted", text: "Ctrl+Enter" }),
					]),
					error ? el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("span", { text: error })]) : null,
					output(),
				]),
			]),
		);
	}
}
