import { button, confirmButton, confirmTextButton, copyText, el, held, icon, iconButton, mount, when } from "./dom.js";
import { changeCount, diffLines, hunks } from "./diff.js";
import { since, statusHealth } from "./pane.js";
import { highlightYaml } from "./yaml.js";

/** Changed lines of two texts, with a few around them. */
export function diffView(t, before, after, { empty } = {}) {
	const lines = diffLines(before, after);
	const { added, removed } = changeCount(lines);
	if (added === 0 && removed === 0) return el("div", { class: "k-notice hm-same", text: empty ?? t("No difference.") });
	return el("div", { class: "hm-diff" }, [
		el("div", { class: "hm-diff-count k-small" }, [el("span", { class: "hm-added", text: `+${added}` }), el("span", { class: "hm-removed", text: `−${removed}` })]),
		el("pre", { class: "hm-diff-lines" }, hunks(lines).map((line) =>
			line.type === "gap"
				? el("div", { class: "hm-gap", text: t("… {0} unchanged lines …", line.count) })
				: el("div", { class: `hm-line ${line.type}` }, [
						el("span", { class: "hm-num", text: line.left ? String(line.left) : "" }),
						el("span", { class: "hm-num", text: line.right ? String(line.right) : "" }),
						el("span", { class: "hm-sign", text: line.type === "add" ? "+" : line.type === "remove" ? "−" : " " }),
						el("span", { text: line.text || " " }),
					]),
		)),
	]);
}

const yamlBlock = (text) => {
	const pre = el("pre", { class: "k-code hm-yaml" });
	pre.append(highlightYaml(text));
	return pre;
};

