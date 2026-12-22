import { el, held, icon, iconButton, mount, when } from "./dom.js";
import { seriesName } from "./promql.js";

const stateClass = (state) => {
	const lower = String(state).toLowerCase();
	return lower === "firing" || lower === "alerting" || lower === "down" || lower === "err" ? "error" : lower === "pending" || lower === "unknown" ? "warn" : "ok";
};

/** Alerts, alerting rules and scrape targets of a connection, in a tab. */
export function startStatus(kalem, t, app) {
	let target = null;
	let tab = "alerts";
	let data = null;
	let error = "";
	let loading = false;
	let onlyProblems = false;

	kalem.onEditorData(async (input) => {
		target = input;
		tab = input.tab ?? "alerts";
		await load();
	});

	async function load() {
		loading = true;
		error = "";
		data = null;
		render();
		try {
			data = await kalem.call(tab, { id: target.id });
		} catch (failure) {
			error = failure.message;
			data = null;
		}
		loading = false;
		render();
	}

	const badge = (state) => el("span", { class: `k-badge ${stateClass(state)}`, text: String(state).toLowerCase() });

	function alerts() {
		if (data.length === 0) return el("div", { class: "k-empty" }, [el("div", { class: "k-empty-icon" }, [icon("check")]), el("strong", { text: t("Nothing is firing") })]);
		return el("table", { class: "x-table" }, [
			el("thead", {}, [el("tr", {}, [t("State"), t("Alert"), t("Labels"), t("Since"), t("Summary")].map((name) => el("th", { text: name })))]),
			el(
				"tbody",
				{},
				data.map((each) => {
					const { alertname = "", ...labels } = each.labels ?? {};
					return el("tr", { class: "pm-alert" }, [
						el("td", {}, [badge(each.state)]),
						el("td", { text: alertname }),
						el("td", { class: "x-mono wrap", text: seriesName(labels) }),
						el("td", { class: "k-muted", text: each.activeAt ? when(each.activeAt, kalem.language) : "" }),
						el("td", { class: "wrap", text: each.annotations?.summary ?? each.annotations?.description ?? "" }),
					]);
				}),
			),
		]);
	}

	function rules() {
		const rows = data.flatMap((group) => group.rules.map((rule) => ({ group: group.name, ...rule }))).filter((rule) => !onlyProblems || rule.state === "firing" || rule.health !== "ok");
		return el("table", { class: "x-table" }, [
			el("thead", {}, [el("tr", {}, [t("Group"), t("Rule"), t("State"), t("Query"), t("Last error")].map((name) => el("th", { text: name })))]),
			el(
				"tbody",
				{},
				rows.map((rule) =>
					el("tr", {}, [
						el("td", { class: "k-muted", text: rule.group }),
						el("td", { text: rule.name }),
						el("td", {}, [badge(rule.type === "recording" ? rule.health : (rule.state ?? rule.health))]),
						el("td", { class: "x-mono wrap", text: rule.query }),
						el("td", { class: "wrap pm-error", text: rule.lastError ?? "" }),
					]),
				),
			),
		]);
	}

	function targets() {
		const rows = data.filter((each) => !onlyProblems || each.health !== "up").sort((a, b) => (a.health === b.health ? String(a.labels?.job).localeCompare(String(b.labels?.job)) : a.health === "up" ? 1 : -1));
		return el("table", { class: "x-table" }, [
			el("thead", {}, [el("tr", {}, [t("State"), t("Job"), t("Address"), t("Last scrape"), t("Last error")].map((name) => el("th", { text: name })))]),
			el(
				"tbody",
				{},
				rows.map((each) =>
					el("tr", { class: "pm-target" }, [
						el("td", {}, [badge(each.health)]),
						el("td", { text: each.labels?.job ?? each.scrapePool ?? "" }),
						el("td", { class: "x-mono", text: each.scrapeUrl }),
						el("td", { class: "k-muted", text: each.lastScrape ? when(each.lastScrape, kalem.language) : "" }),
						el("td", { class: "wrap pm-error", text: each.lastError ?? "" }),
					]),
				),
			),
		]);
	}

	function render() {
		if (held(render)) return;
		if (!target) return;
		const tabs = [
			["alerts", t("Alerts")],
			["rules", t("Rules")],
			...(target.kind === "prometheus" ? [["targets", t("Targets")]] : []),
		];
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar" }, [
				icon("bell"),
				el("div", { class: "k-tabs pm-tabs", role: "tablist" }, tabs.map(([id, label]) => el("button", { class: "k-tab", role: "tab", type: "button", "aria-selected": String(tab === id), onclick: () => ((tab = id), load()), text: label }))),
				el("span", { class: "k-spacer" }),
				tab === "alerts" ? null : el("label", { class: "k-check k-small" }, [el("input", { type: "checkbox", checked: onlyProblems, onchange: (event) => ((onlyProblems = event.target.checked), render()) }), el("span", { text: t("Only problems") })]),
				loading ? el("span", { class: "k-spinner" }) : null,
				iconButton("refresh", t("Refresh"), load),
			]),
			error ? el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("span", { text: error })]) : null,
			data ? el("div", { class: "x-scroll" }, [tab === "alerts" ? alerts() : tab === "rules" ? rules() : targets()]) : null,
		);
	}
}
