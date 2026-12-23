import { button, confirmButton, el, held, icon, iconButton, mount } from "./dom.js";
import { settingsButton } from "./setup.js";
import { health, KINDS, kindOf, portsOf } from "./resources.js";

const GROUPS = ["Workloads", "Network", "Configuration", "Storage", "Cluster"];

export function startPane(kalem, t, app) {
	let contexts = [];
	let selected = { context: "", namespace: "", kind: "pods" };
	let cluster = null;
	let items = [];
	let loading = false;
	let error = "";
	let notice = "";
	let filter = "";
	let onlyProblems = false;
	let auto = true;
	let refreshSeconds = 10;
	let forwards = [];
	/** The row whose inline form is open: { name, form: "scale" | "forward" } */
	let inline = null;
	let customKind = "";
	let timer = null;
	let generation = 0;
	let started = false;

	const context = () => contexts.find((each) => each.name === selected.context) ?? null;
	const definition = () => kindOf(selected.kind);
	const readOnly = () => context()?.readOnly === true;

	/** The pane's first call, asked again a few times: a pane that is just (re)loaded can call before Kalem answers. */
	async function firstState() {
		for (let attempt = 1; ; attempt++) {
			try {
				return await kalem.call("state");
			} catch (failure) {
				if (attempt >= 5) throw failure;
				await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
			}
		}
	}

	async function start() {
		const state = await firstState();
		started = true;
		contexts = state.contexts;
		forwards = state.forwards;
		refreshSeconds = state.refreshSeconds;
		error = state.error ?? "";
		const saved = state.selected ?? {};
		const chosen = contexts.find((each) => each.name === saved.context) ?? contexts.find((each) => each.current) ?? contexts[0];
		selected = { context: chosen?.name ?? "", namespace: chosen?.name === saved.context ? saved.namespace : "", kind: saved.kind || "pods" };
		if (!KINDS.some((kind) => kind.id === selected.kind)) customKind = selected.kind;
		render();
		if (chosen) await openContext(selected.context, selected.namespace);
	}

	async function openContext(name, namespace = "") {
		selected = { ...selected, context: name, namespace };
		cluster = null;
		items = [];
		error = "";
		loading = true;
		render();
		try {
			cluster = await kalem.call("cluster", { context: name });
			if (!selected.namespace || (cluster.listed && selected.namespace !== "*" && !cluster.namespaces.includes(selected.namespace))) selected.namespace = cluster.namespace;
			if (!cluster.openshift && definition().openshift) selected.kind = "pods";
		} catch (failure) {
			loading = false;
			error = failure.message;
			render();
			return;
		}
		await load();
	}

	async function load({ quiet = false } = {}) {
		if (!selected.context || !cluster) return;
		const mine = ++generation;
		if (!quiet) {
			loading = true;
			error = "";
			render();
		}
		void kalem.call("select", selected);
		try {
			const next = await kalem.call("list", { context: selected.context, namespace: selected.namespace, kind: selected.kind });
			if (mine !== generation) return;
			items = next;
			error = "";
		} catch (failure) {
			if (mine !== generation) return;
			error = failure.message;
			if (!quiet) items = [];
		}
		loading = false;
		render();
	}

	function schedule() {
		clearInterval(timer);
		timer = setInterval(() => {
			if (!auto || loading || inline || document.visibilityState === "hidden") return;
			if (app.querySelector(".kb-table:hover")) return;
			void load({ quiet: true });
		}, Math.max(3, refreshSeconds) * 1000);
	}

	kalem.onMessage((message) => {
		if (message.type === "forwards") {
			forwards = message.forwards;
			render();
		} else if (message.type === "contexts") {
			contexts = message.contexts;
			render();
		} else if (message.type === "refresh") void load({ quiet: true });
	});
	kalem.onSettingsChanged(() => void start());

	async function act(item, what, extra = {}) {
		notice = "";
		try {
			const out = await kalem.call("action", { context: selected.context, namespace: item.metadata.namespace ?? selected.namespace, kind: selected.kind, name: item.metadata.name, action: what, ...extra });
			notice = out;
			inline = null;
			await load({ quiet: true });
		} catch (failure) {
			error = failure.message;
			render();
		}
	}

	const open = (editor, item, container) =>
		kalem.call("open", { editor, context: selected.context, namespace: item.metadata.namespace ?? selected.namespace, kind: selected.kind, name: item.metadata.name, container });

	// --- Parts ------------------------------------------------------------------------------

	function toolbar() {
		const ctx = context();
		const kinds = KINDS.filter((kind) => !kind.openshift || cluster?.openshift);
		return el("div", { class: "k-toolbar x-toolbar kb-toolbar" }, [
			el("label", { class: "kb-field" }, [
				el("span", { class: "k-muted k-small", text: t("Context") }),
				el("select", {
					class: "k-select kb-context",
					title: t("Context"), "aria-label": t("Context"),
					onchange: (event) => void openContext(event.target.value),
				}, contexts.map((each) => el("option", { value: each.name, selected: each.name === selected.context, text: `${each.name}${each.current ? " ●" : ""}` }))),
			]),
			ctx
				? el("button", {
						class: `k-button small ghost icon kb-lock${ctx.readOnly ? " on" : ""}`,
						type: "button",
						title: ctx.readOnly ? t("Read-only: nothing can be changed here. Click to allow changes.") : t("Changes are allowed. Click to make this context read-only."),
						"aria-label": t("Read-only"),
						"aria-pressed": String(ctx.readOnly),
						onclick: () => void kalem.call("setReadOnly", { context: ctx.name, value: !ctx.readOnly }),
					}, [icon("lock")])
				: null,
			cluster?.openshift ? el("span", { class: "k-badge info", text: "OpenShift" }) : null,
			el("label", { class: "kb-field" }, [
				el("span", { class: "k-muted k-small", text: cluster?.openshift ? t("Project") : t("Namespace") }),
				el("select", {
					class: "k-select kb-namespace",
					title: t("Namespace"), "aria-label": t("Namespace"),
					disabled: !cluster || definition().cluster,
					onchange: (event) => {
						selected.namespace = event.target.value;
						void load();
					},
				}, [
					...(cluster?.namespaces ?? []).map((name) => el("option", { value: name, selected: name === selected.namespace, text: name })),
					el("option", { value: "*", selected: selected.namespace === "*", text: t("All namespaces") }),
				]),
			]),
			el("label", { class: "kb-field" }, [
				el("span", { class: "k-muted k-small", text: t("Kind") }),
				el("select", {
					class: "k-select kb-kind",
					title: t("Kind"), "aria-label": t("Kind"),
					onchange: (event) => {
						if (event.target.value === "__other") {
							customKind = customKind || "";
							selected.kind = customKind || selected.kind;
							render();
							app.querySelector(".kb-custom")?.focus();
							return;
						}
						customKind = "";
						selected.kind = event.target.value;
						inline = null;
						void load();
					},
				}, [
					...GROUPS.map((group) =>
						el("optgroup", { label: t(group) }, kinds.filter((kind) => kind.group === group).map((kind) => el("option", { value: kind.id, selected: kind.id === selected.kind && !customKind, text: t(kind.title) }))),
					),
					el("option", { value: "__other", selected: Boolean(customKind) || !KINDS.some((kind) => kind.id === selected.kind), text: t("Other resource…") }),
				]),
			]),
			customKind || !KINDS.some((kind) => kind.id === selected.kind)
				? el("input", {
						class: "k-input k-mono kb-custom",
						"aria-label": t("Resource"),
						placeholder: "kafkatopics, certificates…",
						value: customKind || selected.kind,
						onkeydown: (event) => {
							if (event.key !== "Enter" || event.target.value.trim() === "") return;
							customKind = event.target.value.trim().toLowerCase();
							selected.kind = customKind;
							void load();
						},
					})
				: null,
			el("input", {
				class: "k-input kb-filter",
				type: "search",
				placeholder: t("Filter"),
				"aria-label": t("Filter the list"),
				value: filter,
				oninput: (event) => {
					filter = event.target.value;
					renderTable();
				},
			}),
			el("label", { class: "k-check k-small", title: t("Only the rows that are not running, not ready or short of replicas") }, [
				el("input", { type: "checkbox", checked: onlyProblems, onchange: (event) => ((onlyProblems = event.target.checked), renderTable()) }),
				el("span", { text: t("Problems") }),
			]),
			el("span", { class: "k-spacer" }),
			el("label", { class: "k-check k-small", title: t("Refresh every {0} seconds", refreshSeconds) }, [
				el("input", { type: "checkbox", checked: auto, onchange: (event) => (auto = event.target.checked) }),
				el("span", { text: t("Live") }),
			]),
			loading ? el("span", { class: "k-spinner" }) : iconButton("refresh", t("Refresh"), () => void load()),
		]);
	}

	function forwardStrip() {
		const mine = forwards.filter((each) => each.ready);
		if (mine.length === 0) return null;
		return el("div", { class: "kb-forwards" }, [
			icon("exchange"),
			...mine.map((each) =>
				el("span", { class: "kb-forward", "data-forward": each.id, title: `${each.context} · ${each.namespace}` }, [
					el("a", { href: "#", text: `localhost:${each.local}`, onclick: (event) => (event.preventDefault(), kalem.call("openUrl", `http://localhost:${each.local}`)) }),
					el("span", { class: "k-muted", text: `→ ${each.target}:${each.remote}` }),
					iconButton("close", t("Stop forwarding"), () => kalem.call("forwardStop", { id: each.id })),
				]),
			),
		]);
	}

	function scaleForm(item) {
		const input = el("input", { class: "k-input kb-replicas", type: "number", min: "0", value: String(item.spec?.replicas ?? 1), "aria-label": t("Replicas") });
		const go = () => act(item, "scale", { replicas: Number(input.value) });
		input.addEventListener("keydown", (event) => event.key === "Enter" && go());
		setTimeout(() => input.select(), 0);
		return el("span", { class: "kb-inline" }, [el("span", { class: "k-muted k-small", text: t("Replicas") }), input, button(t("Scale"), go, "small primary"), iconButton("close", t("Cancel"), () => ((inline = null), renderTable()))]);
	}

	function forwardForm(item) {
		const known = portsOf(item);
		const remote = known.length > 0
			? el("select", { class: "k-select kb-remote", "aria-label": t("Port") }, known.map((port) => el("option", { value: String(port.port), text: `${port.port}${port.name ? ` (${port.name})` : ""}` })))
			: el("input", { class: "k-input kb-remote", type: "number", min: "1", placeholder: "8080", "aria-label": t("Port") });
		const local = el("input", { class: "k-input kb-local", type: "number", min: "0", placeholder: t("any"), "aria-label": t("Local port") });
		const go = async () => {
			try {
				const started = await kalem.call("forwardStart", { context: selected.context, namespace: item.metadata.namespace ?? selected.namespace, kind: selected.kind, name: item.metadata.name, remote: remote.value, local: local.value });
				inline = null;
				notice = t("Forwarding localhost:{0} to {1}.", started.local, item.metadata.name);
				render();
			} catch (failure) {
				error = failure.message;
				render();
			}
		};
		return el("span", { class: "kb-inline" }, [el("span", { class: "k-muted k-small", text: t("Port") }), remote, el("span", { class: "k-muted k-small", text: t("on localhost") }), local, button(t("Forward"), go, "small primary"), iconButton("close", t("Cancel"), () => ((inline = null), renderTable()))]);
	}

	function actions(item) {
		const kind = definition();
		const name = item.metadata.name;
		if (inline?.name === name) return inline.form === "scale" ? scaleForm(item) : forwardForm(item);
		const locked = readOnly();
		const containers = item.spec?.containers ?? [];
		return el("span", { class: "x-actions kb-actions" }, [
			kind.logs ? button(t("Logs"), () => open("logs", item), "small ghost", "list") : null,
			kind.shell && !locked && item.status?.phase === "Running" ? iconButton("terminal", t("Shell"), () => open("shell", item, containers.length > 1 ? containers[0].name : "")) : null,
			kind.forward ? iconButton("exchange", t("Forward a port"), () => ((inline = { name, form: "forward" }), renderTable())) : null,
			!locked && kind.actions.includes("restart") ? confirmButton("refresh", t("Restart"), t("Restart?"), () => act(item, "restart")) : null,
			!locked && kind.actions.includes("scale") ? iconButton("scale", t("Scale"), () => ((inline = { name, form: "scale" }), renderTable())) : null,
			!locked && kind.actions.includes("run") ? confirmButton("play", t("Run now"), t("Run?"), () => act(item, "run")) : null,
			!locked && kind.actions.includes("delete") ? confirmButton("trash", kind.id === "pods" ? t("Delete (it is made again by its owner)") : t("Delete"), t("Delete?"), () => act(item, "delete")) : null,
		]);
	}

	function rows() {
		const kind = definition();
		const needle = filter.trim().toLowerCase();
		return items.filter((item) => {
			if (onlyProblems) {
				const state = health(kind.id, item);
				if (state !== "error" && state !== "warn") return false;
			}
			if (needle === "") return true;
			return [item.metadata?.name, item.metadata?.namespace, ...kind.columns.map(([, cell]) => cell(item))].some((value) => String(value ?? "").toLowerCase().includes(needle));
		});
	}

	/** The row opened last: its actions stay in sight. */
	let last = "";

	function tableView() {
		const kind = definition();
		const all = selected.namespace === "*" && !kind.cluster;
		const shown = rows();
		if (!loading && items.length === 0 && !error)
			return el("div", { class: "k-empty kb-empty" }, [el("span", { text: t("No {0} in {1}.", t(kind.title), selected.namespace === "*" ? t("any namespace") : selected.namespace) })]);
		if (items.length > 0 && shown.length === 0) return el("div", { class: "k-empty kb-empty" }, [el("span", { text: onlyProblems && !filter ? t("Nothing is wrong here.") : t("Nothing matches.") })]);
		return el("div", { class: "x-table-wrap kb-wrap" }, [
			el("table", { class: "x-table kb-table" }, [
				el("thead", {}, [
					el("tr", {}, [
						el("th", { text: t("Name") }),
						all ? el("th", { text: t("Namespace") }) : null,
						...kind.columns.map(([title]) => el("th", { text: t(title) })),
						el("th", { class: "kb-actions-head" }),
					]),
				]),
				el("tbody", {}, shown.map((item) =>
					el("tr", {
						class: "kb-row",
						"data-name": item.metadata.name,
						"data-health": health(kind.id, item),
						"aria-selected": String(last === item.metadata.name),
						onclick: (event) => {
							if (event.target.closest(".kb-actions, .kb-inline, button, input, select")) return;
							last = item.metadata.name;
							for (const row of app.querySelectorAll(".kb-row")) row.setAttribute("aria-selected", String(row.dataset.name === last));
							if (kind.id !== "events") void open("resource", item);
						},
					}, [
						el("td", { class: "kb-name" }, [el("span", { class: "kb-dot" }), el("span", { text: item.metadata.name })]),
						all ? el("td", { class: "k-muted", text: item.metadata.namespace ?? "" }) : null,
						...kind.columns.map(([title, cell]) => el("td", { class: `kb-cell${title === "Message" || title === "Images" ? " kb-wide" : ""}`, "data-column": title, text: String(cell(item) ?? "") })),
						el("td", { class: "kb-actions-cell" }, [actions(item)]),
					]),
				)),
			]),
		]);
	}

	function status() {
		const kind = definition();
		const counts = { ok: 0, warn: 0, error: 0 };
		for (const item of items) counts[health(kind.id, item)] = (counts[health(kind.id, item)] ?? 0) + 1;
		return el("div", { class: "kb-status k-small k-muted" }, [
			el("span", { text: t("{0} {1}", items.length, t(kind.title)) }),
			counts.warn ? el("span", { class: "kb-count warn", text: t("{0} waiting", counts.warn) }) : null,
			counts.error ? el("span", { class: "kb-count error", text: t("{0} failing", counts.error) }) : null,
			readOnly() ? el("span", { class: "k-badge warn", text: t("read-only") }) : null,
		]);
	}

	function renderTable() {
		if (held(renderTable)) return;
		const target = app.querySelector(".kb-body");
		if (!target) return render();
		const scroll = target.querySelector(".kb-wrap")?.scrollTop ?? 0;
		mount(target, tableView());
		const wrap = target.querySelector(".kb-wrap");
		if (wrap) wrap.scrollTop = scroll;
		app.querySelector(".kb-status")?.replaceWith(status());
	}

	function render() {
		if (held(render)) return;
		if (!started && !error) {
			mount(app, el("div", { class: "k-empty" }, [el("span", { class: "k-spinner" })]));
			return;
		}
		if (contexts.length === 0) {
			mount(
				app,
				el("div", { class: "k-empty" }, [
					el("div", { class: "k-empty-icon" }, [icon("grid")]),
					el("strong", { text: t("Kubernetes and OpenShift") }),
					el("p", { text: error || t("No context was found in the kubeconfig. Sign in to a cluster (oc login, az aks get-credentials, aws eks update-kubeconfig…) or set kubectl's path in the extension's settings.") }),
					el("div", { class: "kb-missing-actions" }, [settingsButton(t("Open settings")), button(t("Try again"), () => void start(), "primary small", "refresh")]),
				]),
			);
			return;
		}
		const focused = document.activeElement;
		const keep = focused?.classList.contains("kb-filter") ? "kb-filter" : focused?.classList.contains("kb-custom") ? "kb-custom" : null;
		mount(
			app,
			toolbar(),
			forwardStrip(),
			notice ? el("div", { class: "k-notice kb-notice", role: "status" }, [el("span", { class: "x-grow", text: notice }), iconButton("close", t("Close"), () => ((notice = ""), render()))]) : null,
			error ? el("div", { class: "k-notice error x-notice kb-error", role: "alert" }, [icon("alert"), el("span", { class: "x-grow", text: error })]) : null,
			el("div", { class: "kb-body" }, [loading && items.length === 0 ? el("div", { class: "k-empty kb-empty" }, [el("span", { class: "k-spinner" })]) : tableView()]),
			status(),
		);
		if (keep) {
			const input = app.querySelector(`.${keep}`);
			input?.focus();
			input?.setSelectionRange(input.value.length, input.value.length);
		}
	}

	render();
	schedule();
	void start().catch((failure) => {
		started = true;
		error = failure.message;
		render();
	});
}
