import { askButton } from "./ask.js";
import { button, bytes, confirmButton, copyText, el, held, icon, iconButton, mount, prettyJson, when } from "./dom.js";

const shown = (value) => {
	if (value === null || value === undefined) return null;
	if (typeof value === "string") return value;
	if (value.decoded !== undefined) return value.decoded;
	if (value.schemaId !== undefined) return `⟨schema ${value.schemaId}⟩ ${value.base64}`;
	if (value.base64 !== undefined) return `⟨base64⟩ ${value.base64}`;
	return value.text;
};

/** A topic's tab: its messages, partitions and settings; sending a message. */
export function startTopic(kalem, t, app) {
	let target = null;
	let readOnly = false;
	let tab = "messages";
	let info = null;
	let records = [];
	let total = null;
	let selected = null;
	let error = "";
	let status = "";
	let loading = false;
	let following = null;
	let producing = false;
	let showDefaults = false;
	let services = { registry: false };
	let subjects = null;
	let consumers = null;
	let partitionsWanted = "";
	const change = { name: "", value: "" };
	const query = { from: "end", offset: "0", time: "", partition: "", limit: "100", filter: "" };
	const draft = { key: "", value: "", headers: "", partition: "", serializer: "text", subject: "" };

	kalem.onEditorData(async (data) => {
		target = data;
		draft.subject = `${data.topic}-value`;
		[readOnly, services] = await Promise.all([kalem.call("readOnly", { id: data.id }), kalem.call("services", { id: data.id })]);
		await Promise.all([describe(), read()]);
	});

	const same = (asked) => asked === target;

	async function loadConsumers() {
		const asked = target;
		try {
			const found = await kalem.call("topicConsumers", { id: target.id, topic: target.topic });
			if (!same(asked)) return;
			consumers = found;
		} catch (failure) {
			error = failure.message;
		}
		render();
	}

	async function loadSubjects() {
		if (subjects !== null || !services.registry) return;
		subjects = [];
		try {
			subjects = (await kalem.call("registry", { id: target.id, op: "subjects" })).map((each) => each.subject);
			if (subjects.includes(draft.subject)) draft.serializer = "schema";
		} catch {
			// Typed by hand then.
		}
		render();
	}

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

	let described = 0;
	async function describe() {
		const mine = ++described;
		try {
			const found = await kalem.call("topic", { id: target.id, topic: target.topic });
			if (mine !== described) return;
			info = found;
		} catch (failure) {
			if (mine !== described) return;
			error = failure.message;
		}
		render();
	}

	/** Only the latest read is shown; one that follows gives way to one that was asked for. */
	let reads = 0;
	async function read({ quiet = false } = {}) {
		const mine = quiet ? reads : ++reads;
		if (!quiet) {
			loading = true;
			error = "";
			render();
		}
		try {
			const result = await kalem.call("consume", {
				id: target.id,
				topic: target.topic,
				from: quiet ? "end" : query.from,
				offset: Number(query.offset) || 0,
				timestamp: query.time ? Date.parse(query.time) : 0,
				partition: query.partition,
				limit: Number(query.limit) || 100,
			});
			if (mine !== reads) return;
			total = result.total;
			if (quiet) {
				const seen = new Set(records.map((record) => `${record.partition}:${record.offset}`));
				const fresh = result.records.filter((record) => !seen.has(`${record.partition}:${record.offset}`));
				if (fresh.length > 0) {
					records = [...records, ...fresh].slice(-2000);
					if (following !== null) void describe();
				}
			} else {
				records = result.records;
				if (!records.some((record) => `${record.partition}:${record.offset}` === selected)) selected = null;
			}
		} catch (failure) {
			if (mine !== reads) return;
			error = failure.message;
			stopFollowing();
		}
		if (!quiet) loading = false;
		render();
		if (quiet || query.from === "end") {
			const wrap = app.querySelector(".kf-records");
			if (wrap) wrap.scrollTop = wrap.scrollHeight;
		}
	}

	function stopFollowing() {
		if (following !== null) clearInterval(following);
		following = null;
	}

	function toggleFollow() {
		if (following !== null) {
			stopFollowing();
			render();
			return;
		}
		following = setInterval(() => void read({ quiet: true }), 2000);
		void read({ quiet: true });
	}

	async function send() {
		const headers = {};
		for (const line of draft.headers.split(/\r?\n/)) {
			const at = line.indexOf("=");
			if (at > 0) headers[line.slice(0, at).trim()] = line.slice(at + 1).trim();
		}
		try {
			const sent = await kalem.call("produce", { id: target.id, topic: target.topic, key: draft.key === "" ? null : draft.key, value: draft.value, headers, partition: draft.partition, subject: draft.serializer === "schema" ? draft.subject : "" });
			flash(t("Sent to partition {0} at offset {1}", sent.partition, sent.offset));
			draft.value = "";
			if (following === null) await read({ quiet: true });
			await describe();
		} catch (failure) {
			error = failure.message;
			render();
		}
	}

	const visible = () => {
		const needle = query.filter.trim().toLocaleLowerCase(kalem.language);
		if (needle === "") return records;
		return records.filter((record) => `${shown(record.key) ?? ""}\n${shown(record.value) ?? ""}\n${JSON.stringify(record.headers ?? {})}`.toLocaleLowerCase(kalem.language).includes(needle));
	};

	function controls() {
		const field = (key, extra) => el("input", { class: "k-input", value: query[key], oninput: (event) => (query[key] = event.target.value), onkeydown: (event) => event.key === "Enter" && read(), ...extra });
		const partitions = info?.partitions ?? [];
		return el("div", { class: "kf-controls" }, [
			el(
				"select",
				{ class: "k-select", "aria-label": t("Read from"), onchange: (event) => ((query.from = event.target.value), render()) },
				[
					["end", t("The latest")],
					["beginning", t("The beginning")],
					["offset", t("An offset")],
					["timestamp", t("A time")],
				].map(([value, label]) => el("option", { value, text: label, selected: query.from === value })),
			),
			query.from === "offset" ? field("offset", { type: "number", min: "0", "aria-label": t("Offset"), class: "k-input kf-number" }) : null,
			query.from === "timestamp" ? field("time", { type: "datetime-local", step: "1", "aria-label": t("Time") }) : null,
			el(
				"select",
				{ class: "k-select", "aria-label": t("Partition"), onchange: (event) => (query.partition = event.target.value) },
				[el("option", { value: "", text: t("All partitions") }), ...partitions.map((each) => el("option", { value: String(each.partition), text: t("Partition {0}", each.partition), selected: query.partition === String(each.partition) }))],
			),
			el("select", { class: "k-select", "aria-label": t("How many"), onchange: (event) => (query.limit = event.target.value) }, ["20", "100", "500", "2000"].map((value) => el("option", { value, text: value, selected: query.limit === value }))),
			button(t("Read"), () => read(), "primary small", "play"),
			el("span", { class: "kf-divider" }),
			el("input", {
				class: "k-input kf-search",
				type: "search",
				placeholder: t("Filter by key, value or header"),
				"aria-label": t("Filter by key, value or header"),
				value: query.filter,
				oninput: (event) => {
					query.filter = event.target.value;
					render();
					const again = app.querySelector(".kf-search");
					again?.focus();
					again?.setSelectionRange(again.value.length, again.value.length);
				},
			}),
			el("span", { class: "k-spacer" }),
			button(following ? t("Stop following") : t("Follow"), toggleFollow, following ? "stop small" : "small", following ? "pause" : "play", { "aria-pressed": String(following !== null) }),
			iconButton("download", t("Copy the messages shown as JSON lines"), () => copyText(visible().map((record) => JSON.stringify(exported(record))).join("\n")) && flash(t("Copied"))),
			readOnly ? null : button(t("Send a message"), () => ((producing = !producing), producing && loadSubjects(), render()), "small", "send", { "aria-pressed": String(producing) }),
		]);
	}

	function producer() {
		const area = (key, label, rows) => {
			const element = el("textarea", { class: "k-textarea k-mono x-textarea", rows, "aria-label": label, placeholder: label, oninput: (event) => (draft[key] = event.target.value) });
			element.value = draft[key];
			return element;
		};
		return el("div", { class: "x-side kf-producer" }, [
			el("div", { class: "x-side-head" }, [el("span", { text: t("Send a message") }), iconButton("close", t("Close"), () => ((producing = false), render()))]),
			el("div", { class: "kf-producer-row" }, [
				el("input", { class: "k-input k-mono", "aria-label": t("Key (optional)"), placeholder: t("Key (optional)"), value: draft.key, oninput: (event) => (draft.key = event.target.value) }),
				el("select", { class: "k-select", "aria-label": t("Partition to send to"), onchange: (event) => (draft.partition = event.target.value) }, [
					el("option", { value: "", text: t("Partition by key") }),
					...(info?.partitions ?? []).map((each) => el("option", { value: String(each.partition), text: t("Partition {0}", each.partition) })),
				]),
			]),
			services.registry
				? el("div", { class: "kf-producer-row" }, [
						el(
							"select",
							{ class: "k-select", "aria-label": t("Write the value as"), onchange: (event) => ((draft.serializer = event.target.value), render()) },
							[
								["text", t("Text, as typed")],
								["schema", t("JSON written with a Schema Registry schema")],
							].map(([value, label]) => el("option", { value, text: label, selected: draft.serializer === value })),
						),
						draft.serializer === "schema"
							? [
									el("input", { class: "k-input k-mono", list: "kf-subjects", "aria-label": t("Subject"), placeholder: t("Subject"), value: draft.subject, oninput: (event) => (draft.subject = event.target.value) }),
									el("datalist", { id: "kf-subjects" }, (subjects ?? []).map((each) => el("option", { value: each }))),
								]
							: null,
					])
				: null,
			area("value", t("Value"), 8),
			area("headers", t("Headers, one name=value per line"), 2),
			el("div", { class: "x-inline" }, [
				button(t("Send"), send, "primary small", "send"),
				prettyJson(draft.value) ? button(t("Format JSON"), () => ((draft.value = prettyJson(draft.value)), render()), "small ghost") : null,
			]),
		]);
	}

	const exported = (record) => ({ ...record, key: shown(record.key), value: shown(record.value), headers: record.headers ? Object.fromEntries(Object.entries(record.headers).map(([name, each]) => [name, shown(each)])) : undefined });

	const schemaNote = (value, label) => {
		if (value === null || typeof value !== "object" || value.schemaId === undefined) return null;
		if (value.schemaError) return el("span", { class: "k-badge warn", title: value.schemaError, text: t("{0}: schema {1} could not be read", label, value.schemaId) });
		if (value.decoded === undefined) return el("span", { class: "k-badge", text: t("{0}: schema {1}", label, value.schemaId) });
		return el("span", { class: "k-badge info kf-schema", title: value.subject ?? "", text: `${label}: ${value.schemaType} · ${t("schema {0}", value.schemaId)}${value.subject ? ` · ${value.subject}` : ""}` });
	};

	function detail(record) {
		const value = shown(record.value);
		const json = typeof record.value === "string" || record.value?.decoded !== undefined ? prettyJson(value) : null;
		return el("div", { class: "kf-detail" }, [
			el("div", { class: "x-inline" }, [
				el("strong", { text: t("Partition {0}, offset {1}", record.partition, record.offset) }),
				el("span", { class: "k-muted k-small", text: when(record.timestamp, kalem.language) }),
				el("span", { class: "k-muted k-small", text: bytes(record.size) }),
				schemaNote(record.key, t("Key")),
				schemaNote(record.value, t("Value")),
				el("span", { class: "k-spacer" }),
				button(t("Copy the value"), () => copyText(value ?? "") && flash(t("Copied")), "small ghost", "copy"),
				button(t("Copy as JSON"), () => copyText(JSON.stringify(exported(record), null, 2)) && flash(t("Copied")), "small ghost", "copy"),
				iconButton("close", t("Close"), () => ((selected = null), render())),
			]),
			el("div", { class: "fb-kv" }, [
				el("span", { class: "k-muted", text: t("Key") }),
				el("span", { class: "x-mono", text: shown(record.key) ?? "null" }),
				...Object.entries(record.headers ?? {}).flatMap(([name, each]) => [el("span", { class: "k-muted", text: name }), el("span", { class: "x-mono", text: shown(each) ?? "null" })]),
			]),
			el("pre", { class: "x-pre kf-value", text: json ?? value ?? "null" }),
		]);
	}

	function messages() {
		const list = visible();
		const chosen = records.find((record) => `${record.partition}:${record.offset}` === selected);
		return [el("div", { class: "x-split" }, [el("div", { class: "x-split-main" }, [
			controls(),
			el("div", { class: "x-table-wrap kf-records" }, [
				el("table", { class: "x-table" }, [
					el("thead", {}, [el("tr", {}, [t("Partition"), t("Offset"), t("Time"), t("Key"), t("Value")].map((name, index) => el("th", { class: index < 2 ? "num" : "", text: name })))]),
					el(
						"tbody",
						{},
						list.map((record) => {
							const key = `${record.partition}:${record.offset}`;
							return el("tr", { class: "clickable kf-record", "aria-selected": String(selected === key), onclick: () => ((selected = selected === key ? null : key), render()) }, [
								el("td", { class: "num", text: String(record.partition) }),
								el("td", { class: "num", text: String(record.offset) }),
								el("td", { class: "kf-time", text: when(record.timestamp, kalem.language) }),
								el("td", { class: "x-mono", text: shown(record.key) ?? "" }),
								el("td", { class: "x-mono kf-cell" }, [record.value?.decoded !== undefined ? el("span", { class: "kf-format", text: record.value.schemaType }) : null, (shown(record.value) ?? "null").slice(0, 400)]),
							]);
						}),
					),
				]),
				!loading && list.length === 0 ? el("div", { class: "x-empty-small", text: records.length === 0 ? t("No messages here.") : t("No message matches the filter.") }) : null,
			]),
			chosen ? detail(chosen) : null,
		]), producing ? producer() : null])];
	}

	function partitions() {
		if (!info) return [];
		return [
			el("div", { class: "x-table-wrap" }, [
				el("table", { class: "x-table" }, [
					el("thead", {}, [el("tr", {}, [t("Partition"), t("Leader"), t("Replicas"), t("In sync"), t("First offset"), t("End offset"), t("Messages")].map((name, index) => el("th", { class: [0, 4, 5, 6].includes(index) ? "num" : "", text: name })))]),
					el(
						"tbody",
						{},
						info.partitions.map((row) =>
							el("tr", {}, [
								el("td", { class: "num", text: String(row.partition) }),
								el("td", { text: String(row.leader ?? "-") }),
								el("td", { text: row.replicas.join(", ") }),
								el("td", { class: row.isr.length < row.replicas.length ? "kf-lag" : "", text: row.isr.join(", ") }),
								el("td", { class: "num", text: String(row.earliest) }),
								el("td", { class: "num", text: String(row.latest) }),
								el("td", { class: "num", text: String(row.latest - row.earliest) }),
							]),
						),
					),
				]),
			]),
			readOnly
				? null
				: el("div", { class: "kf-danger" }, [
						el("label", { class: "k-small k-muted", text: t("Partitions") }),
						el("input", { class: "k-input kf-number", type: "number", min: String(info.partitions.length + 1), "aria-label": t("New number of partitions"), placeholder: String(info.partitions.length + 1), value: partitionsWanted, oninput: (event) => (partitionsWanted = event.target.value) }),
						askButton(t("Add partitions"), () => t("It cannot be undone. Add?"), async () => {
							try {
								await kalem.call("addPartitions", { id: target.id, topic: target.topic, partitions: Number(partitionsWanted) });
								partitionsWanted = "";
								await describe();
								flash(t("Saved"));
							} catch (failure) {
								error = failure.message;
								render();
							}
						}),
						el("span", { class: "kf-divider" }),
						el("span", { class: "k-muted k-small", text: t("These cannot be undone.") }),
						el("span", { class: "k-spacer" }),
						confirmButton("eraser", t("Delete all messages"), t("Delete all messages?"), async () => {
							try {
								await kalem.call("deleteRecords", { id: target.id, topic: target.topic });
								records = [];
								selected = null;
								await describe();
								flash(t("Deleted"));
							} catch (failure) {
								error = failure.message;
								render();
							}
						}, { small: false }),
						confirmButton("trash", t("Delete the topic"), t("Delete the topic?"), async () => {
							try {
								await kalem.call("deleteTopic", { id: target.id, topic: target.topic });
							} catch (failure) {
								error = failure.message;
								render();
							}
						}, { small: false }),
					]),
		];
	}

	function settings() {
		if (!info) return [];
		const rows = info.configs.filter((each) => showDefaults || !each.default);
		return [
			el("div", { class: "kf-controls" }, [
				el("label", { class: "k-check k-small" }, [el("input", { type: "checkbox", checked: showDefaults, onchange: (event) => ((showDefaults = event.target.checked), render()) }), el("span", { text: t("Show the defaults too") })]),
				el("span", { class: "k-spacer" }),
				readOnly
					? null
					: [
							el("input", { class: "k-input k-mono", list: "kf-config-names", placeholder: t("Setting"), "aria-label": t("Setting"), value: change.name, oninput: (event) => (change.name = event.target.value) }),
							el("datalist", { id: "kf-config-names" }, info.configs.map((each) => el("option", { value: each.name }))),
							el("input", { class: "k-input k-mono", placeholder: t("Value (empty: back to the default)"), "aria-label": t("New value"), value: change.value, oninput: (event) => (change.value = event.target.value) }),
							button(t("Set"), async () => {
								if (!change.name) return;
								try {
									await kalem.call("alterConfig", { id: target.id, topic: target.topic, ...change });
									change.name = "";
									change.value = "";
									await describe();
									flash(t("Saved"));
								} catch (failure) {
									error = failure.message;
									render();
								}
							}, "small primary"),
						],
			]),
			el("div", { class: "x-table-wrap" }, [
				el("table", { class: "x-table" }, [
					el("thead", {}, [el("tr", {}, [t("Setting"), t("Value"), t("Source")].map((label) => el("th", { text: label })))]),
					el("tbody", {}, rows.map((each) => el("tr", { class: each.default ? "kf-default" : "" }, [el("td", { class: "x-mono", text: each.name }), el("td", { class: "x-mono", text: each.value ?? "" }), el("td", { class: "k-muted", text: each.source.toLowerCase().replaceAll("_", " ") })]))),
				]),
			]),
		];
	}

	function consumersTab() {
		if (consumers === null) return [el("div", { class: "x-empty-small" }, [el("span", { class: "k-spinner" })])];
		if (consumers.length === 0) return [el("div", { class: "x-empty-small", text: t("No consumer group reads this topic.") })];
		return [
			el("div", { class: "x-table-wrap" }, [
				el("table", { class: "x-table kf-consumers" }, [
					el("thead", {}, [el("tr", {}, [t("Consumer group"), t("State"), t("Members"), t("Partitions"), t("Lag")].map((name, index) => el("th", { class: [2, 3, 4].includes(index) ? "num" : "", text: name })))]),
					el(
						"tbody",
						{},
						consumers.map((row) =>
							el("tr", { class: "clickable", onclick: () => kalem.call("openGroup", { id: target.id, group: row.id }) }, [
								el("td", { text: row.id }),
								el("td", {}, [el("span", { class: `k-badge ${row.state === "STABLE" ? "ok" : row.state === "EMPTY" ? "" : "warn"}`, text: row.state.toLowerCase() })]),
								el("td", { class: "num", text: String(row.members) }),
								el("td", { class: "num", text: String(row.partitions) }),
								el("td", { class: `num${row.lag > 0 ? " kf-lag" : ""}`, text: String(row.lag) }),
							]),
						),
					),
				]),
			]),
		];
	}

	function render() {
		if (held(render)) return;
		if (!target) return;
		const messagesCount = info ? info.partitions.reduce((sum, row) => sum + row.latest - row.earliest, 0) : total;
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar" }, [
				icon("inbox"),
				el("span", { class: "x-title", text: target.topic }),
				info ? el("span", { class: "k-muted k-small", text: t("{0} partitions · {1} messages", info.partitions.length, messagesCount) }) : null,
				readOnly ? el("span", { class: "k-badge warn", text: t("read-only") }) : null,
				el("span", { class: "k-spacer" }),
				status ? el("span", { class: "k-badge ok", role: "status", text: status }) : null,
				loading ? el("span", { class: "k-spinner" }) : null,
				iconButton("refresh", t("Refresh"), () => Promise.all([describe(), tab === "messages" ? read() : null, tab === "consumers" ? loadConsumers() : null])),
			]),
			el(
				"div",
				{ class: "k-tabs kf-tabs", role: "tablist" },
				[
					["messages", t("Messages")],
					["partitions", t("Partitions")],
					["consumers", t("Consumers")],
					["settings", t("Settings")],
				].map(([id, label]) => el("button", { class: "k-tab", role: "tab", type: "button", "aria-selected": String(tab === id), onclick: () => ((tab = id), id === "consumers" && loadConsumers(), render()), text: label })),
			),
			error ? el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("span", { text: error }), iconButton("close", t("Close"), () => ((error = ""), render()))]) : null,
			...(tab === "messages" ? messages() : tab === "partitions" ? partitions() : tab === "consumers" ? consumersTab() : settings()),
		);
	}
}
