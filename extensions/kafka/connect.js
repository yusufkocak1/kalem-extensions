import { button, confirmButton, copyText, el, held, icon, iconButton, mount, prettyJson } from "./dom.js";

const stateBadge = (state) => `k-badge ${state === "RUNNING" ? "ok" : state === "FAILED" ? "error" : state === "PAUSED" || state === "STOPPED" ? "warn" : ""}`;

/** A Kafka Connect cluster's tab: its connectors with their state and tasks; creating, changing, pausing, restarting. */
export function startConnect(kalem, t, app) {
	let target = null;
	let readOnly = false;
	let info = null;
	let connectors = null;
	let plugins = null;
	let selected = null;
	let detail = null;
	let config = "";
	let creating = null;
	let filter = "";
	let error = "";
	let status = "";
	let loading = false;
	let problems = [];

	const call = (op, ...args) => kalem.call("connectApi", { id: target.id, op, args });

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
			return true;
		} catch (failure) {
			error = failure.message;
			render();
			return false;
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
			[info, connectors] = await Promise.all([call("info"), call("connectors")]);
			if (selected) await open(selected, true);
		});
		loading = false;
		render();
	}

	async function open(name, quiet = false) {
		selected = name;
		problems = [];
		if (!quiet) {
			detail = null;
			render();
		}
		await attempt(async () => {
			const found = await call("connector", name);
			if (selected !== name) return;
			detail = found;
			config = JSON.stringify(detail.config, null, 2);
			render();
		});
	}

	const parsed = (text) => {
		try {
			const value = JSON.parse(text);
			if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(t("The config should be a JSON object."));
			return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, typeof each === "string" ? each : JSON.stringify(each)]));
		} catch (failure) {
			throw new Error(t("The config is not JSON: {0}", failure.message));
		}
	};

	const act = (label, run) =>
		attempt(async () => {
			await run();
			flash(label);
			connectors = await call("connectors");
			if (selected) await open(selected, true);
		});

	async function validate(text) {
		await attempt(async () => {
			problems = await call("validate", parsed(text));
			if (problems.length === 0) flash(t("The config is valid."));
			render();
		});
	}

	function creator() {
		const area = el("textarea", { class: "k-textarea k-mono kf-schema-input", rows: 12, spellcheck: "false", "aria-label": t("Config"), oninput: (event) => (creating.config = event.target.value) });
		area.value = creating.config;
		return el("div", { class: "kf-writer" }, [
			el("div", { class: "kf-controls" }, [
				el("strong", { class: "k-small", text: t("New connector") }),
				el("input", { class: "k-input k-mono", "aria-label": t("Connector name"), placeholder: t("Connector name"), value: creating.name, oninput: (event) => (creating.name = event.target.value) }),
				el(
					"select",
					{
						class: "k-select",
						"aria-label": t("Plugin"),
						onchange: (event) => {
							const plugin = (plugins ?? []).find((each) => each.class === event.target.value);
							if (!plugin) return;
							const current = (() => {
								try {
									return JSON.parse(creating.config);
								} catch {
									return {};
								}
							})();
							creating.config = JSON.stringify({ ...current, "connector.class": plugin.class, "tasks.max": current["tasks.max"] ?? "1" }, null, 2);
							render();
						},
					},
					[el("option", { value: "", text: t("Plugin…") }), ...(plugins ?? []).map((plugin) => el("option", { value: plugin.class, text: `${plugin.class.slice(plugin.class.lastIndexOf(".") + 1)} (${plugin.type}${plugin.version ? ` ${plugin.version}` : ""})` }))],
				),
				el("span", { class: "k-spacer" }),
				button(t("Validate"), () => validate(creating.config), "small"),
				button(t("Create"), () =>
					attempt(async () => {
						if (!creating.name.trim()) throw new Error(t("Give the connector a name."));
						const name = creating.name.trim();
						await call("create", name, parsed(creating.config));
						creating = null;
						connectors = await call("connectors");
						flash(t("Created"));
						await open(name);
					}), "small primary"),
				button(t("Cancel"), () => ((creating = null), (problems = []), render()), "small ghost"),
			]),
			area,
		]);
	}

	function table() {
		const needle = filter.trim().toLowerCase();
		const rows = (connectors ?? []).filter((each) => `${each.name} ${each.className}`.toLowerCase().includes(needle));
		return el("div", { class: "x-table-wrap kf-connectors" }, [
			el("table", { class: "x-table" }, [
				el("thead", {}, [el("tr", {}, [t("Connector"), t("Type"), t("State"), t("Tasks"), t("Class"), t("Worker")].map((name) => el("th", { text: name })))]),
				el(
					"tbody",
					{},
					rows.map((row) =>
						el("tr", { class: "clickable kf-connector", "data-connector": row.name, "aria-selected": String(selected === row.name), onclick: () => open(row.name) }, [
							el("td", { class: "x-mono", text: row.name }),
							el("td", { text: row.type }),
							el("td", {}, [el("span", { class: stateBadge(row.state), text: row.state.toLowerCase() })]),
							el("td", { class: `num${row.failed > 0 ? " kf-lag" : ""}`, text: t("{0}/{1} running", row.running, row.tasks) }),
							el("td", { class: "x-mono k-muted", title: row.className, text: row.className.slice(row.className.lastIndexOf(".") + 1) }),
							el("td", { class: "k-muted", text: row.worker }),
						]),
					),
				),
			]),
			connectors && rows.length === 0 ? el("div", { class: "x-empty-small", text: connectors.length === 0 ? t("No connector yet.") : t("No connector matches the filter.") }) : null,
		]);
	}

	function connectorDetail() {
		if (!selected) return null;
		if (!detail) return el("div", { class: "kf-detail" }, [el("span", { class: "k-spinner" })]);
		const area = el("textarea", { class: "k-textarea k-mono kf-schema-input", rows: 10, spellcheck: "false", "aria-label": t("Config"), readonly: readOnly, oninput: (event) => (config = event.target.value) });
		area.value = config;
		const paused = detail.state === "PAUSED" || detail.state === "STOPPED";
		return el("div", { class: "kf-detail kf-connector-detail" }, [
			el("div", { class: "x-inline" }, [
				el("strong", { text: detail.name }),
				el("span", { class: stateBadge(detail.state), text: detail.state.toLowerCase() }),
				el("span", { class: "k-small k-muted", text: `${detail.type} · ${detail.className}` }),
				el("span", { class: "k-spacer" }),
				readOnly
					? null
					: [
							paused ? button(t("Resume"), () => act(t("Resumed"), () => call("resume", selected)), "small", "play") : button(t("Pause"), () => act(t("Paused"), () => call("pause", selected)), "small", "pause"),
							button(t("Restart"), () => act(t("Restarted"), () => call("restart", selected)), "small", "refresh"),
							confirmButton("trash", t("Delete the connector"), t("Delete the connector?"), () =>
								attempt(async () => {
									await call("remove", selected);
									selected = null;
									detail = null;
									connectors = await call("connectors");
									flash(t("Deleted"));
								}),
							),
						],
				iconButton("close", t("Close"), () => ((selected = null), (detail = null), render())),
			]),
			detail.status.connector?.trace ? el("pre", { class: "x-pre kf-trace", text: detail.status.connector.trace }) : null,
			el("table", { class: "x-table kf-tasks" }, [
				el("thead", {}, [el("tr", {}, [t("Task"), t("State"), t("Worker"), ""].map((name, index) => el("th", { class: [0].includes(index) ? "num" : "", text: name })))]),
				el(
					"tbody",
					{},
					detail.status.tasks.flatMap((task) => [
						el("tr", {}, [
							el("td", { class: "num", text: String(task.id) }),
							el("td", {}, [el("span", { class: stateBadge(task.state), text: task.state.toLowerCase() })]),
							el("td", { class: "k-muted", text: task.worker_id }),
							el("td", {}, [readOnly ? null : iconButton("refresh", t("Restart task {0}", task.id), () => act(t("Restarted"), () => call("restartTask", selected, task.id)))]),
						]),
						task.trace ? el("tr", {}, [el("td", { colspan: "4" }, [el("pre", { class: "x-pre kf-trace", text: task.trace })])]) : null,
					]),
				),
			]),
			detail.topics ? el("div", { class: "k-small" }, [el("span", { class: "k-muted", text: `${t("Topics")}: ` }), el("span", { class: "x-mono", text: detail.topics.join(", ") || "-" })]) : null,
			el("div", { class: "x-inline" }, [
				el("strong", { class: "k-small", text: t("Config") }),
				el("span", { class: "k-spacer" }),
				iconButton("copy", t("Copy the config"), () => copyText(config) && flash(t("Copied"))),
				prettyJson(config) && prettyJson(config) !== config ? button(t("Format JSON"), () => ((config = prettyJson(config)), render()), "small ghost") : null,
				readOnly ? null : button(t("Validate"), () => validate(config), "small"),
				readOnly
					? null
					: button(t("Save the config"), () =>
							act(t("Saved"), async () => {
								const given = parsed(config);
								await call("update", selected, given);
							}), "small primary"),
			]),
			area,
		]);
	}

	function render() {
		if (held(render)) return;
		if (!target) return;
		const focused = document.activeElement?.classList.contains("kf-connector-filter");
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar" }, [
				icon("plug"),
				el("span", { class: "x-title", text: t("Kafka Connect") }),
				info ? el("span", { class: "k-small k-muted", text: t("version {0}", info.version) }) : null,
				readOnly ? el("span", { class: "k-badge warn", text: t("read-only") }) : null,
				el("span", { class: "k-spacer" }),
				status ? el("span", { class: "k-badge ok", role: "status", text: status }) : null,
				loading ? el("span", { class: "k-spinner" }) : null,
				readOnly
					? null
					: iconButton("plus", t("New connector"), () =>
							attempt(async () => {
								creating = { name: "", config: '{\n  "connector.class": "",\n  "tasks.max": "1"\n}' };
								problems = [];
								render();
								plugins ??= await call("plugins");
								render();
							}),
						),
				iconButton("refresh", t("Refresh"), load),
			]),
			el("div", { class: "kf-controls" }, [
				el("input", {
					class: "k-input kf-connector-filter",
					type: "search",
					placeholder: t("Filter connectors"),
					"aria-label": t("Filter connectors"),
					value: filter,
					oninput: (event) => {
						filter = event.target.value;
						render();
					},
				}),
				connectors
					? el("span", {
							class: "k-small k-muted",
							text: t("{0} connectors, {1} running, {2} failed", connectors.length, connectors.filter((each) => each.state === "RUNNING").length, connectors.filter((each) => each.state === "FAILED" || each.failed > 0).length),
						})
					: null,
			]),
			error ? el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("span", { text: error }), iconButton("close", t("Close"), () => ((error = ""), render()))]) : null,
			problems.length > 0 ? el("div", { class: "k-notice error x-notice kf-problems", role: "alert" }, [icon("alert"), el("span", { text: problems.join("\n") }), iconButton("close", t("Close"), () => ((problems = []), render()))]) : null,
			creating ? creator() : null,
			table(),
			connectorDetail(),
		);
		if (focused) {
			const again = app.querySelector(".kf-connector-filter");
			again?.focus();
			again?.setSelectionRange(again.value.length, again.value.length);
		}
	}
}
