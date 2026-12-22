import { askFirst } from "./confirm.js";
import { el, formatSize, icon, keepScroll, renderBody } from "./highlight.js";

const statusKind = (entry) =>
	entry.error ? "error" : entry.fault ? "error" : entry.status < 300 ? "ok" : entry.status < 500 ? "warn" : "error";
const nameOf = (entry) =>
	entry.source?.operation || entry.action.split(/[/#]/).pop() || entry.endpoint;

/** The calls sent so far: a searchable list by day, and each call's request and response. */
export function createHistory({ kalem, t, onRestore, compare }) {
	let entries = [];
	let selected = null;
	let entry = null;
	let query = "";
	const side = el("div", { class: "soap-history-side" });
	const main = el("div", { class: "soap-history-main" });
	const search = el("input", { class: "k-input", type: "search", placeholder: t("Search the history"), "aria-label": t("Search the history") });
	search.addEventListener("input", () => {
		query = search.value.trim().toLocaleLowerCase();
		drawSide();
	});

	const clearButton = askFirst(
		el(
			"button",
			{
				class: "k-button ghost icon small",
				title: t("Clear the history"),
				"aria-label": t("Clear the history"),
			},
			[icon("trash")],
		),
		t("Clear the history?"),
		async () => {
			await kalem.call("forgetHistory", "");
			entries = [];
			selected = null;
			entry = null;
			drawSide();
			drawMain();
		},
	);
	const list = el("div", { class: "k-scroll k-grow soap-history-list" });
	side.append(
		el("div", { class: "soap-history-tools" }, [
			el("div", { class: "k-search k-grow" }, [icon("search"), search]),
			clearButton,
		]),
		list,
	);

	const dayOf = (at) => {
		const date = new Date(at);
		const today = new Date();
		const days = Math.round((new Date(today.toDateString()) - new Date(date.toDateString())) / 86_400_000);
		return days === 0 ? t("Today") : days === 1 ? t("Yesterday") : date.toLocaleDateString(kalem.language);
	};
	const clock = (at) => new Date(at).toLocaleTimeString(kalem.language, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

	function drawSide() {
		const shown = entries.filter(
			(each) =>
				query === "" ||
				[nameOf(each), each.endpoint, each.environment, String(each.status)].some((text) =>
					String(text).toLocaleLowerCase().includes(query),
				),
		);
		const groups = new Map();
		for (const each of shown) {
			const day = dayOf(each.at);
			if (!groups.has(day)) groups.set(day, []);
			groups.get(day).push(each);
		}
		clearButton.disabled = entries.length === 0;
		keepScroll(side, ".soap-history-list", () =>
			list.replaceChildren(
			entries.length === 0
				? el("div", { class: "k-empty soap-side-empty" }, [
						el("span", { class: "k-empty-icon" }, [icon("history")]),
						el("strong", { text: t("No calls yet") }),
						el("p", { text: t("Each request you send is kept here with its response.") }),
					])
				: el(
						"div",
						{},
						[...groups].map(([day, calls]) =>
							el("section", {}, [
								el("p", { class: "k-section-title soap-history-day", text: day }),
								el(
									"ul",
									{ class: "k-list" },
									calls.map((each) =>
										el(
											"li",
											{
												class: "k-list-item soap-history-item",
												"aria-selected": String(each.id === selected),
												"data-history": nameOf(each),
												title: each.endpoint,
												onclick: () => void pick(each.id),
											},
											[
												el("span", {
													class: `k-badge ${statusKind(each)} soap-history-status`,
													text: each.error ? "ERR" : String(each.status),
												}),
												el("span", { class: "k-name", text: nameOf(each) }),
												each.environment ? el("span", { class: "k-badge info", text: each.environment }) : null,
												el("span", { class: "k-muted k-small soap-history-meta", text: `${clock(each.at)} · ${each.time} ms` }),
											],
										),
									),
								),
							]),
						),
					),
			),
		);
	}

	async function pick(id) {
		selected = id;
		entry = await kalem.call("historyEntry", id);
		drawSide();
		drawMain();
	}

	const code = (text) => {
		const pre = el("pre", { class: "k-code wrap soap-response" });
		renderBody(pre, text, "xml");
		return pre;
	};

	function drawMain() {
		if (entry === null) {
			main.replaceChildren(
				el("div", { class: "k-empty" }, [
					el("span", { class: "k-empty-icon" }, [icon("history")]),
					el("strong", { text: t("Pick a call") }),
					el("p", { text: t("Its request and response show here, to send again or compare.") }),
				]),
			);
			return;
		}
		const current = entry;
		const others = entries.filter((each) => each.id !== current.id && nameOf(each) === nameOf(current));
		const compareButton = el(
			"button",
			{
				class: "k-button ghost small",
				disabled: others.length === 0,
				onclick: () =>
					compare.menu(
						compareButton,
						others.slice(0, 12).map((each) => ({
							label: `${dayOf(each.at)} ${clock(each.at)}`,
							hint: [each.environment, each.error ? "ERR" : each.status].filter(Boolean).join(" · "),
							run: async () => {
								const other = await kalem.call("historyEntry", each.id);
								compare.open({
									left: { title: `${nameOf(other)} · ${clock(other.at)}`, detail: [other.environment, other.endpoint].filter(Boolean).join(" · "), text: other.body },
									right: { title: `${nameOf(current)} · ${clock(current.at)}`, detail: [current.environment, current.endpoint].filter(Boolean).join(" · "), text: current.body },
								});
							},
						})),
					),
			},
			[icon("code"), document.createTextNode(t("Compare with…"))],
		);
		main.replaceChildren(
			el("div", { class: "k-toolbar soap-toolbar" }, [
				el("div", { class: "soap-title" }, [
					el("strong", { class: "soap-op-name", text: nameOf(current) }),
					el("span", { class: "k-muted k-small", text: `${dayOf(current.at)} ${clock(current.at)}` }),
				]),
				el("span", { class: "k-spacer" }),
				el("button", { class: "k-button ghost small", onclick: () => onRestore(current) }, [
					icon("refresh"),
					document.createTextNode(t("Open as request")),
				]),
				compareButton,
				el(
					"button",
					{
						class: "k-button ghost small",
						onclick: async () => {
							await kalem.call("forgetHistory", current.id);
							entries = entries.filter((each) => each.id !== current.id);
							selected = null;
							entry = null;
							drawSide();
							drawMain();
						},
					},
					[icon("trash"), document.createTextNode(t("Delete"))],
				),
			]),
			el("div", { class: "soap-line soap-history-line" }, [
				el("span", { class: `k-badge ${statusKind(current)}`, text: current.error ? t("Request failed") : `${current.status} ${current.statusText}`.trim() }),
				current.environment ? el("span", { class: "k-badge info", text: current.environment }) : null,
				el("span", { class: "k-mono k-small soap-history-url", text: `POST ${current.endpoint}` }),
				el("span", { class: "k-muted k-small", text: `${current.time} ms · ${formatSize(current.size)}` }),
			]),
			el("div", { class: "k-split soap-split" }, [
				el("section", { class: "soap-pane" }, [
					el("div", { class: "soap-response-head" }, [el("span", { class: "k-section-title", text: t("Request") })]),
					el("div", { class: "soap-pane-body k-scroll" }, [
						el("table", { class: "k-table" }, [
							el(
								"tbody",
								{},
								Object.entries(current.headers ?? {}).map(([name, value]) =>
									el("tr", {}, [el("td", { class: "k-mono soap-header-name", text: name }), el("td", { class: "k-mono", text: value })]),
								),
							),
						]),
						code(current.envelope),
					]),
				]),
				el("section", { class: "soap-pane soap-response-pane" }, [
					el("div", { class: "soap-response-head" }, [
						el("span", { class: "k-section-title", text: t("Response") }),
						current.fault ? el("span", { class: "k-badge error", text: current.fault.code || t("SOAP fault") }) : null,
						current.cut ? el("span", { class: "k-muted k-small", text: t("Long texts are kept cut short.") }) : null,
					]),
					el("div", { class: "soap-pane-body k-scroll" }, [
						current.error ? el("div", { class: "k-notice error" }, [icon("alert"), el("span", { text: current.error })]) : code(current.body),
					]),
				]),
			]),
		);
	}

	return {
		side,
		main,
		async load() {
			entries = await kalem.call("history");
			if (selected !== null && !entries.some((each) => each.id === selected)) {
				selected = null;
				entry = null;
			}
			drawSide();
			drawMain();
		},
		draw() {
			drawSide();
			drawMain();
		},
	};
}
