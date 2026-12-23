import { button, bytes, confirmButton, el, held, icon, iconButton, mount } from "./dom.js";

const RESOURCES = ["TOPIC", "GROUP", "CLUSTER", "TRANSACTIONAL_ID", "DELEGATION_TOKEN", "USER"];
const OPERATIONS = ["ALL", "READ", "WRITE", "CREATE", "DELETE", "ALTER", "DESCRIBE", "CLUSTER_ACTION", "DESCRIBE_CONFIGS", "ALTER_CONFIGS", "IDEMPOTENT_WRITE", "CREATE_TOKENS", "DESCRIBE_TOKENS"];

/** A cluster's tab: an overview, its brokers and their settings, and its ACLs. */
export function startCluster(kalem, t, app) {
	let target = null;
	let readOnly = false;
	let tab = "overview";
	let info = null;
	let acls = null;
	let broker = null;
	let configs = null;
	let showDefaults = false;
	let configFilter = "";
	let aclFilter = "";
	let error = "";
	let status = "";
	let loading = false;
	const draft = { principal: "", resourceType: "TOPIC", name: "", patternType: "LITERAL", operation: "READ", permission: "ALLOW", host: "*" };
	const change = { name: "", value: "" };

	kalem.onEditorData(async (data) => {
		const first = target === null;
		target = data;
		if (data.tab) tab = data.tab;
		if (first) readOnly = await kalem.call("readOnly", { id: data.id });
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
			if (tab === "acls") acls = await kalem.call("acls", { id: target.id });
			else {
				info = await kalem.call("overview", { id: target.id });
				if (broker !== null) configs = await kalem.call("brokerConfigs", { id: target.id, broker });
			}
		});
		loading = false;
		render();
	}

	async function pickBroker(id) {
		broker = broker === id ? null : id;
		configs = null;
		render();
		if (broker !== null) await attempt(async () => {
			const found = await kalem.call("brokerConfigs", { id: target.id, broker });
			if (broker !== id) return;
			configs = found;
			render();
		});
	}

	const card = (label, value, warn = false) =>
		el("div", { class: `kf-card${warn ? " warn" : ""}` }, [el("div", { class: "kf-card-value", text: value === null || value === undefined ? "-" : String(value) }), el("div", { class: "kf-card-label", text: label })]);

	function overview() {
		if (!info) return [];
		return [
			el("div", { class: "x-scroll" }, [
				el("div", { class: "kf-cards" }, [
					card(t("Brokers"), info.brokers.length),
					card(t("Controller"), info.controller),
					card(t("Topics"), info.topics),
					card(t("Internal topics"), info.internalTopics),
					card(t("Partitions"), info.partitions),
					card(t("Under-replicated"), info.underReplicated, info.underReplicated > 0),
					card(t("Offline"), info.offline, info.offline > 0),
					card(t("Consumer groups"), info.groups),
				]),
				el("div", { class: "kf-facts" }, [
					el("span", { class: "k-muted", text: t("Cluster id") }),
					el("span", { class: "x-mono", text: info.clusterId }),
					info.metadataVersion !== undefined ? el("span", { class: "k-muted", text: t("Metadata version") }) : null,
					info.metadataVersion !== undefined ? el("span", { class: "x-mono", text: String(info.metadataVersion) }) : null,
				]),
				el("div", { class: "x-section", text: info.unwell.length > 0 ? t("Partitions that are not well ({0})", info.unwell.length) : t("Every partition has its leader and all its replicas in sync.") }),
				info.unwell.length > 0
					? el("table", { class: "x-table kf-unwell" }, [
							el("thead", {}, [el("tr", {}, [t("Topic"), t("Partition"), t("Leader"), t("Replicas"), t("In sync")].map((name, index) => el("th", { class: [1].includes(index) ? "num" : "", text: name })))]),
							el(
								"tbody",
								{},
								info.unwell.map((row) =>
									el("tr", {}, [
										el("td", { text: row.topic }),
										el("td", { class: "num", text: String(row.partition) }),
										el("td", { class: row.leader === null ? "kf-lag" : "", text: row.leader === null ? t("none") : String(row.leader) }),
										el("td", { text: row.replicas.join(", ") }),
										el("td", { class: "kf-lag", text: row.isr.join(", ") }),
									]),
								),
							),
						])
					: null,
			]),
		];
	}

	function brokerConfigs() {
		if (broker === null) return null;
		const needle = configFilter.trim().toLowerCase();
		const rows = (configs ?? []).filter((each) => (showDefaults || !each.default) && `${each.name} ${each.value ?? ""}`.toLowerCase().includes(needle));
		return el("div", { class: "kf-broker-configs" }, [
			el("div", { class: "kf-controls" }, [
				el("strong", { class: "k-small", text: t("Broker {0} settings", broker) }),
				el("input", {
					class: "k-input kf-config-filter",
					type: "search",
					placeholder: t("Filter settings"),
					"aria-label": t("Filter settings"),
					value: configFilter,
					oninput: (event) => {
						configFilter = event.target.value;
						render();
						const again = app.querySelector(".kf-config-filter");
						again?.focus();
						again?.setSelectionRange(again.value.length, again.value.length);
					},
				}),
				el("label", { class: "k-check k-small" }, [el("input", { type: "checkbox", checked: showDefaults, onchange: (event) => ((showDefaults = event.target.checked), render()) }), el("span", { text: t("Show the defaults too") })]),
				el("span", { class: "k-spacer" }),
				readOnly
					? null
					: [
							el("input", { class: "k-input k-mono", list: "kf-broker-names", placeholder: t("Setting"), "aria-label": t("Setting"), value: change.name, oninput: (event) => (change.name = event.target.value) }),
							el("datalist", { id: "kf-broker-names" }, (configs ?? []).filter((each) => !each.readOnly).map((each) => el("option", { value: each.name }))),
							el("input", { class: "k-input k-mono", placeholder: t("Value (empty: back to the default)"), "aria-label": t("New value"), value: change.value, oninput: (event) => (change.value = event.target.value) }),
							button(t("Set"), () =>
								attempt(async () => {
									if (!change.name) return;
									await kalem.call("alterBrokerConfig", { id: target.id, broker, name: change.name, value: change.value });
									configs = await kalem.call("brokerConfigs", { id: target.id, broker });
									change.name = "";
									change.value = "";
									flash(t("Saved"));
								}), "small primary"),
						],
				iconButton("close", t("Close"), () => pickBroker(broker)),
			]),
			configs === null
				? el("div", { class: "x-empty-small" }, [el("span", { class: "k-spinner" })])
				: el("div", { class: "x-table-wrap" }, [
						el("table", { class: "x-table" }, [
							el("thead", {}, [el("tr", {}, [t("Setting"), t("Value"), t("Source")].map((label) => el("th", { text: label })))]),
							el("tbody", {}, rows.map((each) => el("tr", { class: each.default ? "kf-default" : "" }, [el("td", { class: "x-mono", text: each.name }), el("td", { class: "x-mono", text: each.value ?? "" }), el("td", { class: "k-muted", text: each.source.toLowerCase().replaceAll("_", " ") })]))),
						]),
					]),
		]);
	}

	function brokers() {
		if (!info) return [];
		return [
			el("div", { class: "x-table-wrap kf-brokers" }, [
				el("table", { class: "x-table" }, [
					el("thead", {}, [el("tr", {}, [t("Id"), t("Host"), t("Port"), t("Rack"), t("Leader of"), t("Replicas"), t("Size on disk")].map((name, index) => el("th", { class: [0, 2, 4, 5, 6].includes(index) ? "num" : "", text: name })))]),
					el(
						"tbody",
						{},
						info.brokers.map((row) =>
							el("tr", { class: "clickable kf-broker", "aria-selected": String(broker === row.id), onclick: () => pickBroker(row.id) }, [
								el("td", { class: "num" }, [String(row.id), row.controller ? el("span", { class: "k-badge info kf-controller", text: t("controller") }) : null]),
								el("td", { class: "x-mono", text: row.host }),
								el("td", { class: "num", text: String(row.port) }),
								el("td", { text: row.rack ?? "" }),
								el("td", { class: "num", text: String(row.leaders) }),
								el("td", { class: "num", text: String(row.replicas) }),
								el("td", { class: "num", text: row.size === null ? "-" : bytes(row.size) }),
							]),
						),
					),
				]),
			]),
			brokerConfigs(),
		];
	}

	function aclForm() {
		const named = (label, control) => el("label", { class: "kf-named" }, [el("span", { text: label }), control]);
		const select = (key, label, options) =>
			named(label, el("select", { class: "k-select", "aria-label": label, onchange: (event) => ((draft[key] = event.target.value), render()) }, options.map((value) => el("option", { value, text: value, selected: draft[key] === value }))));
		const input = (key, label, example = "", extra = {}) => named(label, el("input", { class: "k-input k-mono", "aria-label": label, placeholder: example, value: draft[key], oninput: (event) => (draft[key] = event.target.value), ...extra }));
		return el("div", { class: "kf-controls kf-acl-form" }, [
			input("principal", t("Principal (User:alice)")),
			select("permission", t("Permission"), ["ALLOW", "DENY"]),
			select("operation", t("Operation"), OPERATIONS),
			select("resourceType", t("Resource type"), RESOURCES),
			draft.resourceType === "CLUSTER" ? null : input("name", t("Resource name (* for all)")),
			draft.resourceType === "CLUSTER" ? null : select("patternType", t("Pattern"), ["LITERAL", "PREFIXED"]),
			input("host", t("Host"), "*", { class: "k-input k-mono kf-host" }),
			button(t("Add"), () =>
				attempt(async () => {
					await kalem.call("createAcl", { id: target.id, ...draft });
					draft.principal = "";
					draft.name = "";
					acls = await kalem.call("acls", { id: target.id });
					flash(t("Added"));
				}), "small primary", "plus"),
		]);
	}

	function aclTab() {
		if (!acls) return [];
		if (acls.disabled) return [el("div", { class: "k-notice x-notice" }, [icon("lock"), el("span", { text: t("This cluster has no authorizer, so it keeps no ACLs: every client may do everything.") })])];
		const needle = aclFilter.trim().toLowerCase();
		const rows = acls.acls.filter((row) => Object.values(row).join(" ").toLowerCase().includes(needle));
		return [
			el("div", { class: "kf-controls" }, [
				el("input", {
					class: "k-input kf-acl-filter",
					type: "search",
					placeholder: t("Filter ACLs"),
					"aria-label": t("Filter ACLs"),
					value: aclFilter,
					oninput: (event) => {
						aclFilter = event.target.value;
						render();
						const again = app.querySelector(".kf-acl-filter");
						again?.focus();
						again?.setSelectionRange(again.value.length, again.value.length);
					},
				}),
				el("span", { class: "k-muted k-small", text: t("{0} ACLs", rows.length) }),
			]),
			readOnly ? null : aclForm(),
			el("div", { class: "x-table-wrap" }, [
				el("table", { class: "x-table kf-acls" }, [
					el("thead", {}, [el("tr", {}, [t("Principal"), t("Permission"), t("Operation"), t("Resource type"), t("Resource"), t("Pattern"), t("Host"), ""].map((name) => el("th", { text: name })))]),
					el(
						"tbody",
						{},
						rows.map((row) =>
							el("tr", {}, [
								el("td", { class: "x-mono", text: row.principal }),
								el("td", {}, [el("span", { class: `k-badge ${row.permission === "ALLOW" ? "ok" : "error"}`, text: row.permission.toLowerCase() })]),
								el("td", { text: row.operation }),
								el("td", { text: row.resourceType }),
								el("td", { class: "x-mono", text: row.name }),
								el("td", { class: "k-muted", text: row.patternType.toLowerCase() }),
								el("td", { class: "x-mono", text: row.host }),
								el("td", {}, [
									readOnly
										? null
										: confirmButton("trash", t("Delete the ACL"), t("Delete?"), () =>
												attempt(async () => {
													await kalem.call("deleteAcl", { id: target.id, ...row });
													acls = await kalem.call("acls", { id: target.id });
													flash(t("Deleted"));
												}),
											),
								]),
							]),
						),
					),
				]),
				rows.length === 0 ? el("div", { class: "x-empty-small", text: acls.acls.length === 0 ? t("No ACL yet.") : t("No ACL matches the filter.") }) : null,
			]),
		];
	}

	function render() {
		if (held(render)) return;
		if (!target) return;
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar" }, [
				icon("server"),
				el("span", { class: "x-title", text: info ? t("Cluster {0}", info.clusterId) : t("Cluster") }),
				readOnly ? el("span", { class: "k-badge warn", text: t("read-only") }) : null,
				el("span", { class: "k-spacer" }),
				status ? el("span", { class: "k-badge ok", role: "status", text: status }) : null,
				loading ? el("span", { class: "k-spinner" }) : null,
				iconButton("refresh", t("Refresh"), load),
			]),
			el(
				"div",
				{ class: "k-tabs kf-tabs", role: "tablist" },
				[
					["overview", t("Overview")],
					["brokers", t("Brokers")],
					["acls", t("ACLs")],
				].map(([id, label]) =>
					el("button", {
						class: "k-tab",
						role: "tab",
						type: "button",
						"aria-selected": String(tab === id),
						onclick: () => {
							tab = id;
							if ((id === "acls" && acls === null) || (id !== "acls" && info === null)) void load();
							render();
						},
						text: label,
					}),
				),
			),
			error ? el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("span", { text: error }), iconButton("close", t("Close"), () => ((error = ""), render()))]) : null,
			...(tab === "overview" ? overview() : tab === "brokers" ? brokers() : aclTab()),
		);
	}
}
