import { button, confirmButton, el, held, icon, iconButton, mount } from "./dom.js";
import { settingsButton } from "./setup.js";

export const statusHealth = (status) => (status === "deployed" ? "ok" : status === "failed" ? "error" : /^pending|uninstalling/.test(status ?? "") ? "warn" : "");

/** helm's times (Go's "2026-12-02 15:30:00.123456 +0300 +03") or ISO ones, as milliseconds. */
export function helmTime(text) {
	const value = String(text ?? "");
	const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))? ([+-]\d{2}):?(\d{2})/.exec(value);
	if (match) return Date.parse(`${match[1]}T${match[2]}.${(match[3] ?? "0").padEnd(3, "0").slice(0, 3)}${match[4]}:${match[5]}`);
	return Date.parse(value);
}

export function since(text, language) {
	const time = helmTime(text);
	if (Number.isNaN(time)) return String(text ?? "");
	const seconds = Math.round((time - Date.now()) / 1000);
	const format = new Intl.RelativeTimeFormat(language, { numeric: "auto" });
	const abs = Math.abs(seconds);
	if (abs < 60) return format.format(seconds, "second");
	if (abs < 3600) return format.format(Math.round(seconds / 60), "minute");
	if (abs < 86_400) return format.format(Math.round(seconds / 3600), "hour");
	return format.format(Math.round(seconds / 86_400), "day");
}

