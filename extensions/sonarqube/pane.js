import { settingsButton } from "./setup.js";
import { el, icon } from "./dom.js";

const SEVERITIES = ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"];
const TYPES = ["BUG", "VULNERABILITY", "CODE_SMELL"];
const TYPE_ICON = { BUG: "bug", VULNERABILITY: "shield", CODE_SMELL: "smell" };
const RATING = { "1.0": "A", "2.0": "B", "3.0": "C", "4.0": "D", "5.0": "E", 1: "A", 2: "B", 3: "C", 4: "D", 5: "E" };

export const severityText = (t) => ({
	BLOCKER: t("Blocker"),
	CRITICAL: t("Critical"),
	MAJOR: t("Major"),
	MINOR: t("Minor"),
	INFO: t("Info"),
});
export const typeText = (t) => ({ BUG: t("Bug"), VULNERABILITY: t("Vulnerability"), CODE_SMELL: t("Code smell") });

export function startPane(kalem, t, app) {
	let state = null;
	let view = "overview";
	let overview = null;
	let issues = null;
	let hotspots = null;
	let loading = false;
	let notice = "";
	let picking = false;
	let found = [];
	/** What is typed into the project search, which is drawn anew with each answer. */
	let looked = "";
	let lookTimer = 0;
	const filters = { severities: new Set(), type: "", newCode: false, text: "", page: 1 };

	const button = (text, onclick, kind = "", iconName = null, extra = {}) =>
		el("button", { class: `k-button ${kind}`.trim(), type: "button", onclick, ...extra }, [
			iconName ? icon(iconName) : null,
			text ? el("span", { text }) : null,
		]);
	const iconButton = (iconName, title, onclick, extra = {}) =>
		el("button", { class: "k-button small ghost icon", type: "button", title, "aria-label": title, onclick, ...extra }, [icon(iconName)]);

	/** `wanted()` false: a newer question was asked since, and this one's error says nothing any more. */
	async function guard(work, wanted = () => true) {
		try {
			notice = "";
			return await work();
		} catch (error) {
			if (wanted()) notice = error.message;
			return null;
		} finally {
			render();
		}
	}

	async function start() {
		state = await kalem.call("state");
		overview = null;
		issues = null;
		hotspots = null;
		picking = state.project === null;
		render();
		if (state.url && state.hasToken && state.project) await loadView();
		else if (picking && state.url && state.hasToken) await search("");
	}

	/** Only the latest load is shown: an answer for filters or a branch left since is dropped. */
	let latest = 0;
	async function loadView() {
		const mine = ++latest;
		const wanted = () => mine === latest;
		loading = true;
		render();
		await guard(async () => {
			if (view === "overview" || overview === null) {
				const found = await kalem.call("overview");
				if (!wanted()) return;
				overview = found;
			}
			if (view === "issues") await loadIssues(false, wanted);
			if (view === "hotspots") {
				const found = await kalem.call("hotspots");
				if (wanted()) hotspots = found;
			}
		}, wanted);
		if (!wanted()) return;
		loading = false;
		render();
	}

	async function loadIssues(more, wanted) {
		const page = more ? filters.page + 1 : 1;
		const reply = await kalem.call("issues", {
			page,
			severities: [...filters.severities],
			types: filters.type ? [filters.type] : [],
			newCode: filters.newCode,
		});
		if (!wanted()) return;
		filters.page = page;
		issues = more && issues ? { ...reply, issues: [...issues.issues, ...reply.issues] } : reply;
	}

	async function loadMore() {
		const now = latest;
		const wanted = () => now === latest;
		await guard(() => loadIssues(true, wanted), wanted);
	}

	let searched = 0;
	async function search(q) {
		const mine = ++searched;
		await guard(async () => {
			const projects = await kalem.call("searchProjects", q);
			if (mine === searched) found = projects;
		}, () => mine === searched);
	}

	async function choose(key, branch = "") {
		await guard(async () => {
			const next = await kalem.call("choose", { key, branch });
			state = { ...state, ...next };
			picking = false;
			looked = "";
			clearTimeout(lookTimer);
			overview = null;
			issues = null;
			hotspots = null;
		});
		if (!picking) await loadView();
	}

	kalem.onMessage((message) => {
		if (message.type === "gate" && overview) {
			overview = { ...overview, gate: message.gate };
			if (!loading) render();
		} else if (message.type === "refresh") void loadView();
		else if (message.type === "workspace") void start();
	});
	kalem.onSettingsChanged(() => void start());

	// --- Parts ------------------------------------------------------------------------------

	function gateBadge(gate) {
		if (!gate) return null;
		const passed = gate.status === "OK";
		const failed = gate.status === "ERROR";
		return el("span", {
			class: `k-badge ${passed ? "ok" : failed ? "error" : "warn"} sq-gate-badge`,
			"data-status": gate.status,
			text: passed ? t("Passed") : failed ? t("Failed") : gate.status === "NONE" ? t("No gate") : gate.status,
		});
	}

	function toolbar() {
		const branches = overview?.branches ?? [];
		return el("div", { class: "k-toolbar sq-toolbar" }, [
			el("button", {
				type: "button",
				class: "k-button small ghost sq-project",
				title: `${state.detected?.key === state.project ? `${t("Found in {0}", state.detected.from)}\n` : ""}${t("Choose another project")}`,
				onclick: () => {
					picking = true;
					looked = "";
					render();
					void search("");
				},
			}, [icon("sonar"), el("span", { class: "sq-project-key", text: state.project ?? t("Choose a project") })]),
			branches.length > 1
				? el("select", {
						class: "k-select sq-branch",
						"aria-label": t("Branch"),
						onchange: (event) => void choose(state.project, event.target.value === branches.find((each) => each.isMain)?.name ? "" : event.target.value),
					}, branches.map((each) => el("option", { value: each.name, selected: (state.branch || branches.find((b) => b.isMain)?.name) === each.name, text: `${each.name}${each.isMain ? ` (${t("main")})` : ""}` })))
				: null,
			gateBadge(overview?.gate),
			el("span", { class: "k-spacer" }),
			el("div", { class: "k-segmented" }, [
				segment("overview", t("Overview")),
				segment("issues", t("Issues"), issues?.total),
				segment("hotspots", t("Hotspots"), hotspots?.total),
			]),
			loading ? el("span", { class: "k-spinner" }) : iconButton("refresh", t("Refresh"), () => void loadView()),
			overview?.url ? iconButton("external", t("Open in SonarQube"), () => void kalem.call("openUrl", overview.url)) : null,
		]);
	}

	function segment(id, text, count) {
		return el("button", {
			type: "button",
			"aria-pressed": String(view === id),
			"data-view": id,
			onclick: () => {
				view = id;
				if ((id === "issues" && issues === null) || (id === "hotspots" && hotspots === null)) void loadView();
				else render();
			},
		}, [el("span", { text }), count === undefined || count === null ? null : el("span", { class: "k-tab-count", text: String(count) })]);
	}

	const metricCard = (label, value, rating, iconName, sub) =>
		el("div", { class: "sq-card", "data-metric": label }, [
			el("div", { class: "sq-card-head" }, [iconName ? icon(iconName) : null, el("span", { text: label })]),
			el("div", { class: "sq-card-value" }, [
				el("strong", { text: value ?? "–" }),
				rating ? el("span", { class: "sq-rating", "data-rating": RATING[rating] ?? rating, text: RATING[rating] ?? rating }) : null,
			]),
			sub ? el("div", { class: "k-muted k-small", text: sub }) : null,
		]);

	const percent = (value) => (value === null || value === undefined ? null : `${Number(value).toFixed(1)}%`);
	const debt = (minutes) => {
		const value = Number(minutes);
		if (!Number.isFinite(value) || value <= 0) return null;
		if (value < 60) return t("{0} min of work", value);
		if (value < 480) return t("{0} h of work", Math.round(value / 60));
		return t("{0} d of work", Math.round(value / 480));
	};

	function overviewView() {
		if (!overview) return el("div", { class: "k-empty" }, [el("span", { class: "k-spinner" })]);
		const m = overview.measures;
		const gate = overview.gate;
		const failing = (gate?.conditions ?? []).filter((each) => each.status === "ERROR");
		const newCode = ["new_bugs", "new_vulnerabilities", "new_code_smells", "new_coverage", "new_duplicated_lines_density", "new_security_hotspots"].some((key) => m[key] !== undefined);
		return el("div", { class: "sq-overview k-scroll" }, [
			el("section", { class: `sq-gate`, "data-status": gate?.status ?? "NONE" }, [
				el("div", { class: "sq-gate-title" }, [
					el("span", { class: "k-section-title", text: t("Quality gate") }),
					el("strong", { text: gate?.status === "OK" ? t("Passed") : gate?.status === "ERROR" ? t("Failed") : t("No gate") }),
				]),
				failing.length > 0
					? el("ul", { class: "sq-conditions" }, failing.map((each) =>
							el("li", {}, [
								el("span", { class: "k-mono", text: each.metricKey }),
								el("span", { text: t("is {0}, must be {1} {2}", each.actualValue ?? "?", each.comparator === "LT" ? "≥" : "≤", each.errorThreshold) }),
							]),
						))
					: el("p", { class: "k-muted k-small", text: gate?.status === "OK" ? t("Every condition is met.") : "" }),
			]),
			el("h3", { class: "k-section-title", text: t("Overall code") }),
			el("div", { class: "sq-cards" }, [
				metricCard(t("Bugs"), m.bugs, m.reliability_rating, "bug"),
				metricCard(t("Vulnerabilities"), m.vulnerabilities, m.security_rating, "shield"),
				metricCard(t("Security hotspots"), m.security_hotspots, m.security_review_rating, "flame"),
				metricCard(t("Code smells"), m.code_smells, m.sqale_rating, "smell", debt(m.sqale_index)),
				metricCard(t("Coverage"), percent(m.coverage), null, "gauge"),
				metricCard(t("Duplications"), percent(m.duplicated_lines_density), null, "copyGap"),
				metricCard(t("Lines of code"), m.ncloc ? Number(m.ncloc).toLocaleString(kalem.language) : null, null, "code"),
			]),
			newCode
				? el("h3", { class: "k-section-title", text: t("New code") })
				: null,
			newCode
				? el("div", { class: "sq-cards" }, [
						metricCard(t("Bugs"), m.new_bugs, null, "bug"),
						metricCard(t("Vulnerabilities"), m.new_vulnerabilities, null, "shield"),
						metricCard(t("Security hotspots"), m.new_security_hotspots, null, "flame"),
						metricCard(t("Code smells"), m.new_code_smells, null, "smell"),
						metricCard(t("Coverage"), percent(m.new_coverage), null, "gauge"),
						metricCard(t("Duplications"), percent(m.new_duplicated_lines_density), null, "copyGap"),
					])
				: null,
		]);
	}

	function severityChip(severity) {
		const count = issues?.facets?.severities?.[severity];
		return el("button", {
			type: "button",
			class: "sq-chip",
			"data-severity": severity,
			"aria-pressed": String(filters.severities.has(severity)),
			onclick: () => {
				if (filters.severities.has(severity)) filters.severities.delete(severity);
				else filters.severities.add(severity);
				void loadView();
			},
		}, [el("span", { class: "sq-sev-dot" }), el("span", { text: severityText(t)[severity] }), count !== undefined ? el("span", { class: "sq-chip-count", text: String(count) }) : null]);
	}

	function issueRow(issue) {
		return el("button", {
			type: "button",
			class: "sq-issue",
			"data-severity": issue.severity,
			"data-type": issue.type,
			onclick: () => void kalem.call("openDetail", { kind: "issue", item: issue }),
		}, [
			el("span", { class: "sq-issue-icon", title: `${severityText(t)[issue.severity] ?? issue.severity} · ${typeText(t)[issue.type] ?? issue.type}` }, [icon(TYPE_ICON[issue.type] ?? "alert")]),
			el("span", { class: "sq-issue-message", text: issue.message }),
			el("span", { class: "sq-issue-meta" }, [
				issue.line ? el("span", { class: "k-mono", text: `L${issue.line}` }) : null,
				el("span", { class: "k-mono k-muted", text: issue.rule }),
				issue.effort ? el("span", { class: "k-muted", text: issue.effort }) : null,
			]),
		]);
	}

	function issuesView() {
		if (!issues) return el("div", { class: "k-empty" }, [el("span", { class: "k-spinner" })]);
		const text = filters.text.toLowerCase();
		const shown = issues.issues.filter((issue) => text === "" || `${issue.message} ${issue.path} ${issue.rule}`.toLowerCase().includes(text));
		const byFile = new Map();
		for (const issue of shown) {
			if (!byFile.has(issue.path)) byFile.set(issue.path, []);
			byFile.get(issue.path).push(issue);
		}
		const typeCounts = issues.facets?.types ?? {};
		return el("div", { class: "sq-issues" }, [
			el("div", { class: "sq-filters" }, [
				...SEVERITIES.map(severityChip),
				el("span", { class: "sq-filter-sep" }),
				el("select", {
					class: "k-select sq-type",
					"aria-label": t("Type"),
					onchange: (event) => {
						filters.type = event.target.value;
						void loadView();
					},
				}, [
					el("option", { value: "", selected: filters.type === "", text: t("Every type") }),
					...TYPES.map((type) => el("option", { value: type, selected: filters.type === type, text: `${typeText(t)[type]}${typeCounts[type] !== undefined ? ` (${typeCounts[type]})` : ""}` })),
				]),
				el("label", { class: "sq-new" }, [
					el("input", {
						type: "checkbox",
						class: "k-check",
						checked: filters.newCode,
						onchange: (event) => {
							filters.newCode = event.target.checked;
							void loadView();
						},
					}),
					el("span", { text: t("New code") }),
				]),
				el("input", {
					class: "k-input sq-text",
					type: "search",
					placeholder: t("Filter by message, file or rule"),
					"aria-label": t("Filter the issues"),
					value: filters.text,
					oninput: (event) => {
						filters.text = event.target.value;
						render();
					},
				}),
			]),
			shown.length === 0
				? el("div", { class: "k-empty" }, [
						el("div", { class: "k-empty-icon" }, [icon("check")]),
						el("strong", { text: t("No open issues") }),
						el("span", { text: filters.severities.size || filters.type || filters.newCode || filters.text ? t("Nothing matches the filters.") : t("SonarQube found nothing to fix.") }),
					])
				: el("div", { class: "sq-list k-scroll" }, [
						...[...byFile].map(([path, list]) =>
							el("section", { class: "sq-file" }, [
								el("div", { class: "sq-file-head", title: path }, [
									icon("file"),
									el("span", { class: "sq-file-name", text: path.split("/").pop() }),
									el("span", { class: "k-muted k-small sq-file-dir", text: path.split("/").slice(0, -1).join("/") }),
									el("span", { class: "k-badge", text: String(list.length) }),
								]),
								...list.map(issueRow),
							]),
						),
						issues.issues.length < issues.total
							? el("div", { class: "sq-more" }, [
									button(t("Load more ({0} of {1})", issues.issues.length, issues.total), () => void loadMore(), "small"),
								])
							: null,
					]),
		]);
	}

	function hotspotsView() {
		if (!hotspots) return el("div", { class: "k-empty" }, [el("span", { class: "k-spinner" })]);
		if (hotspots.hotspots.length === 0)
			return el("div", { class: "k-empty" }, [el("div", { class: "k-empty-icon" }, [icon("shield")]), el("strong", { text: t("No hotspots to review") })]);
		const order = { HIGH: 0, MEDIUM: 1, LOW: 2 };
		const sorted = [...hotspots.hotspots].sort((a, b) => (order[a.probability] ?? 3) - (order[b.probability] ?? 3));
		return el("div", { class: "sq-list k-scroll" }, sorted.map((hotspot) =>
			el("button", {
				type: "button",
				class: "sq-issue sq-hotspot",
				"data-probability": hotspot.probability,
				onclick: () => void kalem.call("openDetail", { kind: "hotspot", item: hotspot }),
			}, [
				el("span", { class: "sq-risk", text: { HIGH: t("High"), MEDIUM: t("Medium"), LOW: t("Low") }[hotspot.probability] ?? hotspot.probability }),
				el("span", { class: "sq-issue-message", text: hotspot.message }),
				el("span", { class: "sq-issue-meta" }, [
					el("span", { class: "k-mono", text: `${hotspot.path.split("/").pop()}${hotspot.line ? `:${hotspot.line}` : ""}` }),
					el("span", { class: "k-muted", text: hotspot.category }),
				]),
			]),
		));
	}

	function picker() {
		const input = el("input", {
			class: "k-input sq-search",
			type: "search",
			placeholder: t("Search projects, or type a project key"),
			"aria-label": t("Project"),
			value: looked,
			onkeydown: (event) => {
				if (event.key === "Enter" && input.value.trim() !== "") void choose(input.value.trim());
			},
			oninput: () => {
				looked = input.value;
				clearTimeout(lookTimer);
				lookTimer = setTimeout(() => void search(looked.trim()), 300);
			},
		});
		return el("div", { class: "sq-picker k-scroll" }, [
			el("h3", { class: "k-section-title", text: t("Which project is this folder?") }),
			state.detected
				? el("button", {
						type: "button",
						class: "k-card sq-detected",
						onclick: () => void choose(state.detected.key),
					}, [
						el("strong", { text: state.detected.key }),
						el("span", { class: "k-muted k-small", text: t("Found in {0}", state.detected.from) }),
					])
				: null,
			input,
			el("div", { class: "k-list sq-found" }, found.map((project) =>
				el("button", {
					type: "button",
					class: "k-list-item sq-found-item",
					onclick: () => void choose(project.key),
				}, [el("span", { class: "k-grow", text: project.name }), el("span", { class: "k-mono k-muted k-small", text: project.key })]),
			)),
			state.project
				? button(t("Cancel"), () => {
						picking = false;
						render();
					}, "small ghost")
				: null,
		]);
	}

	function render() {
		if (state === null) {
			app.replaceChildren(el("div", { class: "k-empty" }, [el("span", { class: "k-spinner" })]));
			return;
		}
		const parts = [];
		if (!state.url || !state.hasToken) {
			parts.push(
				el("div", { class: "k-empty" }, [
					el("div", { class: "k-empty-icon" }, [icon("sonar")]),
					el("strong", { text: t("Connect to SonarQube") }),
					el("span", { text: t("Set SonarQube's address and a token in Extensions › Manage Extensions… › SonarQube › Settings. A user token is made in SonarQube under My Account › Security.") }),
					settingsButton(t("Open settings")),
				]),
			);
		} else {
			if (!picking) parts.push(toolbar());
			if (notice) parts.push(el("div", { class: "k-notice error sq-notice", role: "alert", text: notice }));
			if (picking) parts.push(picker());
			else parts.push(el("div", { class: "sq-body k-grow" }, [view === "issues" ? issuesView() : view === "hotspots" ? hotspotsView() : overviewView()]));
		}
		const scroll = app.querySelector(".sq-list")?.scrollTop ?? 0;
		const typing = [".sq-search", ".sq-text"].find((field) => document.activeElement?.matches(field));
		const caret = document.activeElement?.selectionStart;
		app.replaceChildren(...parts);
		if (typing) {
			const field = app.querySelector(typing);
			field?.focus();
			field?.setSelectionRange(caret, caret);
		}
		const list = app.querySelector(".sq-list");
		if (list) list.scrollTop = scroll;
	}

	app.classList.add("sq");
	render();
	void start().catch((error) => {
		notice = error.message;
		state ??= { url: "", hasToken: false };
		render();
	});
}