/** A release's tab: what is installed, its values (edited and upgraded), manifest and history. */
export function startRelease(kalem, t, app) {
	let data = null;
	let tab = "overview";
	let info = null;
	let revisions = [];
	let userValues = "";
	let allValues = "";
	let showAll = false;
	let manifestText = "";
	let readOnly = true;
	let loading = false;
	let error = "";
	let notice = "";
	/** The upgrade being prepared: { values, chart, version, sources, preview, busy } */
	let upgrade = null;
	/** A revision compared with the current one: { revision, before } */
	let compared = null;

	const target = () => ({ context: data.context, namespace: data.namespace, release: data.release });

	async function load() {
		loading = true;
		error = "";
		render();
		try {
			readOnly = await kalem.call("readOnly", { context: data.context });
			info = await kalem.call("status", target());
			if (tab === "values" || tab === "overview") {
				userValues = await kalem.call("values", target());
				if (showAll) allValues = await kalem.call("values", { ...target(), all: true });
			}
			if (tab === "manifest" || upgrade) manifestText = await kalem.call("manifest", target());
			if (tab === "history") revisions = await kalem.call("history", target());
		} catch (failure) {
			error = failure.message;
		}
		loading = false;
		render();
	}

	async function startUpgrade() {
		const chartName = `${info?.chart?.metadata?.name ?? ""}`;
		// Read now: those on the screen may be from before a rollback.
		loading = true;
		error = "";
		render();
		try {
			userValues = await kalem.call("values", target());
		} catch (failure) {
			error = failure.message;
		}
		loading = false;
		if (error) return render();
		upgrade = { values: userValues.trim() === "null" ? "" : userValues, chart: "", version: "", sources: [], preview: null, busy: "" };
		render();
		try {
			const sources = await kalem.call("chartSources", { chart: chartName });
			upgrade.sources = sources;
			upgrade.chart = sources[0]?.chart ?? "";
			upgrade.version = sources[0]?.version ?? "";
			manifestText = await kalem.call("manifest", target());
		} catch (failure) {
			error = failure.message;
		}
		render();
	}

	async function runUpgrade(dryRun) {
		upgrade.busy = dryRun ? "preview" : "upgrade";
		error = "";
		render();
		try {
			const result = await kalem.call("upgrade", { ...target(), chart: upgrade.chart, version: upgrade.version, values: upgrade.values, dryRun });
			if (dryRun) upgrade.preview = result.manifest;
			else {
				notice = t("Upgraded: revision {0}, {1}.", result.revision, result.status);
				upgrade = null;
				await load();
				return;
			}
		} catch (failure) {
			error = failure.message;
		}
		if (upgrade) upgrade.busy = "";
		render();
	}

	async function compare(revision) {
		compared = { revision, before: null };
		render();
		try {
			const [before, now] = await Promise.all([kalem.call("manifest", { ...target(), revision }), kalem.call("manifest", target())]);
			compared = { revision, before, now };
		} catch (failure) {
			error = failure.message;
			compared = null;
		}
		render();
	}

	async function rollback(revision) {
		try {
			notice = await kalem.call("rollback", { ...target(), revision });
			compared = null;
			await load();
		} catch (failure) {
			error = failure.message;
			render();
		}
	}

	// --- Views -------------------------------------------------------------------------------

	function overview() {
		const meta = info.chart?.metadata ?? {};
		const rows = [
			[t("Status"), el("span", { class: "hm-status", "data-status": info.info?.status, text: info.info?.status })],
			[t("Revision"), String(info.version)],
			[t("Chart"), `${meta.name} ${meta.version}`],
			[t("App version"), meta.appVersion ?? "—"],
			[t("Namespace"), info.namespace],
			[t("First deployed"), when(info.info?.first_deployed, kalem.language)],
			[t("Last deployed"), `${when(info.info?.last_deployed, kalem.language)} (${since(info.info?.last_deployed, kalem.language)})`],
			info.info?.description ? [t("Description"), info.info.description] : null,
			meta.description ? [t("About the chart"), meta.description] : null,
		];
		return el("div", { class: "hm-overview" }, [
			el("table", { class: "x-table hm-kv" }, [el("tbody", {}, rows.filter(Boolean).map(([name, value]) => el("tr", {}, [el("th", { text: name }), el("td", {}, [value instanceof Node ? value : el("span", { text: String(value ?? "") })])])))]),
			info.info?.notes ? el("section", { class: "hm-section" }, [el("h3", { class: "k-section-title", text: t("Notes") }), el("pre", { class: "x-pre hm-notes", text: info.info.notes })]) : null,
		]);
	}

	function upgradeView() {
		const sources = upgrade.sources;
		return el("div", { class: "hm-upgrade" }, [
			el("div", { class: "hm-upgrade-bar" }, [
				el("label", { class: "hm-field" }, [
					el("span", { class: "k-muted k-small", text: t("Chart") }),
					el("input", {
						class: "k-input k-mono hm-chart-input",
						"aria-label": t("Chart to upgrade with"),
						list: "hm-sources",
						placeholder: "repo/chart, or a folder",
						value: upgrade.chart,
						oninput: (event) => {
							upgrade.chart = event.target.value;
							upgrade.preview = null;
						},
					}),
					el("datalist", { id: "hm-sources" }, sources.map((source) => el("option", { value: source.chart, text: source.label }))),
				]),
				el("label", { class: "hm-field" }, [
					el("span", { class: "k-muted k-small", text: t("Version") }),
					el("input", { class: "k-input hm-version-input", "aria-label": t("Chart version"), placeholder: t("latest"), value: upgrade.version, oninput: (event) => ((upgrade.version = event.target.value), (upgrade.preview = null)) }),
				]),
				el("span", { class: "k-spacer" }),
				button(t("Preview changes"), () => void runUpgrade(true), "small", "diff", { disabled: Boolean(upgrade.busy) }),
				confirmTextButton(t("Upgrade"), t("Upgrade?"), () => void runUpgrade(false), { iconName: "anchor", disabled: Boolean(upgrade.busy) || !upgrade.chart }),
				button(t("Cancel"), () => ((upgrade = null), render()), "small ghost"),
			]),
			sources.length === 0 && !upgrade.chart ? el("p", { class: "k-muted k-small", text: t("Where is the chart? Its repository was not found among yours and no chart of that name is in the open folders: write repo/chart or a folder.") }) : null,
			el("div", { class: "hm-split" }, [
				el("div", { class: "hm-pane" }, [
					el("h3", { class: "k-section-title", text: t("Values") }),
					el("textarea", { class: "k-textarea k-mono hm-values-area", spellcheck: "false", "aria-label": t("Values to upgrade with"), value: upgrade.values, oninput: (event) => ((upgrade.values = event.target.value), (upgrade.preview = null)) }),
				]),
				el("div", { class: "hm-pane" }, [
					el("h3", { class: "k-section-title", text: t("What changes") }),
					upgrade.busy
						? el("div", { class: "x-progress" }, [el("span", { class: "k-spinner" }), el("span", { text: upgrade.busy === "preview" ? t("helm upgrade --dry-run…") : t("Upgrading…") })])
						: upgrade.preview === null
							? el("p", { class: "k-muted k-small", text: t("Preview the changes to see what the cluster gets, before upgrading.") })
							: diffView(t, manifestText, upgrade.preview, { empty: t("The manifest stays as it is.") }),
				]),
			]),
		]);
	}

	function valuesView() {
		if (upgrade) return upgradeView();
		const text = showAll ? allValues : userValues;
		return el("div", { class: "hm-values" }, [
			el("div", { class: "hm-upgrade-bar" }, [
				el("div", { class: "k-segmented" }, [[false, t("Set at install")], [true, t("All, with the chart's defaults")]].map(([value, label]) =>
					el("button", { type: "button", "aria-pressed": String(showAll === value), onclick: async () => ((showAll = value), await load()), text: label }),
				)),
				el("span", { class: "k-spacer" }),
				iconButton("copy", t("Copy"), () => copyText(text)),
				button(t("Edit and upgrade…"), () => void startUpgrade(), "small primary", "edit", { disabled: readOnly, title: readOnly ? t("The context is read-only.") : "" }),
			]),
			text.trim() === "" || text.trim() === "null" ? el("p", { class: "k-muted", text: t("Installed with the chart's defaults only.") }) : yamlBlock(text),
		]);
	}

	function historyView() {
		const current = Number(info?.version);
		return el("div", { class: "hm-history" }, [
			el("table", { class: "x-table hm-table" }, [
				el("thead", {}, [el("tr", {}, [t("Revision"), t("Status"), t("Chart"), t("App version"), t("Updated"), t("Description"), ""].map((text) => el("th", { text })))]),
				el("tbody", {}, revisions.map((each) =>
					el("tr", { class: "hm-revision", "data-revision": String(each.revision), "data-health": statusHealth(each.status), "aria-current": each.revision === current ? "true" : null }, [
						el("td", {}, [el("span", { class: "hm-dot" }), el("span", { text: String(each.revision) })]),
						el("td", {}, [el("span", { class: "hm-status", "data-status": each.status, text: each.status })]),
						el("td", { class: "k-mono", text: each.chart }),
						el("td", { text: each.app_version ?? "" }),
						el("td", { class: "k-muted", title: each.updated, text: since(each.updated, kalem.language) }),
						el("td", { class: "hm-wide", text: each.description ?? "" }),
						el("td", { class: "hm-actions-cell" }, each.revision === current ? [el("span", { class: "k-badge ok", text: t("current") })] : [
							button(t("Compare"), () => void compare(each.revision), "small ghost", "diff"),
							readOnly ? null : confirmButton("undo", t("Roll back to revision {0}", each.revision), t("Roll back?"), () => void rollback(each.revision)),
						]),
					]),
				)),
			]),
			compared
				? el("section", { class: "hm-section hm-compare" }, [
						el("div", { class: "hm-upgrade-bar" }, [el("h3", { class: "k-section-title", text: t("Revision {0} → current ({1})", compared.revision, current) }), el("span", { class: "k-spacer" }), iconButton("close", t("Close"), () => ((compared = null), render()))]),
						compared.before === null ? el("span", { class: "k-spinner" }) : diffView(t, compared.before, compared.now),
					])
				: null,
		]);
	}

	function render() {
		if (held(render)) return;
		if (!data) return;
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar hm-head" }, [
				el("span", { class: "hm-dot", "data-health": statusHealth(info?.info?.status) }),
				icon("anchor"),
				el("strong", { class: "x-title", text: data.release }),
				info ? el("span", { class: "k-badge", text: `${info.chart?.metadata?.name} ${info.chart?.metadata?.version}` }) : null,
				el("span", { class: "k-muted k-small", text: `${data.namespace} · ${data.context || t("current context")}` }),
				readOnly ? el("span", { class: "k-badge warn", text: t("read-only") }) : null,
				el("span", { class: "k-spacer" }),
				loading ? el("span", { class: "k-spinner" }) : iconButton("refresh", t("Refresh"), () => void load()),
			]),
			el("div", { class: "k-tabs hm-tabs", role: "tablist" }, [["overview", t("Overview")], ["values", t("Values")], ["manifest", t("Manifest")], ["history", t("History")]].map(([id, label]) =>
				el("button", { class: "k-tab", type: "button", role: "tab", "data-tab": id, "aria-selected": String(tab === id), onclick: async () => ((tab = id), await load()), text: label }),
			)),
			notice ? el("div", { class: "k-notice hm-notice", role: "status", text: notice }) : null,
			error ? el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("pre", { class: "hm-error-text", text: error })]) : null,
			el("div", { class: "hm-content x-scroll" }, [
				!info
					? loading
						? el("div", { class: "k-empty" }, [el("span", { class: "k-spinner" })])
						: null
					: tab === "values"
						? valuesView()
						: tab === "manifest"
							? el("div", {}, [el("div", { class: "hm-upgrade-bar" }, [el("span", { class: "k-spacer" }), iconButton("copy", t("Copy"), () => copyText(manifestText))]), yamlBlock(manifestText)])
							: tab === "history"
								? historyView()
								: overview(),
			]),
		);
	}

	kalem.onMessage((message) => {
		if (message.type === "changed" && data && !upgrade) void load();
	});
	kalem.onEditorData(async (next) => {
		data = next;
		await load();
	});
}
