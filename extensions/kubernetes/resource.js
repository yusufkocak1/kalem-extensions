import { button, copyText, el, held, icon, iconButton, mount, when } from "./dom.js";
import { age, health, kindOf, podStatus } from "./resources.js";

/** YAML with its keys, strings, numbers and comments coloured, as DOM nodes. */
export function highlightYaml(text) {
	const fragment = document.createDocumentFragment();
	const span = (kind, value) => el("span", { class: `tok-${kind}`, text: value });
	for (const line of String(text).split("\n")) {
		const match = /^(\s*(?:- )*)([^:#'"\s][^:#]*?)(:)(\s.*|$)/.exec(line);
		if (/^\s*#/.test(line)) fragment.append(span("comment", line));
		else if (match) {
			fragment.append(match[1], span("key", match[2]), span("punct", match[3]));
			const rest = match[4];
			const value = rest.trim();
			if (value === "") fragment.append(rest);
			else {
				const lead = rest.slice(0, rest.length - rest.trimStart().length);
				const kind = /^-?\d+(\.\d+)?$/.test(value) ? "number" : /^(true|false|null|~)$/.test(value) ? "literal" : /^[|>]/.test(value) ? "punct" : "string";
				fragment.append(lead, span(kind, value));
			}
		} else fragment.append(line);
		fragment.append("\n");
	}
	return fragment;
}

const decode = (value) => {
	try {
		return new TextDecoder().decode(Uint8Array.from(atob(value), (char) => char.charCodeAt(0)));
	} catch {
		return value;
	}
};

/** A resource's tab: what it is now, its YAML (edited and applied), describe, events and pods. */
export function startResource(kalem, t, app) {
	let data = null;
	let item = null;
	let tab = "overview";
	let yaml = "";
	let editing = false;
	let draft = "";
	let described = "";
	let events = [];
	let pods = [];
	let readOnly = true;
	let error = "";
	let notice = "";
	let loading = false;
	const shownSecrets = new Set();

	const kind = () => kindOf(data.kind);
	const call = (name, extra = {}) => kalem.call(name, { context: data.context, namespace: data.namespace, kind: data.kind, name: data.name, ...extra });
	const open = (editor, extra = {}) => kalem.call("open", { editor, context: data.context, namespace: data.namespace, kind: data.kind, name: data.name, ...extra });

	async function load() {
		loading = true;
		error = "";
		render();
		try {
			readOnly = await kalem.call("readOnly", { context: data.context });
			item = await call("get");
			if (tab === "yaml" && !editing) yaml = await call("yaml");
			if (tab === "describe") described = await call("describe");
			if (tab === "events") events = await call("events");
			if (["deployments", "statefulsets", "daemonsets", "deploymentconfigs", "jobs", "services"].includes(data.kind)) pods = await call("pods");
		} catch (failure) {
			error = failure.message;
		}
		loading = false;
		render();
	}

	const kv = (rows) =>
		el("table", { class: "x-table kb-kv" }, [el("tbody", {}, rows.filter(Boolean).map(([name, value]) => el("tr", {}, [el("th", { text: name }), el("td", {}, [value instanceof Node ? value : el("span", { text: String(value ?? "") })])])))]);

	const chips = (map) =>
		Object.keys(map ?? {}).length === 0
			? el("span", { class: "k-muted", text: "—" })
			: el("span", { class: "kb-chips" }, Object.entries(map).map(([key, value]) => el("span", { class: "kb-chip", title: `${key}=${value}`, text: `${key}=${value}` })));

	const section = (title, children) => el("section", { class: "kb-section" }, [el("h3", { class: "k-section-title", text: title }), ...children]);

	function conditions(list) {
		if (!list?.length) return null;
		return section(t("Conditions"), [
			el("table", { class: "x-table" }, [
				el("thead", {}, [el("tr", {}, [t("Type"), t("Status"), t("Reason"), t("Message"), t("Changed")].map((text) => el("th", { text })))]),
				el("tbody", {}, list.map((each) => el("tr", { "data-health": each.status === "True" ? "ok" : each.type === "Ready" || each.type === "Available" ? "error" : "" }, [el("td", { text: each.type }), el("td", { text: each.status }), el("td", { text: each.reason ?? "" }), el("td", { class: "kb-wide", text: each.message ?? "" }), el("td", { text: age(each.lastTransitionTime ?? each.lastUpdateTime) })]))),
			]),
		]);
	}

	function containerTable() {
		const statuses = new Map((item.status?.containerStatuses ?? []).map((each) => [each.name, each]));
		const running = item.status?.phase === "Running";
		return section(t("Containers"), [
			el("table", { class: "x-table" }, [
				el("thead", {}, [el("tr", {}, [t("Name"), t("Image"), t("Ready"), t("Restarts"), t("State"), t("Last ended"), ""].map((text) => el("th", { text })))]),
				el("tbody", {}, (item.spec?.containers ?? []).map((container) => {
					const status = statuses.get(container.name) ?? {};
					const state = status.state ?? {};
					const now = state.running ? t("running since {0}", age(state.running.startedAt)) : state.waiting ? `${state.waiting.reason}${state.waiting.message ? `: ${state.waiting.message}` : ""}` : state.terminated ? `${state.terminated.reason} (${state.terminated.exitCode})` : "";
					const last = status.lastState?.terminated;
					return el("tr", { "data-container": container.name, "data-health": status.ready ? "ok" : state.waiting || state.terminated ? "error" : "warn" }, [
						el("td", { text: container.name }),
						el("td", { class: "k-mono kb-wide", text: container.image }),
						el("td", { text: status.ready ? "✓" : "✗" }),
						el("td", { text: String(status.restartCount ?? 0) }),
						el("td", { class: "kb-wide", text: now }),
						el("td", { class: "kb-wide", text: last ? `${last.reason} (${last.exitCode}), ${age(last.finishedAt)}` : "" }),
						el("td", { class: "kb-row-actions" }, [
							iconButton("list", t("Logs"), () => open("logs", { container: container.name })),
							running && !readOnly ? iconButton("terminal", t("Shell"), () => open("shell", { container: container.name })) : null,
						]),
					]);
				})),
			]),
		]);
	}

	function podList() {
		if (pods.length === 0) return null;
		return section(t("Pods ({0})", pods.length), [
			el("table", { class: "x-table" }, [
				el("thead", {}, [el("tr", {}, [t("Name"), t("Status"), t("Restarts"), t("Age"), t("Node"), ""].map((text) => el("th", { text })))]),
				el("tbody", {}, pods.map((pod) =>
					el("tr", { class: "kb-pod", "data-name": pod.metadata.name, "data-health": health("pods", pod) }, [
						el("td", {}, [el("span", { class: "kb-dot" }), el("a", { href: "#", text: pod.metadata.name, onclick: (event) => (event.preventDefault(), kalem.call("open", { editor: "resource", context: data.context, namespace: data.namespace, kind: "pods", name: pod.metadata.name })) })]),
						el("td", { text: podStatus(pod) }),
						el("td", { text: String((pod.status?.containerStatuses ?? []).reduce((sum, each) => sum + (each.restartCount ?? 0), 0)) }),
						el("td", { text: age(pod.metadata.creationTimestamp) }),
						el("td", { text: pod.spec?.nodeName ?? "" }),
						el("td", { class: "kb-row-actions" }, [iconButton("list", t("Logs"), () => kalem.call("open", { editor: "logs", context: data.context, namespace: data.namespace, kind: "pods", name: pod.metadata.name }))]),
					]),
				)),
			]),
		]);
	}

	function dataSection(secret) {
		const entries = Object.entries(item.data ?? {});
		if (entries.length === 0) return section(t("Data"), [el("p", { class: "k-muted", text: t("Empty") })]);
		return section(t("Data"), entries.map(([key, value]) => {
			const visible = !secret || shownSecrets.has(key);
			const text = secret ? (visible ? decode(value) : "••••••••") : value;
			return el("div", { class: "kb-data", "data-key": key }, [
				el("div", { class: "kb-data-head" }, [
					el("strong", { class: "k-mono", text: key }),
					el("span", { class: "k-spacer" }),
					secret ? button(visible ? t("Hide") : t("Show"), () => (visible ? shownSecrets.delete(key) : shownSecrets.add(key), render()), "small ghost", "eye") : null,
					iconButton("copy", t("Copy"), () => copyText(secret ? decode(value) : value)),
				]),
				el("pre", { class: "x-pre kb-data-value", text }),
			]);
		}));
	}

	function links(urls) {
		if (urls.length === 0) return null;
		return el("span", { class: "kb-links" }, urls.map((url) => el("a", { href: "#", text: url, onclick: (event) => (event.preventDefault(), kalem.call("openUrl", url)) })));
	}

	function overview() {
		const meta = item.metadata ?? {};
		const owner = (meta.ownerReferences ?? []).map((each) => `${each.kind}/${each.name}`).join(", ");
		const rows = [
			[t("Namespace"), meta.namespace ?? "—"],
			[t("Created"), `${when(meta.creationTimestamp, kalem.language)} (${age(meta.creationTimestamp)})`],
			owner ? [t("Owner"), owner] : null,
			[t("Labels"), chips(meta.labels)],
		];
		const parts = [];
		if (data.kind === "pods") {
			rows.push([t("Status"), podStatus(item)], [t("Node"), item.spec?.nodeName ?? ""], [t("Pod IP"), item.status?.podIP ?? ""], [t("QoS class"), item.status?.qosClass ?? ""], [t("Service account"), item.spec?.serviceAccountName ?? ""]);
			parts.push(containerTable(), conditions(item.status?.conditions));
		} else if (["deployments", "statefulsets", "deploymentconfigs"].includes(data.kind)) {
			rows.push(
				[t("Replicas"), t("{0} wanted, {1} ready, {2} up to date, {3} available", item.spec?.replicas ?? 0, item.status?.readyReplicas ?? 0, item.status?.updatedReplicas ?? 0, item.status?.availableReplicas ?? 0)],
				[t("Strategy"), item.spec?.strategy?.type ?? item.spec?.updateStrategy?.type ?? ""],
				[t("Images"), (item.spec?.template?.spec?.containers ?? []).map((each) => each.image).join("\n")],
				[t("Selector"), chips(item.spec?.selector?.matchLabels ?? item.spec?.selector)],
			);
			parts.push(conditions(item.status?.conditions), podList());
		} else if (data.kind === "services") {
			rows.push([t("Type"), item.spec?.type ?? ""], [t("Cluster IP"), item.spec?.clusterIP ?? ""], [t("Ports"), (item.spec?.ports ?? []).map((port) => `${port.name ? `${port.name}: ` : ""}${port.port} → ${port.targetPort}/${port.protocol ?? "TCP"}${port.nodePort ? ` (node ${port.nodePort})` : ""}`).join("\n")], [t("Selector"), chips(item.spec?.selector)]);
			parts.push(podList());
		} else if (data.kind === "routes") {
			const url = `${item.spec?.tls ? "https" : "http"}://${item.spec?.host}${item.spec?.path ?? ""}`;
			rows.push([t("Address"), links([url])], [t("Service"), `${item.spec?.to?.name ?? ""}${item.spec?.port?.targetPort ? `:${item.spec.port.targetPort}` : ""}`], [t("TLS"), item.spec?.tls?.termination ?? t("none")]);
		} else if (data.kind === "ingresses") {
			const urls = (item.spec?.rules ?? []).flatMap((rule) => (rule.http?.paths ?? [{ path: "/" }]).map((path) => `${(item.spec?.tls ?? []).some((tls) => (tls.hosts ?? []).includes(rule.host)) ? "https" : "http"}://${rule.host ?? "*"}${path.path ?? "/"}`));
			rows.push([t("Addresses"), links(urls)], [t("Class"), item.spec?.ingressClassName ?? ""]);
		} else if (data.kind === "configmaps") parts.push(dataSection(false));
		else if (data.kind === "secrets") {
			rows.push([t("Type"), item.type ?? ""]);
			parts.push(dataSection(true));
		} else if (item.status) parts.push(conditions(item.status?.conditions));
		return el("div", { class: "kb-overview" }, [section(t("Summary"), [kv(rows)]), ...parts]);
	}

	function yamlView() {
		if (editing)
			return el("div", { class: "kb-yaml-edit" }, [
				el("textarea", { class: "k-textarea k-mono kb-yaml-area", spellcheck: "false", "aria-label": "YAML", value: draft, oninput: (event) => (draft = event.target.value) }),
			]);
		const pre = el("pre", { class: "k-code kb-yaml" });
		pre.append(highlightYaml(yaml));
		return pre;
	}

	function eventsView() {
		if (events.length === 0) return el("div", { class: "k-empty" }, [el("span", { text: t("No events (they are kept for about an hour).") })]);
		return el("table", { class: "x-table" }, [
			el("thead", {}, [el("tr", {}, [t("Type"), t("Reason"), t("Message"), t("Count"), t("Last seen")].map((text) => el("th", { text })))]),
			el("tbody", {}, events.map((event) => el("tr", { "data-health": event.type === "Warning" ? "warn" : "" }, [el("td", { text: event.type }), el("td", { text: event.reason }), el("td", { class: "kb-wide", text: event.message }), el("td", { text: String(event.count ?? 1) }), el("td", { text: age(event.lastTimestamp ?? event.eventTime) })]))),
		]);
	}

	async function switchTab(next) {
		tab = next;
		await load();
	}

	async function apply() {
		try {
			notice = await kalem.call("replace", { context: data.context, yaml: draft });
			editing = false;
			yaml = "";
			await load();
		} catch (failure) {
			error = failure.message;
			render();
		}
	}

	function render() {
		if (held(render)) return;
		if (!data) return;
		const definition = kind();
		const state = item ? health(data.kind, item) : "";
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar kb-head" }, [
				el("span", { class: `kb-dot`, "data-health": state }),
				el("span", { class: "k-badge", text: t(definition.title) }),
				el("strong", { class: "x-title kb-title", text: data.name }),
				el("span", { class: "k-muted k-small", text: `${data.namespace} · ${data.context}` }),
				readOnly ? el("span", { class: "k-badge warn", text: t("read-only") }) : null,
				el("span", { class: "k-spacer" }),
				definition.logs ? button(t("Logs"), () => open("logs"), "small ghost", "list") : null,
				definition.shell && item?.status?.phase === "Running" && !readOnly ? button(t("Shell"), () => open("shell", { container: (item.spec?.containers ?? []).length > 1 ? item.spec.containers[0].name : "" }), "small ghost", "terminal") : null,
				loading ? el("span", { class: "k-spinner" }) : iconButton("refresh", t("Refresh"), () => void load()),
			]),
			el("div", { class: "k-tabs kb-tabs", role: "tablist" }, [["overview", t("Overview")], ["yaml", "YAML"], ["describe", t("Describe")], ["events", t("Events")]].map(([id, label]) =>
				el("button", { class: "k-tab", type: "button", role: "tab", "aria-selected": String(tab === id), "data-tab": id, onclick: () => void switchTab(id), text: id === "yaml" && editing && tab !== "yaml" ? `${label} •` : label }),
			)),
			tab === "yaml"
				? el("div", { class: "kb-yaml-bar" }, [
						editing
							? [
									button(t("Apply"), () => void apply(), "small primary", "check", { disabled: readOnly }),
									button(t("Cancel"), () => ((editing = false), render()), "small ghost"),
									el("span", { class: "k-muted k-small", text: t("Replaces the resource as written (kubectl replace); it fails if someone changed it meanwhile.") }),
								]
							: [
									button(t("Edit"), () => ((editing = true), (draft = yaml), render()), "small", "edit", { disabled: readOnly || yaml === "", title: readOnly ? t("The context is read-only.") : "" }),
									button(t("Copy"), () => copyText(yaml), "small ghost", "copy"),
								],
					])
				: null,
			notice ? el("div", { class: "k-notice kb-notice", role: "status", text: notice }) : null,
			error ? el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("span", { text: error })]) : null,
			el("div", { class: "kb-content x-scroll" }, [
				!item && loading
					? el("div", { class: "k-empty" }, [el("span", { class: "k-spinner" })])
					: !item
						? null
						: tab === "overview"
							? overview()
							: tab === "yaml"
								? yamlView()
								: tab === "describe"
									? el("pre", { class: "k-code kb-describe", text: described })
									: eventsView(),
			]),
		);
	}

	kalem.onEditorData(async (next) => {
		if (data && ["context", "namespace", "kind", "name"].some((key) => data[key] !== next[key])) {
			editing = false;
			yaml = "";
		}
		data = next;
		await load();
	});
}
