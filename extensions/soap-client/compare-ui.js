import { canonicalLines, sideBySide, summary } from "./compare.js";
import { el, icon } from "./highlight.js";
import { fillCounts } from "./plural.js";

const CONTEXT = 3;

/** A dialog comparing two texts side by side. `open({ left, right })`, each `{ title, text }`. */
export function createCompare(t) {
	const dialog = el("dialog", { class: "soap-dialog soap-compare-dialog" });
	const options = { ignorePrefixes: true, ignoreOrder: false, structureOnly: false, onlyChanges: true };

	function table(rows) {
		const body = el("tbody");
		const line = (row) =>
			el("tr", { class: `soap-diff-${row.kind}` }, [
				el("td", { class: "soap-diff-no", text: row.leftNo ?? "" }),
				el("td", { class: "soap-diff-text", text: row.left ?? "" }),
				el("td", { class: "soap-diff-no", text: row.rightNo ?? "" }),
				el("td", { class: "soap-diff-text", text: row.right ?? "" }),
			]);
		const near = rows.map(() => !options.onlyChanges);
		if (options.onlyChanges)
			rows.forEach((row, index) => {
				if (row.kind === "same") return;
				for (let i = Math.max(0, index - CONTEXT); i <= Math.min(rows.length - 1, index + CONTEXT); i++) near[i] = true;
			});
		let skipped = 0;
		const gap = () => {
			if (skipped === 0) return;
			body.append(
				el("tr", { class: "soap-diff-gap" }, [
					el("td", { colspan: "4", text: fillCounts(t("{n} same lines"), { n: String(skipped) }) }),
				]),
			);
			skipped = 0;
		};
		rows.forEach((row, index) => {
			if (!near[index]) {
				skipped++;
				return;
			}
			gap();
			body.append(line(row));
		});
		gap();
		return el("table", { class: "soap-diff k-mono" }, [body]);
	}

	function open({ left, right }) {
		const content = el("div", { class: "soap-compare-body k-scroll" });
		const head = el("div", { class: "soap-compare-summary" });
		const draw = () => {
			const rows = sideBySide(canonicalLines(left.text, options), canonicalLines(right.text, options));
			const { changed, removed, added } = summary(rows);
			head.replaceChildren(
				...[
				changed + removed + added === 0
					? el("span", { class: "k-badge ok", text: t("Same") })
					: el("span", { class: "k-badge warn", text: fillCounts(t("{n} lines differ"), { n: String(changed + removed + added) }) }),
				changed ? el("span", { class: "soap-diff-count change", text: `~${changed}` }) : null,
				removed ? el("span", { class: "soap-diff-count del", text: `−${removed}` }) : null,
				added ? el("span", { class: "soap-diff-count add", text: `+${added}` }) : null,
				].filter(Boolean),
			);
			content.replaceChildren(
				el("div", { class: "soap-compare-titles" }, [
					el("div", {}, [el("strong", { text: left.title }), el("div", { class: "k-muted k-small", text: left.detail ?? "" })]),
					el("div", {}, [el("strong", { text: right.title }), el("div", { class: "k-muted k-small", text: right.detail ?? "" })]),
				]),
				table(rows),
			);
		};
		const toggle = (key, label) => {
			const box = el("input", { type: "checkbox" });
			box.checked = options[key];
			box.addEventListener("change", () => {
				options[key] = box.checked;
				draw();
			});
			return el("label", { class: "soap-import-check" }, [box, el("span", { text: label })]);
		};
		dialog.replaceChildren(
			el("header", { class: "soap-dialog-head soap-compare-head" }, [
				el("strong", { text: t("Compare responses") }),
				head,
				el("div", { class: "soap-compare-options" }, [
					toggle("ignorePrefixes", t("Ignore namespace prefixes")),
					toggle("ignoreOrder", t("Ignore element order")),
					toggle("structureOnly", t("Structure only (no values)")),
					toggle("onlyChanges", t("Only the differences")),
				]),
			]),
			content,
			el("footer", { class: "soap-dialog-foot" }, [
				el("button", { class: "k-button primary", onclick: () => dialog.close() }, [document.createTextNode(t("Close"))]),
			]),
		);
		draw();
		if (!dialog.open) dialog.showModal();
	}

	/** A small menu under `anchor`: `[{ label, run }]`. */
	function menu(anchor, items) {
		document.querySelector(".soap-menu")?.remove();
		const box = el(
			"div",
			{ class: "soap-menu", role: "menu" },
			items.map((item) =>
				el(
					"button",
					{
						type: "button",
						role: "menuitem",
						class: "soap-menu-item",
						disabled: item.disabled,
						onclick: () => {
							box.remove();
							item.run();
						},
					},
					[item.icon ? icon(item.icon) : null, el("span", { text: item.label }), item.hint ? el("span", { class: "k-muted k-small", text: item.hint }) : null],
				),
			),
		);
		const rect = anchor.getBoundingClientRect();
		box.style.top = `${rect.bottom + 4}px`;
		box.style.right = `${Math.max(8, window.innerWidth - rect.right)}px`;
		document.body.append(box);
		const over = rect.bottom + 4 + box.offsetHeight + 8 - window.innerHeight;
		if (over > 0) box.style.top = `${Math.max(8, rect.bottom + 4 - over)}px`;
		const close = (event) => {
			if (!box.contains(event.target) && event.target !== anchor) {
				box.remove();
				document.removeEventListener("mousedown", close, true);
			}
		};
		setTimeout(() => document.addEventListener("mousedown", close, true));
		box.querySelector("button:not([disabled])")?.focus();
	}

	return { dialog, open, menu };
}
