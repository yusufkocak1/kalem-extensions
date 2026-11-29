import { copyText, el, icon } from "./dom.js";
import { safeHtml } from "./html.js";
import { severityText, typeText } from "./pane.js";

const SECTION_TITLES = (t) => ({
	introduction: t("Introduction"),
	root_cause: t("Why is this an issue?"),
	assess_the_problem: t("Assess the risk"),
	how_to_fix: t("How to fix it"),
	resources: t("More information"),
});

export function startDetail(kalem, t, app) {
	let current = null;

	const button = (text, onclick, kind = "", iconName = null) =>
		el("button", { class: `k-button ${kind}`.trim(), type: "button", onclick }, [iconName ? icon(iconName) : null, text ? el("span", { text }) : null]);
	const openUrl = (url) => void kalem.call("openUrl", url);

	function ruleBody(rule) {
		if (!rule) return null;
		if (rule.error) return el("div", { class: "k-notice warn", text: rule.error });
		const sections = rule.descriptionSections ?? [];
		if (sections.length === 0) return el("div", { class: "sq-rule-text" }, [safeHtml(rule.htmlDesc ?? rule.mdDesc ?? "", openUrl)]);
		const titles = SECTION_TITLES(t);
		return el("div", { class: "sq-rule-text" }, sections.map((section) =>
			el("section", { class: "sq-rule-section" }, [
				titles[section.key] ? el("h3", { text: titles[section.key] }) : null,
				safeHtml(section.content, openUrl),
			]),
		));
	}

	function snippetBlock(snippet, item) {
		if (!snippet || snippet.lines.length === 0)
			return el("p", { class: "k-muted k-small", text: t("The code could not be read here or from SonarQube.") });
		const first = item.textRange?.startLine ?? item.line;
		const last = item.textRange?.endLine ?? item.line;
		return el("div", { class: "sq-snippet" }, [
			el("div", { class: "sq-snippet-head k-small k-muted" }, [
				icon("file"),
				el("span", { class: "k-mono", text: item.path }),
				el("span", { text: snippet.from === "local" ? t("(this folder)") : t("(as analysed)") }),
			]),
			el("pre", { class: "sq-code" }, snippet.lines.map((line) =>
				el("div", { class: "sq-line", "data-hit": String(line.number >= first && line.number <= last) }, [
					el("span", { class: "sq-line-number", text: String(line.number) }),
					el("span", { class: "sq-line-code", text: line.code || " " }),
				]),
			)),
		]);
	}

	function render(detail) {
		const item = detail.item;
		const hotspot = detail.kind === "hotspot";
		const location = `${item.path}${item.line ? `:${item.line}` : ""}`;
		app.replaceChildren(
			el("article", { class: "sq-detail k-scroll" }, [
				el("div", { class: "sq-detail-badges" }, [
					hotspot
						? el("span", { class: "k-badge warn", text: t("Security hotspot") })
						: el("span", { class: "sq-sev", "data-severity": item.severity, text: severityText(t)[item.severity] ?? item.severity }),
					hotspot
						? el("span", { class: "k-badge", text: { HIGH: t("High"), MEDIUM: t("Medium"), LOW: t("Low") }[item.probability] ?? item.probability })
						: el("span", { class: "k-badge", text: typeText(t)[item.type] ?? item.type }),
					...(item.tags ?? []).map((tag) => el("span", { class: "k-badge info", text: tag })),
				]),
				el("h1", { class: "sq-detail-title", text: item.message }),
				el("div", { class: "sq-detail-meta k-small" }, [
					el("span", { class: "k-mono", text: location }),
					el("span", { class: "k-muted", text: `${detail.rule?.name ? `${detail.rule.name} · ` : ""}${item.rule}` }),
					item.effort ? el("span", { class: "k-muted", text: t("Effort: {0}", item.effort) }) : null,
					item.author ? el("span", { class: "k-muted", text: item.author }) : null,
					item.created ? el("span", { class: "k-muted", text: new Date(item.created).toLocaleDateString(kalem.language) }) : null,
				]),
				el("div", { class: "sq-detail-actions" }, [
					button(t("Open in SonarQube"), () => openUrl(detail.url), "small", "external"),
					button(t("Copy the location"), () => copyText(location), "small ghost", "copy"),
				]),
				snippetBlock(detail.snippet, item),
				el("h2", { class: "sq-rule-title", text: t("Rule") }),
				ruleBody(detail.rule),
			]),
		);
	}

	kalem.onEditorData(async (data) => {
		current = data;
		app.replaceChildren(el("div", { class: "k-empty" }, [el("span", { class: "k-spinner" })]));
		try {
			const detail = await kalem.call("details", data);
			if (current === data) render(detail);
		} catch (error) {
			app.replaceChildren(el("div", { class: "k-notice error sq-notice", text: error.message }));
		}
	});
	app.classList.add("sq");
}
