import { copyText, el, held, icon, mount } from "./dom.js";
import { quoteName, splitStatements, sqlLiteral, statementAt } from "./sql.js";

const ROW_LIMITS = [100, 500, 1000, 5000];

export function startConsole(kalem, t, app) {
	let id = null;
	let state = { connections: [], sessions: {} };
	let results = [];
	let active = 0;
	let busy = false;
	let notice = "";
	let maxRows = 500;
	let saveTimer = null;
	let lastAt = null;
	let sort = null;
	let historyOpen = false;
	let history = [];
	let split = 0.42;

	const connection = () => state.connections.find((each) => each.id === id) ?? null;
	const session = () => state.sessions[id] ?? null;

	const button = (text, onclick, kind = "", iconName = null, extra = {}) =>
		el("button", { class: `k-button ${kind}`.trim(), type: "button", onclick, ...extra }, [
			iconName ? icon(iconName) : null,
			text ? el("span", { text }) : null,
		]);
	const iconButton = (iconName, title, onclick, extra = {}) =>
		el("button", { class: "k-button small ghost icon", type: "button", title, "aria-label": title, onclick, ...extra }, [icon(iconName)]);

	const editor = el("textarea", {
		class: "dc-sql k-mono",
		spellcheck: "false",
		"aria-label": t("SQL"),
		placeholder: t("SELECT * FROM …   (Ctrl+Enter runs the statement at the cursor, Ctrl+Shift+Enter all of them)"),
		oninput: () => scheduleSave(),
		onpointerdown: () => unmark(),
		onkeydown: (event) => {
			unmark();
			const mod = event.ctrlKey || event.metaKey;
			if (mod && event.key === "Enter") {
				event.preventDefault();
				void (event.shiftKey ? runAll() : runCurrent());
			} else if (event.key === "Tab" && !event.shiftKey && !mod) {
				event.preventDefault();
				editor.setRangeText("  ", editor.selectionStart, editor.selectionEnd, "end");
				scheduleSave();
			}
		},
	});

	const scheduleSave = () => {
		clearTimeout(saveTimer);
		saveTimer = setTimeout(() => void kalem.call("saveConsole", { id, text: editor.value }), 500);
	};

	// --- Running ----------------------------------------------------------------------------

	async function ensurePassword() {
		const current = connection();
		if (!current || session() || current.hasPassword) return true;
		notice = "";
		askPassword = true;
		render();
		app.querySelector(".dc-password")?.focus();
		return false;
	}
	let askPassword = false;

	async function execute(statements) {
		if (busy || statements.length === 0) return;
		if (!(await ensurePassword())) return;
		busy = true;
		notice = "";
		results = [];
		active = 0;
		sort = null;
		render();
		for (const statement of statements) {
			const started = Date.now();
			try {
				const reply = await kalem.call("query", { id, sql: statement.text, maxRows });
				const parts = reply.results.length === 0 ? [{ updateCount: 0 }] : reply.results;
				parts.forEach((part, index) =>
					results.push({ sql: statement.text, ...part, uncommitted: !part.columns && session()?.autoCommit === false, ms: reply.ms, warnings: index === 0 ? reply.warnings : [] }),
				);
			} catch (error) {
				results.push({ sql: statement.text, error: error.message, ms: Date.now() - started });
				active = results.length - 1;
				break;
			}
			active = Math.max(0, results.findIndex((each) => each.columns) === -1 ? results.length - 1 : results.findIndex((each) => each.columns));
			renderResults();
		}
		busy = false;
		render();
	}

	/** The statement that was run is selected for a moment; what is typed meanwhile does not replace it. */
	let marked = null;
	const unmark = () => {
		if (!marked) return;
		clearTimeout(marked.timer);
		if (editor.selectionStart === marked.start && editor.selectionEnd === marked.end) editor.setSelectionRange(marked.end, marked.end);
		marked = null;
	};

	const runCurrent = () => {
		unmark();
		const statement = statementAt(editor.value, editor.selectionStart, editor.selectionEnd);
		if (statement && editor.selectionEnd === editor.selectionStart) {
			editor.setSelectionRange(statement.start, statement.end);
			marked = { start: statement.start, end: statement.end, timer: setTimeout(unmark, 400) };
		}
		return execute(statement ? [statement] : []);
	};
	const runAll = () => execute(splitStatements(editor.value));

	// --- Values -----------------------------------------------------------------------------

	const isNumber = (value) => typeof value === "number" || (value !== null && typeof value === "object" && "n" in value);
	const plain = (value) => {
		if (value === null || value === undefined) return null;
		if (typeof value === "object" && "n" in value) return value.n;
		if (typeof value === "object" && "hex" in value) return `0x${value.hex}${value.bytes > 64 ? "…" : ""}`;
		return String(value);
	};
	const jsonValue = (value) => {
		if (value === null || value === undefined) return null;
		if (typeof value === "object" && "n" in value) {
			const number = Number(value.n);
			return Number.isFinite(number) && String(number) === value.n.replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1") ? number : value.n;
		}
		if (typeof value === "object" && "hex" in value) return `0x${value.hex}`;
		return value;
	};

	function sortedRows(result) {
		if (!sort || sort.result !== result) return result.rows;
		const { column, direction } = sort;
		const compare = (a, b) => {
			const x = a[column];
			const y = b[column];
			if (x === null) return 1;
			if (y === null) return -1;
			if (isNumber(x) && isNumber(y)) return (Number(plain(x)) - Number(plain(y))) * direction;
			return String(plain(x)).localeCompare(String(plain(y)), kalem.language, { numeric: true }) * direction;
		};
		return [...result.rows].sort(compare);
	}

	function exportAs(result, format) {
		const columns = result.columns.map((column) => column.name);
		const rows = sortedRows(result);
		const csvCell = (value, sep) => {
			const text = plain(value) ?? "";
			return new RegExp(`["\\n\\r${sep}]`).test(text) ? `"${text.replaceAll('"', '""')}"` : text;
		};
		if (format === "csv" || format === "tsv") {
			const sep = format === "csv" ? "," : "\t";
			return [columns.map((name) => csvCell(name, sep)).join(sep), ...rows.map((row) => row.map((value) => csvCell(value, sep)).join(sep))].join("\n");
		}
		if (format === "json")
			return JSON.stringify(rows.map((row) => Object.fromEntries(columns.map((name, index) => [name, jsonValue(row[index])]))), null, 2);
		if (format === "markdown") {
			const cell = (value) => (plain(value) ?? "NULL").replaceAll("|", "\\|").replace(/\r?\n/g, " ");
			return [
				`| ${columns.map(cell).join(" | ")} |`,
				`| ${result.columns.map((column, index) => (rows.some((row) => isNumber(row[index])) ? "---:" : "---")).join(" | ")} |`,
				...rows.map((row) => `| ${row.map(cell).join(" | ")} |`),
			].join("\n");
		}
		const table = result.columns.find((column) => column.table)?.table || "table_name";
		const quote = session()?.info?.quote ?? '"';
		return rows
			.map((row) => `INSERT INTO ${quoteName(table, quote)} (${columns.map((name) => quoteName(name, quote)).join(", ")}) VALUES (${row.map(sqlLiteral).join(", ")});`)
			.join("\n");
	}

	async function copy(text, label) {
		if (!copyText(text)) {
			notice = t("Could not copy.");
			render();
			return;
		}
		const status = app.querySelector(".dc-copied");
		if (status) {
			status.textContent = t("{0} copied", label);
			status.hidden = false;
			setTimeout(() => {
				status.hidden = true;
			}, 1600);
		}
	}

	function showValue(value, column) {
		const text = plain(value);
		const pretty = (() => {
			if (text === null) return "NULL";
			try {
				const parsed = JSON.parse(text);
				if (typeof parsed === "object" && parsed !== null) return JSON.stringify(parsed, null, 2);
			} catch {}
			return text;
		})();
		const close = () => overlay.remove();
		const overlay = el("div", { class: "dc-overlay", onclick: (event) => event.target === overlay && close() }, [
			el("div", { class: "k-card dc-value", role: "dialog", "aria-label": column.name }, [
				el("div", { class: "k-row" }, [
					el("strong", { class: "k-grow", text: `${column.name} · ${column.type ?? ""}` }),
					iconButton("copy", t("Copy"), () => void copy(text ?? "", column.name)),
					iconButton("close", t("Close"), close),
				]),
				el("pre", { class: "k-code wrap dc-value-text", text: pretty }),
			]),
		]);
		overlay.addEventListener("keydown", (event) => event.key === "Escape" && close());
		app.append(overlay);
		overlay.querySelector("button")?.focus();
	}

	// --- Drawing ----------------------------------------------------------------------------

	function cell(value, column) {
		if (value === null || value === undefined) return el("td", { class: "dc-null", text: "NULL" });
		const text = plain(value);
		return el("td", {
			class: isNumber(value) ? "dc-number" : typeof value === "object" ? "dc-binary" : "",
			title: text.length > 60 ? text.slice(0, 2000) : null,
			text: text.length > 300 ? `${text.slice(0, 300)}…` : text,
			ondblclick: () => showValue(value, column),
		});
	}

	function resultTable(result) {
		const rows = sortedRows(result);
		return el("div", { class: "dc-table-wrap k-scroll" }, [
			el("table", { class: "k-table dc-table" }, [
				el("thead", {}, [
					el("tr", {}, [
						el("th", { class: "dc-rownum", text: "#" }),
						...result.columns.map((column, index) =>
							el("th", {
								title: `${column.type ?? ""}${column.table ? ` · ${column.table}` : ""}`,
								"aria-sort": sort?.result === result && sort.column === index ? (sort.direction > 0 ? "ascending" : "descending") : null,
								onclick: () => {
									sort = sort?.result === result && sort.column === index ? (sort.direction > 0 ? { result, column: index, direction: -1 } : null) : { result, column: index, direction: 1 };
									renderResults();
								},
							}, [el("span", { text: column.name }), el("span", { class: "dc-coltype", text: column.type ?? "" })]),
						),
					]),
				]),
				el("tbody", {}, rows.map((row, index) => el("tr", {}, [el("td", { class: "dc-rownum", text: String(index + 1) }), ...row.map((value, at) => cell(value, result.columns[at]))]))),
			]),
		]);
	}

	function resultBody(result) {
		if (!result) return el("div", { class: "k-empty" }, [el("span", { text: busy ? t("Running…") : t("Run a statement to see its result here.") })]);
		if (result.error)
			return el("div", { class: "dc-error-wrap k-scroll" }, [
				el("div", { class: "k-notice error dc-error", role: "alert" }, [el("pre", { text: result.error })]),
				el("pre", { class: "k-code wrap k-muted", text: result.sql }),
			]);
		if (!result.columns)
			return el("div", { class: "dc-update k-scroll" }, [
				el("div", { class: "dc-update-line" }, [
					el("strong", { text: t("{0} rows affected", result.updateCount) }),
					el("span", { class: "k-muted k-small", text: `${result.ms} ms` }),
					...(result.uncommitted
						? [
								el("span", { class: "k-badge warn", text: t("Not committed yet") }),
								button(t("Commit"), () => void transaction("commit"), "small", "commit", { "aria-label": t("Commit these changes") }),
								button(t("Rollback"), () => void transaction("rollback"), "small ghost", "undo", { "aria-label": t("Roll these changes back") }),
							]
						: []),
				]),
				el("pre", { class: "k-code wrap k-muted", text: result.sql.slice(0, 600) }),
			]);
		return resultTable(result);
	}

	function resultHead(result) {
		if (!result || result.error || (!result.columns && !result.warnings?.length)) return null;
		return el("div", { class: "dc-result-head" }, [
			el("span", { class: "k-muted k-small dc-count" }, [
				...(result.columns ? [t(result.truncated ? "First {0} rows" : "{0} rows", result.rows.length), ` · ${result.ms} ms`] : []),
			]),
			result.warnings?.length ? el("span", { class: "k-badge warn", title: result.warnings.join("\n"), text: t("{0} warnings", result.warnings.length) }) : null,
			el("span", { class: "dc-copied k-badge ok", hidden: true }),
			el("span", { class: "k-spacer" }),
			...(result.columns
				? [
						el("span", { class: "k-muted k-small", text: t("Copy as") }),
						...[["csv", "CSV"], ["tsv", "TSV"], ["json", "JSON"], ["markdown", "Markdown"], ["insert", "INSERT"]].map(([format, label]) =>
							button(label, () => void copy(exportAs(result, format), label), "small ghost dc-export", null, { "data-format": format }),
						),
					]
				: []),
		]);
	}

	function renderResults() {
		if (held(renderResults)) return;
		const target = app.querySelector(".dc-results");
		if (!target) return;
		const result = results[active];
		const parts = [
			results.length > 1
				? el("div", { class: "k-tabs dc-tabs", role: "tablist" }, results.map((each, index) =>
						el("button", {
							class: "k-tab",
							type: "button",
							role: "tab",
							"aria-selected": String(index === active),
							title: each.sql,
							onclick: () => {
								active = index;
								renderResults();
							},
						}, [
							each.error ? icon("alert") : null,
							el("span", { text: each.columns ? t("Result {0}", index + 1) : each.error ? t("Error") : t("{0} rows affected", each.updateCount) }),
						]),
					))
				: null,
			resultHead(result),
			resultBody(result),
		];
		mount(target, ...parts);
	}

	function historyPanel() {
		if (!historyOpen) return null;
		return el("div", { class: "dc-history k-card" }, [
			el("div", { class: "k-row" }, [
				el("strong", { class: "k-grow", text: t("History") }),
				iconButton("close", t("Close"), () => {
					historyOpen = false;
					render();
				}),
			]),
			history.length === 0
				? el("p", { class: "k-muted", text: t("Nothing has run yet.") })
				: el("div", { class: "k-list k-scroll dc-history-list" }, history.map((item) =>
						el("button", {
							type: "button",
							class: "k-list-item dc-history-item",
							title: t("Put it in the console"),
							onclick: () => {
								const text = editor.value.trimEnd();
								editor.value = `${text}${text ? "\n\n" : ""}${item.sql.trim().replace(/;?$/, ";")}\n`;
								editor.focus();
								editor.setSelectionRange(editor.value.length, editor.value.length);
								scheduleSave();
								historyOpen = false;
								render();
							},
						}, [
							el("span", { class: `k-dot ${item.ok ? "ok" : "error"}` }),
							el("code", { class: "k-grow dc-history-sql", text: item.sql.replace(/\s+/g, " ").slice(0, 200) }),
							el("span", { class: "k-muted k-small", text: new Date(item.at).toLocaleString(kalem.language, { dateStyle: "short", timeStyle: "short" }) }),
						]),
					)),
		]);
	}

	function render() {
		if (held(render)) return;
		const current = connection();
		const live = session();
		const scrollTop = editor.scrollTop;
		if (!current) {
			mount(app, el("div", { class: "k-empty" }, [el("span", { text: t("This connection is not there any more.") })]));
			return;
		}
		const manual = live ? live.autoCommit === false : current.autoCommit === false;
		const toolbar = el("div", { class: "k-toolbar dc-toolbar" }, [
			busy
				? button(t("Stop"), () => void kalem.call("cancel", id), "stop small", "stop")
				: button(t("Run"), () => void runCurrent(), "go small", "play", { title: t("Run the statement at the cursor (Ctrl+Enter)") }),
			button(t("Run all"), () => void runAll(), "small ghost", "runAll", { disabled: busy, title: t("Run every statement (Ctrl+Shift+Enter)") }),
			el("span", { class: "dc-sep" }),
			el("span", { class: "dc-conn", title: current.effectiveUrl }, [
				el("span", { class: `k-dot ${live ? "ok" : ""}` }),
				el("span", { text: live ? `${live.info.product} ${String(live.info.version).split(/[\s(]/)[0]}` : t("Not connected") }),
				current.readOnly ? el("span", { class: "k-badge info", text: t("Read-only") }) : null,
			]),
			el("span", { class: "k-spacer" }),
			el("div", { class: "k-segmented dc-tx", title: t("Transactions") }, [
				el("button", { type: "button", "aria-pressed": String(!manual), onclick: () => void transaction("autoCommit"), text: t("Auto-commit") }),
				el("button", { type: "button", "aria-pressed": String(manual), onclick: () => void transaction("manual"), text: t("Manual") }),
			]),
			manual ? button(t("Commit"), () => void transaction("commit"), "small", "commit", { disabled: busy, "data-pending": String(Boolean(live?.pending)) }) : null,
			manual ? button(t("Rollback"), () => void transaction("rollback"), "small ghost", "undo", { disabled: busy }) : null,
			el("select", {
				class: "k-select dc-limit",
				"aria-label": t("Rows at most"),
				title: t("Rows at most"),
				onchange: (event) => {
					maxRows = Number(event.target.value);
				},
			}, ROW_LIMITS.map((limit) => el("option", { value: String(limit), selected: limit === maxRows, text: t("{0} rows", limit) }))),
			iconButton("history", t("History"), async () => {
				historyOpen = !historyOpen;
				if (historyOpen) history = await kalem.call("history", id);
				render();
			}, { "aria-pressed": String(historyOpen) }),
		]);
		const password = askPassword
			? el("form", {
					class: "dc-ask",
					onsubmit: async (event) => {
						event.preventDefault();
						const value = app.querySelector(".dc-password").value;
						try {
							await kalem.call("connect", { id, password: value });
							askPassword = false;
							notice = "";
							await runCurrent();
						} catch (error) {
							notice = error.message;
							render();
						}
					},
				}, [
					el("span", { text: t("Password of {0} for {1}", current.user, current.name) }),
					el("input", { class: "k-input dc-password", type: "password", "aria-label": t("Password") }),
					button(t("Connect"), null, "small primary", null, { type: "submit" }),
				])
			: null;
		const results = el("section", { class: "dc-results" });
		const handle = el("div", {
			class: "dc-handle",
			role: "separator",
			"aria-orientation": "horizontal",
			onpointerdown: (event) => {
				const body = app.querySelector(".dc-body");
				const box = body.getBoundingClientRect();
				handle.setPointerCapture(event.pointerId);
				const move = (next) => {
					split = Math.min(0.85, Math.max(0.12, (next.clientY - box.top) / box.height));
					body.style.gridTemplateRows = `${split * 100}% 6px minmax(0, 1fr)`;
				};
				handle.addEventListener("pointermove", move);
				handle.addEventListener("pointerup", () => handle.removeEventListener("pointermove", move), { once: true });
			},
		});
		mount(app,
			...[
				toolbar,
				password,
				notice ? el("div", { class: "k-notice error dc-notice", role: "alert", text: notice }) : null,
				el("div", { class: "dc-body k-grow", style: `grid-template-rows: ${split * 100}% 6px minmax(0, 1fr)` }, [
					el("div", { class: "dc-editor" }, [editor, historyPanel()].filter(Boolean)),
					handle,
					results,
				]),
			].filter(Boolean),
		);
		editor.scrollTop = scrollTop;
		renderResults();
	}

	async function transaction(action) {
		try {
			notice = "";
			const next = await kalem.call("transaction", { id, action });
			state.sessions[id] = next;
			for (const result of results) result.uncommitted = false;
		} catch (error) {
			notice = error.message;
		}
		render();
	}

	kalem.onMessage((message) => {
		if (message.type === "state") {
			state = { ...state, ...message };
			if (!busy) render();
		}
	});

	kalem.onEditorData(async (data) => {
		const first = id === null;
		id = data.connection;
		if (first) {
			state = await kalem.call("state");
			editor.value = await kalem.call("loadConsole", id);
			render();
		}
		if (data.at === lastAt) return;
		lastAt = data.at;
		if (data.sql) {
			const text = editor.value.trimEnd();
			const added = `${data.sql.trim().replace(/;?$/, ";")}`;
			editor.value = `${text}${text ? "\n\n" : ""}${added}\n`;
			const start = editor.value.length - added.length - 1;
			editor.setSelectionRange(start, start + added.length);
			scheduleSave();
			if (data.run) await execute([{ text: data.sql, start, end: start + added.length }]);
			editor.setSelectionRange(editor.value.length, editor.value.length);
		}
		editor.focus();
	});

	app.classList.add("dc");
}