export function startPane(kalem, t, app) {
	let contexts = [];
	let selected = { context: null, namespace: "", view: "releases" };
	let cluster = null;
	let version = "";
	let releases = [];
	let repos = null;
	let results = [];
	let charts = null;
	/** The view was picked here: a state that answers late does not undo it. */
	let picked = false;
	let query = "";
	let asked = 0;
	let filter = "";
	let loading = false;
	let error = "";
	let notice = "";
	/** What is typed for the repository being added, or null. */
	let adding = null;
	/** Why the helm program itself cannot be run. */
	let missing = "";
	let last = "";
	const checks = new Map();

	const context = () => contexts.find((each) => each.name === selected.context) ?? null;
	const readOnly = () => context()?.readOnly === true;
	const target = () => ({ context: selected.context, namespace: selected.namespace });

	async function guarded(work, { quiet = false } = {}) {
		if (!quiet) {
			loading = true;
			error = "";
			render();
		}
		try {
			return await work();
		} catch (failure) {
			error = failure.message;
			return null;
		} finally {
			loading = false;
			render();
		}
	}

	async function start() {
		const state = await kalem.call("state");
		contexts = state.contexts;
		version = state.version;
		missing = state.error;
		const saved = state.selected ?? {};
		const chosen = contexts.find((each) => each.name === saved.context) ?? contexts.find((each) => each.current) ?? contexts[0];
		selected = { context: chosen?.name ?? null, namespace: chosen?.name === saved.context ? saved.namespace : "", view: picked ? selected.view : saved.view || "releases" };
		render();
		if (!missing) await openContext(selected.context, selected.namespace);
	}

	let opened = 0;
	async function openContext(name, namespace = "") {
		const mine = ++opened;
		selected = { ...selected, context: name, namespace };
		cluster = null;
		// The rows of the cluster left behind go at once: their buttons would act on the new one.
		releases = [];
		await guarded(async () => {
			const found = await kalem.call("cluster", { context: name });
			if (mine !== opened) return;
			cluster = found;
			if (!selected.namespace || (selected.namespace !== "*" && !cluster.namespaces.includes(selected.namespace))) selected.namespace = cluster.namespace;
		});
		if (mine === opened) await load();
	}

	/** Only the latest search is shown: an answer that comes after a newer one is dropped. */
	async function search() {
		const mine = ++asked;
		const found = await kalem.call("search", { query });
		if (mine === asked) results = found;
	}

	let loads = 0;
	async function load({ quiet = false } = {}) {
		const mine = ++loads;
		void kalem.call("select", selected);
		if (selected.view === "releases" && cluster) await guarded(async () => {
			const found = await kalem.call("releases", target());
			if (mine === loads) releases = found;
		}, { quiet });
		else if (selected.view === "charts") await guarded(async () => {
			repos = await kalem.call("repos");
			if (repos.length > 0) await search();
		}, { quiet });
		else if (selected.view === "local") await guarded(async () => (charts = await kalem.call("localCharts")), { quiet });
	}

	kalem.onMessage((message) => {
		if (message.type === "changed" && selected.view === "releases") void load({ quiet: true });
		else if (message.type === "contexts") {
			contexts = message.contexts;
			render();
		}
	});
	kalem.onSettingsChanged(() => void start());

	async function releaseAction(name, ...args) {
		notice = "";
		const out = await guarded(() => kalem.call(name, ...args));
		if (out !== null) {
			notice = out;
			await load({ quiet: true });
		}
	}

	// --- Releases ------------------------------------------------------------------------------

	function releasesView() {
		const needle = filter.trim().toLowerCase();
		const shown = releases.filter((each) => !needle || `${each.name} ${each.chart} ${each.status} ${each.namespace}`.toLowerCase().includes(needle));
		if (!loading && releases.length === 0 && !error)
			return el("div", { class: "k-empty" }, [
				el("div", { class: "k-empty-icon" }, [icon("anchor")]),
				el("strong", { text: t("No Helm release in {0}", selected.namespace === "*" ? t("any namespace") : selected.namespace) }),
				el("p", { text: t("Install one from a repository (Charts) or from a chart in this folder.") }),
			]);
		const all = selected.namespace === "*";
		return el("div", { class: "x-table-wrap hm-wrap" }, [
			el("table", { class: "x-table hm-table" }, [
				el("thead", {}, [el("tr", {}, [t("Name"), all ? t("Namespace") : null, t("Revision"), t("Status"), t("Chart"), t("App version"), t("Updated"), ""].filter((text) => text !== null).map((text) => el("th", { text })))]),
				el("tbody", {}, shown.map((each) => {
					const previous = Number(each.revision) - 1;
					return el("tr", {
						class: "hm-row",
						"data-release": each.name,
						"data-health": statusHealth(each.status),
						tabindex: "0",
						"aria-selected": String(last === each.name),
						onclick: (event) => {
							if (event.target.closest("button")) return;
							last = each.name;
							for (const row of app.querySelectorAll(".hm-row")) row.setAttribute("aria-selected", String(row.dataset.release === last));
							void kalem.call("open", { editor: "release", context: selected.context, namespace: each.namespace, release: each.name });
						},
					}, [
						el("td", { class: "hm-name" }, [el("span", { class: "hm-dot" }), el("span", { text: each.name })]),
						all ? el("td", { class: "k-muted", text: each.namespace }) : null,
						el("td", { "data-column": "revision", text: String(each.revision) }),
						el("td", { "data-column": "status" }, [el("span", { class: `hm-status`, "data-status": each.status, text: each.status })]),
						el("td", { class: "k-mono", "data-column": "chart", text: each.chart }),
						el("td", { text: each.app_version ?? "" }),
						el("td", { class: "k-muted", title: each.updated, text: since(each.updated, kalem.language) }),
						el("td", { class: "hm-actions-cell" }, [
							el("span", { class: "x-actions hm-actions" }, [
								!readOnly() && previous >= 1 ? confirmButton("undo", t("Roll back to revision {0}", previous), t("Roll back?"), () => releaseAction("rollback", { ...target(), namespace: each.namespace, release: each.name, revision: previous })) : null,
								!readOnly() ? confirmButton("trash", t("Uninstall"), t("Uninstall?"), () => releaseAction("uninstall", { ...target(), namespace: each.namespace, release: each.name })) : null,
							]),
						]),
					]);
				})),
			]),
		]);
	}

	// --- Charts from repositories --------------------------------------------------------------

	function repoForm() {
		const values = adding;
		const input = (key, label, extra = {}) => el("input", { class: "k-input", "aria-label": label, placeholder: label, value: values[key], oninput: (event) => (values[key] = event.target.value), ...extra });
		const add = async () => {
			if (!values.name.trim() || !values.url.trim()) return;
			const out = await guarded(() => kalem.call("repoAdd", values));
			if (out !== null) {
				notice = out;
				adding = null;
				await load({ quiet: true });
			}
		};
		return el("div", { class: "hm-repo-form" }, [
			input("name", t("Name"), { class: "k-input hm-repo-name" }),
			input("url", "https://charts.example.com", { class: "k-input k-mono hm-repo-url", "aria-label": t("Address") }),
			input("username", t("User (optional)")),
			input("password", t("Password (optional)"), { type: "password" }),
			button(t("Add"), add, "primary small", "plus"),
			button(t("Cancel"), () => ((adding = null), render()), "ghost small"),
		]);
	}

	function chartsView() {
		if (repos === null) return el("div", { class: "k-empty" }, [el("span", { class: "k-spinner" })]);
		const install = (chart) => kalem.call("open", { editor: "install", context: selected.context, namespace: selected.namespace === "*" ? cluster?.namespace : selected.namespace, chart: chart.name, version: chart.version });
		return el("div", { class: "hm-charts" }, [
			el("div", { class: "hm-repos" }, [
				el("span", { class: "k-muted k-small", text: t("Repositories") }),
				...repos.map((repo) =>
					el("span", { class: "hm-repo", "data-repo": repo.name, title: repo.url }, [
						el("span", { text: repo.name }),
						confirmButton("close", t("Remove {0}", repo.name), t("Remove?"), async () => {
							await guarded(() => kalem.call("repoRemove", { name: repo.name }));
							await load({ quiet: true });
						}),
					]),
				),
				adding || repos.length === 0 ? null : button(t("Add a repository"), () => ((adding = { name: "", url: "", username: "", password: "" }), render()), "small ghost", "plus"),
				repos.length > 0 ? button(t("Update"), async () => {
					const out = await guarded(() => kalem.call("repoUpdate"));
					if (out !== null) notice = t("The repositories are up to date.");
					await load({ quiet: true });
				}, "small ghost", "refresh", { title: t("helm repo update: fetch the latest charts of each repository") }) : null,
			]),
			adding ? repoForm() : null,
			repos.length === 0
				? el("div", { class: "k-empty" }, [
						el("div", { class: "k-empty-icon" }, [icon("package")]),
						el("strong", { text: t("No chart repository yet") }),
						el("p", { text: t("Add your company's chart repository, or a public one such as bitnami (https://charts.bitnami.com/bitnami).") }),
						adding ? null : button(t("Add a repository"), () => ((adding = { name: "", url: "", username: "", password: "" }), render()), "primary", "plus"),
					])
				: el("div", { class: "x-table-wrap hm-wrap" }, [
						el("div", { class: "hm-search" }, [
							el("input", {
								class: "k-input hm-query",
								type: "search",
								placeholder: t("Search charts"),
								"aria-label": t("Search charts"),
								value: query,
								oninput: (event) => (query = event.target.value),
								onkeydown: async (event) => {
									if (event.key !== "Enter") return;
									await guarded(search);
									app.querySelector(".hm-query")?.focus();
								},
							}),
						]),
						el("table", { class: "x-table hm-table" }, [
							el("thead", {}, [el("tr", {}, [t("Chart"), t("Version"), t("App version"), t("Description"), ""].map((text) => el("th", { text })))]),
							el("tbody", {}, results.map((chart) =>
								el("tr", { class: "hm-chart", "data-chart": chart.name }, [
									el("td", { class: "k-mono", text: chart.name }),
									el("td", { text: chart.version }),
									el("td", { text: chart.app_version ?? "" }),
									el("td", { class: "hm-wide k-muted", text: chart.description ?? "" }),
									el("td", { class: "hm-actions-cell" }, [button(t("Install…"), () => install(chart), "small", "download")]),
								]),
							)),
						]),
					]),
		]);
	}

	// --- Charts in the open folders -------------------------------------------------------------

	async function check(chart, what) {
		checks.set(chart.path, { busy: what });
		render();
		try {
			checks.set(chart.path, { what, ...(await kalem.call(what, { path: chart.path })) });
		} catch (failure) {
			checks.set(chart.path, { what, ok: false, text: failure.message });
		}
		render();
	}

	function localView() {
		if (charts === null) return el("div", { class: "k-empty" }, [el("span", { class: "k-spinner" })]);
		if (charts.length === 0)
			return el("div", { class: "k-empty" }, [
				el("div", { class: "k-empty-icon" }, [icon("folder")]),
				el("strong", { text: t("No Helm chart in the open folders") }),
				el("p", { text: t("A folder with a Chart.yaml is a chart: open the project that holds one.") }),
			]);
		return el("div", { class: "hm-local x-scroll" }, charts.map((chart) => {
			const result = checks.get(chart.path);
			return el("section", { class: "hm-local-chart", "data-chart": chart.name }, [
				el("div", { class: "hm-local-head" }, [
					icon("package"),
					el("strong", { text: chart.name }),
					el("span", { class: "k-badge", text: chart.version }),
					chart.appVersion ? el("span", { class: "k-muted k-small", text: t("app {0}", chart.appVersion) }) : null,
					el("span", { class: "k-muted k-small k-mono hm-path", title: chart.path, text: chart.path }),
					el("span", { class: "k-spacer" }),
					button(t("Lint"), () => check(chart, "lint"), "small ghost", "check2"),
					button(t("Template"), () => kalem.call("open", { editor: "template", path: chart.path, namespace: selected.namespace }), "small ghost", "list"),
					chart.hasDependencies ? button(t("Update dependencies"), () => check(chart, "dependencyUpdate"), "small ghost", "download") : null,
					button(t("Install…"), () => kalem.call("open", { editor: "install", context: selected.context, namespace: selected.namespace === "*" ? cluster?.namespace : selected.namespace, path: chart.path }), "small", "anchor"),
				]),
				chart.description ? el("p", { class: "k-muted k-small hm-description", text: chart.description }) : null,
				result?.busy
					? el("div", { class: "x-progress" }, [el("span", { class: "k-spinner" }), el("span", { text: result.busy === "lint" ? t("helm lint…") : t("helm dependency update…") })])
					: result
						? el("div", { class: `hm-check ${result.ok ? "ok" : "error"}`, role: "status" }, [
								el("strong", { text: result.ok ? (result.what === "lint" ? t("Lint passed") : t("Dependencies updated")) : result.what === "lint" ? t("Lint found problems") : t("Failed") }),
								el("pre", { class: "x-pre", text: result.text }),
							])
						: null,
			]);
		}));
	}

	// --- The pane ------------------------------------------------------------------------------

	function toolbar() {
		const ctx = context();
		return el("div", { class: "k-toolbar x-toolbar hm-toolbar" }, [
			el("label", { class: "hm-field" }, [
				el("span", { class: "k-muted k-small", text: t("Context") }),
				el("select", { class: "k-select hm-context", title: t("Context"), "aria-label": t("Context"), onchange: (event) => void openContext(event.target.value) }, contexts.map((each) => el("option", { value: each.name, selected: each.name === selected.context, text: `${each.label ?? each.name}${each.current && each.name ? " ●" : ""}` }))),
			]),
			ctx
				? el("button", {
						class: `k-button small ghost icon hm-lock${ctx.readOnly ? " on" : ""}`,
						type: "button",
						title: ctx.readOnly ? t("Read-only: nothing can be installed, upgraded, rolled back or uninstalled here. Click to allow changes.") : t("Changes are allowed. Click to make this context read-only."),
						"aria-label": t("Read-only"),
						"aria-pressed": String(ctx.readOnly),
						onclick: () => void kalem.call("setReadOnly", { context: ctx.name, value: !ctx.readOnly }),
					}, [icon("lock")])
				: null,
			el("label", { class: "hm-field" }, [
				el("span", { class: "k-muted k-small", text: t("Namespace") }),
				el("select", {
					class: "k-select hm-namespace",
					title: t("Namespace"), "aria-label": t("Namespace"),
					disabled: !cluster,
					onchange: (event) => {
						selected.namespace = event.target.value;
						void load();
					},
				}, [...(cluster?.namespaces ?? []).map((name) => el("option", { value: name, selected: name === selected.namespace, text: name })), el("option", { value: "*", selected: selected.namespace === "*", text: t("All namespaces") })]),
			]),
			el("div", { class: "k-segmented" }, [["releases", t("Releases")], ["charts", t("Charts")], ["local", t("In this folder")]].map(([id, text]) =>
				el("button", {
					type: "button",
					"aria-pressed": String(selected.view === id),
					"data-view": id,
					onclick: () => {
						selected.view = id;
						picked = true;
						error = "";
						notice = "";
						void load();
					},
					text,
				}),
			)),
			selected.view === "releases" ? el("input", { class: "k-input hm-filter", type: "search", placeholder: t("Filter"), "aria-label": t("Filter the releases"), value: filter, oninput: (event) => ((filter = event.target.value), render(), app.querySelector(".hm-filter")?.focus()) }) : null,
			el("span", { class: "k-spacer" }),
			version ? el("span", { class: "k-muted k-small", title: t("The helm program in use"), text: `helm ${version.replace(/^v/, "").split("+")[0]}` }) : null,
			loading ? el("span", { class: "k-spinner" }) : iconButton("refresh", t("Refresh"), () => void load()),
		]);
	}

	function render() {
		if (held(render)) return;
		if (missing) {
			mount(
				app,
				el("div", { class: "k-empty hm-missing", role: "alert" }, [
					el("div", { class: "k-empty-icon" }, [icon("anchor")]),
					el("strong", { text: t("Helm is not ready") }),
					el("p", { text: missing }),
					el("div", { class: "hm-missing-actions" }, [settingsButton(t("Open settings")), button(t("Try again"), () => void start(), "small", "refresh")]),
				]),
			);
			return;
		}
		const focused = document.activeElement?.classList?.contains("hm-filter");
		mount(
			app,
			toolbar(),
			notice ? el("div", { class: "k-notice hm-notice", role: "status" }, [el("span", { class: "x-grow", text: notice }), iconButton("close", t("Close"), () => ((notice = ""), render()))]) : null,
			error ? el("div", { class: "k-notice error x-notice hm-error", role: "alert" }, [icon("alert"), el("span", { class: "x-grow", text: error })]) : null,
			el("div", { class: "hm-body" }, [selected.view === "charts" ? chartsView() : selected.view === "local" ? localView() : releasesView()]),
		);
		if (focused) {
			const input = app.querySelector(".hm-filter");
			input?.focus();
			input?.setSelectionRange(input.value.length, input.value.length);
		}
	}

	render();
	void start().catch((failure) => {
		error = failure.message;
		render();
	});
}
