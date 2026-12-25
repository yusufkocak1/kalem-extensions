import { MAX_SERIES, lineChart } from "./chart.js";
import { button, copyText, el, held, icon, iconButton, mount } from "./dom.js";
import { formatValue, seriesName } from "./promql.js";

const RANGES = [
	["0", "Now"],
	["300", "5m"],
	["900", "15m"],
	["3600", "1h"],
	["10800", "3h"],
	["21600", "6h"],
	["43200", "12h"],
	["86400", "24h"],
	["172800", "2d"],
	["604800", "7d"],
];

/** A PromQL query in a tab: a chart over a range, or the values now, and each series in a table. */
export function startQuery(kalem, t, app) {
	let target = null;
	let expr = "";
	/** The query that runs again by itself: the last one asked for, not the one being typed. */
	let asked = "";
	let runs = 0;
	let range = "3600";
	let result = null;
	let error = "";
	let loading = false;
	let ms = 0;
	let metrics = [];
	let history = [];
	let refreshing = null;
	let every = 0;
	/** The names of the series left out of the chart. */
	const hidden = new Set();
	let chart = null;

	kalem.onEditorData(async (data) => {
		target = data;
		if (data.expr) expr = data.expr;
		render();
		[metrics, history] = await Promise.all([kalem.call("metrics", { id: data.id, datasource: data.datasource }).catch(() => []), kalem.call("history", { id: data.id })]);
		render();
		if (expr) await run();
	});

	async function run({ again = false } = {}) {
		if (again ? asked === "" || loading : expr.trim() === "") return;
		if (!again) asked = expr.trim();
		const mine = ++runs;
		loading = true;
		if (!again) error = "";
		render();
		const started = performance.now();
		let next = null;
		let problem = "";
		try {
			next = await kalem.call("query", { id: target.id, datasource: target.datasource, expr: asked, range: Number(range) });
		} catch (failure) {
			problem = failure.message;
		}
		if (mine !== runs) return;
		// A refresh that fails leaves the last answer where it is.
		if (next || !again) result = next;
		if (next) history = [asked, ...history.filter((each) => each !== asked)];
		error = problem;
		ms = Math.round(performance.now() - started);
		loading = false;
		render();
	}

	function series() {
		if (!result) return [];
		if (result.kind === "matrix") return result.result.map((each) => ({ name: seriesName(each.metric), metric: each.metric, values: each.values, last: each.values.at(-1)?.[1] }));
		if (result.kind === "vector") return result.result.map((each) => ({ name: seriesName(each.metric), metric: each.metric, last: each.value[1] }));
		return [{ name: result.kind, last: result.result[1] }];
	}

	const drawn = (index) => result?.kind === "matrix" && index < MAX_SERIES;

	function table(list) {
		return el("table", { class: "x-table pm-series" }, [
			el("thead", {}, [el("tr", {}, [el("th", { text: t("Series") }), el("th", { class: "num", text: result?.kind === "matrix" ? t("Last") : t("Value") })])]),
			el(
				"tbody",
				{},
				list.map((each, index) =>
					el("tr", drawn(index) ? {
						class: "clickable pm-toggle",
						"aria-selected": "false",
						"data-hidden": String(hidden.has(each.name)),
						title: t("Click to hide or show it in the chart"),
						onclick: (event) => {
							if (!hidden.delete(each.name)) hidden.add(each.name);
							event.currentTarget.dataset.hidden = String(hidden.has(each.name));
							chart?.draw();
						},
					} : {}, [
						el("td", { class: "x-mono wrap" }, [drawn(index) ? el("span", { class: "pm-swatch", style: `background: var(--series-${index + 1})` }) : null, el("span", { text: ` ${each.name}` })]),
						el("td", { class: "num", title: String(each.last), text: formatValue(each.last, kalem.language) }),
					]),
				),
			),
		]);
	}

	function render() {
		if (held(render)) return;
		if (!target) return;
		const input = el("input", {
			class: "k-input k-mono pm-expr",
			list: "pm-metrics",
			spellcheck: "false",
			placeholder: t("A PromQL query, e.g. rate(http_requests_total[5m])"),
			"aria-label": t("PromQL"),
			value: expr,
			oninput: (event) => (expr = event.target.value),
			onkeydown: (event) => {
				if (event.key === "Enter") {
					event.preventDefault();
					void run();
				}
			},
		});
		const list = series();
		const focused = document.activeElement?.classList.contains("pm-expr");
		chart = result?.kind === "matrix" && list.length > 0 ? lineChart({ series: list, hidden, start: result.start, end: result.end, language: kalem.language, label: asked }) : null;
		mount(
			app,
			el("div", { class: "k-toolbar x-toolbar pm-toolbar" }, [
				icon("chart"),
				input,
				el("datalist", { id: "pm-metrics" }, [...history.slice(0, 15), ...metrics.slice(0, 3000)].map((value) => el("option", { value }))),
				el("select", { class: "k-select pm-range", "aria-label": t("Time range"), onchange: (event) => ((range = event.target.value), run()) }, RANGES.map(([value, label]) => el("option", { value, text: value === "0" ? t("Now") : t("Last {0}", label), selected: range === value }))),
				button(t("Run"), () => void run(), "primary small", "play"),
				el(
					"select",
					{
						class: "k-select pm-refresh",
						"aria-label": t("Refresh every"),
						onchange: (event) => {
							if (refreshing) clearInterval(refreshing);
							every = Number(event.target.value);
							refreshing = every > 0 ? setInterval(() => void run({ again: true }), every * 1000) : null;
							if (every > 0) void run({ again: true });
						},
					},
					[el("option", { value: "0", text: t("No auto refresh") }), ...[10, 30, 60].map((seconds) => el("option", { value: String(seconds), text: t("Every {0}s", seconds), selected: every === seconds }))],
				),
			]),
			error ? el("div", { class: "k-notice error x-notice", role: "alert" }, [icon("alert"), el("span", { text: error })]) : null,
			el("div", { class: "x-scroll pm-body" }, [
				!result && !loading && !error ? el("div", { class: "k-empty" }, [el("div", { class: "k-empty-icon" }, [icon("chart")]), el("strong", { text: t("Write a PromQL query") }), el("p", { text: t("Pick a metric from the list as you type; Enter runs it.") })]) : null,
				chart?.root ?? null,
				result?.kind === "matrix" && list.length > 8 ? el("div", { class: "k-notice warn x-notice" }, [icon("alert"), el("span", { text: t("The chart shows the first 8 of {0} series; narrow the query (sum by, topk) to see the rest.", list.length) })]) : null,
				result && list.length === 0 ? el("div", { class: "x-empty-small", text: t("The query found no series.") }) : null,
				list.length > 0 ? table(list) : null,
			]),
			el("div", { class: "k-statusline x-status" }, [
				loading ? el("span", { class: "k-spinner" }) : null,
				result ? el("span", { text: t("{0} series · {1} ms", list.length, ms) }) : null,
				result?.step ? el("span", { text: t("step {0}s", result.step) }) : null,
				el("span", { class: "k-spacer" }),
				result ? iconButton("copy", t("Copy as JSON"), () => copyText(JSON.stringify(result.result, null, 2))) : null,
			]),
		);
		if (focused) {
			const again = app.querySelector(".pm-expr");
			again?.focus();
		}
	}
}
