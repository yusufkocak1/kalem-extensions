import { button, confirmButton, copyText, el, held, icon, iconButton, mount, prettyJson } from "./dom.js";

const LEVELS = ["BACKWARD", "BACKWARD_TRANSITIVE", "FORWARD", "FORWARD_TRANSITIVE", "FULL", "FULL_TRANSITIVE", "NONE"];
const TYPES = ["AVRO", "JSON", "PROTOBUF"];

const TEMPLATES = {
	AVRO: '{\n  "type": "record",\n  "name": "Example",\n  "namespace": "com.example",\n  "fields": [\n    { "name": "id", "type": "string" }\n  ]\n}',
	JSON: '{\n  "$schema": "http://json-schema.org/draft-07/schema#",\n  "type": "object",\n  "properties": {\n    "id": { "type": "string" }\n  },\n  "required": ["id"]\n}',
	PROTOBUF: 'syntax = "proto3";\npackage com.example;\n\nmessage Example {\n  string id = 1;\n}',
};

const pretty = (schema) => prettyJson(schema) ?? schema;

/** A Schema Registry's tab: its subjects, their versions and schemas; registering, checking and deleting. */
export function startRegistry(kalem, t, app) {
	let target = null;
	let readOnly = false;
	let global = null;
	let subjects = null;
	let selected = null;
	let detail = null;
	let shownVersion = null;
	let pane = "latest";
	let filter = "";
	let error = "";
	let status = "";
	let loading = false;
	let writing = null;

	const call = (op, ...args) => kalem.call("registry", { id: target.id, op, args });

	kalem.onEditorData(async (data) => {
		target = data;
		readOnly = await kalem.call("readOnly", { id: data.id });
		await load();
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

	async function attempt(run) {
		try {
			await run();
		} catch (failure) {
			error = failure.message;
			render();
		}
	}

	let pending = null;
	const load = () =>
		(pending ??= reload().finally(() => {
			pending = null;
		}));

	async function reload() {
		loading = true;
		error = "";
		render();
		await attempt(async () => {
			[global, subjects] = await Promise.all([call("info"), call("subjects")]);
			if (selected && !subjects.some((each) => each.subject === selected)) {
				selected = null;
				detail = null;
			}
			if (selected) await open(selected, true);
		});
		loading = false;
		render();
	}

	async function open(subject, quiet = false) {
		selected = subject;
		if (!quiet) {
			detail = null;
			shownVersion = null;
			render();
		}
		await attempt(async () => {
			const found = await call("subject", subject);
			if (selected !== subject) return;
			detail = found;
			shownVersion = detail.latest;
			render();
		});
	}

	let wanted = null;
	async function showVersion(version) {
		await attempt(async () => {
			const subject = selected;
			const mine = (wanted = {});
			const found = await call("version", subject, String(version));
			if (selected !== subject || mine !== wanted) return;
			shownVersion = found;
			render();
		});
	}

	function writer() {
		const fresh = writing.fresh;
		const input = el("textarea", { class: "k-textarea k-mono kf-schema-input", rows: 14, spellcheck: "false", "aria-label": t("Schema"), oninput: (event) => (writing.schema = event.target.value) });
		input.value = writing.schema;
		const run = (check) =>
			attempt(async () => {
				const subject = fresh ? writing.subject.trim() : selected;
				if (!subject) throw new Error(t("Give the subject a name, such as orders-value."));
				if (check) {
					const result = await call("check", subject, writing.type, writing.schema);
					writing.result = result.compatible ? { ok: true, text: t("Compatible with the latest version.") } : { ok: false, text: [t("Not compatible:"), ...result.messages].join("\n") };
					render();
					return;
				}
				const registered = await call("register", subject, writing.type, writing.schema);
				writing = null;
				flash(t("Registered as schema {0}", registered.id));
				subjects = await call("subjects");
				await open(subject);
			});
		return el("div", { class: "kf-writer" }, [
			el("div", { class: "kf-controls" }, [
				el("strong", { class: "k-small", text: fresh ? t("New subject") : t("New version of {0}", selected) }),
				fresh ? el("input", { class: "k-input k-mono", "aria-label": t("Subject"), placeholder: t("Subject (topic-value)"), value: writing.subject, oninput: (event) => (writing.subject = event.target.value) }) : null,
				el(
					"select",
					{
						class: "k-select",
						"aria-label": t("Type"),
						disabled: !fresh,
						onchange: (event) => {
							if (writing.schema === TEMPLATES[writing.type]) writing.schema = TEMPLATES[event.target.value];
							writing.type = event.target.value;
							render();
						},
					},
					TYPES.map((type) => el("option", { value: type, text: type, selected: writing.type === type })),
				),
				el("span", { class: "k-spacer" }),
				prettyJson(writing.schema) ? button(t("Format JSON"), () => ((writing.schema = prettyJson(writing.schema)), render()), "small ghost") : null,
				fresh ? null : button(t("Check compatibility"), () => run(true), "small"),
				button(t("Register"), () => run(false), "small primary"),
				button(t("Cancel"), () => ((writing = null), render()), "small ghost"),
			]),
			input,
			writing.result ? el("div", { class: `x-test-result ${writing.result.ok ? "ok" : "error"}`, role: "status", text: writing.result.text }) : null,
		]);
	}

	function table() {
		const needle = filter.trim().toLowerCase();
		const rows = (subjects ?? []).filter((each) => each.subject.toLowerCase().includes(needle));
		return el("div", { class: "x-table-wrap kf-subjects" }, [
			el("table", { class: "x-table" }, [
				el("thead", {}, [el("tr", {}, [t("Subject"), t("Schema id"), t("Type"), t("Latest version"), t("Compatibility")].map((name, index) => el("th", { class: [1, 3].includes(index) ? "num" : "", text: name })))]),
				el(
					"tbody",
					{},
					rows.map((row) =>
						el("tr", { class: "clickable kf-subject", "data-subject": row.subject, "aria-selected": String(selected === row.subject), onclick: () => open(row.subject) }, [
							el("td", { class: "x-mono", text: row.subject }),
							el("td", { class: "num", text: row.id === null ? "-" : String(row.id) }),
							el("td", { text: row.type }),
							el("td", { class: "num", text: row.version === null ? "-" : String(row.version) }),
							el("td", { class: row.compatibility ? "" : "k-muted", text: row.compatibility || global?.compatibility || "" }),
						]),
					),
				),
			]),
			subjects && rows.length === 0 ? el("div", { class: "x-empty-small", text: subjects.length === 0 ? t("No schema is registered yet.") : t("No subject matches the filter.") }) : null,
		]);
	}

	function subjectDetail() {
		if (!selected) return null;
		if (!detail || !shownVersion) return el("div", { class: "kf-detail" }, [el("span", { class: "k-spinner" })]);
		const text = pretty(shownVersion.schema);
		return el("div", { class: "kf-detail kf-schema-detail" }, [
			el("div", { class: "kf-controls kf-schema-bar" }, [
				el("div", { class: "k-segmented", role: "tablist" }, [
					el("button", { type: "button", role: "tab", "aria-selected": String(pane === "latest"), onclick: () => ((pane = "latest"), (shownVersion = detail.latest), render()), text: t("Latest") }),
					el("button", { type: "button", role: "tab", "aria-selected": String(pane === "versions"), onclick: () => ((pane = "versions"), render()), text: t("All versions") }),
				]),
				pane === "versions"
					? el(
							"select",
							{ class: "k-select", "aria-label": t("Version"), onchange: (event) => showVersion(event.target.value) },
							[...detail.versions].reverse().map((version) => el("option", { value: String(version), text: t("Version {0}", version), selected: shownVersion.version === version })),
						)
					: null,
				el("strong", { class: "k-small", text: t("Schema id {0}", shownVersion.id) }),
				el("span", { class: "k-small k-muted", text: t("Version {0}", shownVersion.version) }),
				el("span", { class: "k-badge", text: shownVersion.schemaType }),
				shownVersion.references?.length ? el("span", { class: "k-small k-muted", text: t("References: {0}", shownVersion.references.map((each) => `${each.subject} v${each.version}`).join(", ")) }) : null,
				el("span", { class: "k-spacer" }),
				readOnly
					? el("span", { class: "k-small k-muted", text: t("Compatibility {0}", detail.compatibility || t("{0} (global)", global?.compatibility ?? "")) })
					: el(
							"select",
							{
								class: "k-select",
								"aria-label": t("Compatibility of the subject"),
								onchange: (event) =>
									attempt(async () => {
										if (event.target.value === "") await call("resetCompatibility", selected);
										else await call("setCompatibility", selected, event.target.value);
										subjects = await call("subjects");
										await open(selected, true);
										flash(t("Saved"));
									}),
							},
							[el("option", { value: "", text: t("Global ({0})", global?.compatibility ?? ""), selected: !detail.compatibility }), ...LEVELS.map((level) => el("option", { value: level, text: level, selected: detail.compatibility === level }))],
						),
				iconButton("copy", t("Copy the schema"), () => copyText(text) && flash(t("Copied"))),
				readOnly ? null : button(t("New version"), () => ((writing = { fresh: false, type: shownVersion.schemaType, schema: text, result: null }), render()), "small", "plus"),
				readOnly || pane !== "versions"
					? null
					: confirmButton("eraser", t("Delete this version"), t("Delete version {0}?", shownVersion.version), () =>
							attempt(async () => {
								await call("deleteVersion", selected, String(shownVersion.version));
								subjects = await call("subjects");
								if (subjects.some((each) => each.subject === selected)) await open(selected);
								else {
									selected = null;
									detail = null;
								}
								flash(t("Deleted"));
							}),
						),
				readOnly
					? null
					: confirmButton("trash", t("Delete the subject"), t("Delete the subject?"), () =>
							attempt(async () => {
								await call("deleteSubject", selected, false);
								selected = null;
								detail = null;
								subjects = await call("subjects");
								flash(t("Deleted"));
							}),
						),
				iconButton("close", t("Close"), () => ((selected = null), (detail = null), render())),
			]),
			el("pre", { class: "x-pre kf-value kf-schema-text", text }),
		]);
	}

	function render() {
		if (held(render)) return;
		if (!target) return;
		const focused = document.activeElement?.classList.contains("kf-subject-filter");
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar" }, [
				icon("file"),
				el("span", { class: "x-title", text: t("Schema Registry") }),
				selected ? el("span", { class: "k-small k-muted kf-chosen", text: `— ${selected}` }) : null,
				readOnly ? el("span", { class: "k-badge warn", text: t("read-only") }) : null,
				el("span", { class: "k-spacer" }),
				status ? el("span", { class: "k-badge ok", role: "status", text: status }) : null,
				loading ? el("span", { class: "k-spinner" }) : null,
				global
					? el("label", { class: "k-small k-muted kf-global" }, [
							el("span", { text: t("Default compatibility") }),
							readOnly
								? el("strong", { text: global.compatibility })
								: el(
										"select",
										{
											class: "k-select",
											"aria-label": t("Default compatibility"),
											onchange: (event) =>
												attempt(async () => {
													await call("setCompatibility", "", event.target.value);
													global = await call("info");
													subjects = await call("subjects");
													flash(t("Saved"));
												}),
										},
										LEVELS.map((level) => el("option", { value: level, text: level, selected: global.compatibility === level })),
									),
						])
					: null,
				readOnly ? null : iconButton("plus", t("New subject"), () => ((writing = { fresh: true, subject: "", type: "AVRO", schema: TEMPLATES.AVRO, result: null }), render())),
				iconButton("refresh", t("Refresh"), load),
			]),
			el("div", { class: "kf-controls" }, [
				el("input", {
					class: "k-input kf-subject-filter",
					type: "search",
					placeholder: t("Filter schemas"),
					"aria-label": t("Filter schemas"),
					value: filter,
					oninput: (event) => {
						filter = event.target.value;
						render();
					},
				}),
				subjects ? el("span", { class: "k-small k-muted", text: t("{0} subjects", subjects.length) }) : null,
			]),
			error ? el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("span", { text: error }), iconButton("close", t("Close"), () => ((error = ""), render()))]) : null,
			writing ? writer() : null,
			table(),
			subjectDetail(),
		);
		if (focused) {
			const again = app.querySelector(".kf-subject-filter");
			again?.focus();
			again?.setSelectionRange(again.value.length, again.value.length);
		}
	}
}
