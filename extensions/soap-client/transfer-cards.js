/** A transfer step's transfers: where each takes its value from and where it puts it, chosen from the real messages. */

import { el, icon } from "./highlight.js";
import { fillCounts as fill } from "./plural.js";
import { parse, xpathOf } from "./xpath.js";

const DECLARE = /declare\s+namespace\s+[\w.-]+\s*=\s*(['"]).*?\1\s*;?/g;
const PLACEHOLDER = /\$\{|\{\{/;
const MAX_ROWS = 200;
const PREVIEW_WAIT = 250;

/** An expression's SoapUI namespace lines, and the path alone. */
export function splitNamespaces(expression) {
	const text = String(expression ?? "");
	const declared = (text.match(DECLARE) ?? []).map((line) => line.trim());
	return { namespaces: declared.join("\n"), count: declared.length, path: text.replace(DECLARE, "").trim() };
}

const joinNamespaces = (namespaces, path) => [namespaces.trim(), path].filter(Boolean).join("\n");

/** The last name in a path: `//a:B[1]/@Id` gives `Id`. */
function shortName(path) {
	const text = path.trim();
	const header = /^header:\s*(.+)$/i.exec(text);
	if (header) return header[1];
	return text.replace(/\[[^\]]*\]/g, "").match(/[\p{L}\p{N}_-]+(?=[^\p{L}\p{N}_-]*$)/u)?.[0] ?? "";
}

const attributePath = (attr) => (attr.prefix ? `@*[local-name()='${attr.localName}']` : `@${attr.name}`);

/** Every value of an XML text: elements without children, and attributes. */
export function xmlValues(text) {
	const doc = parse(text);
	if (doc === null) return [];
	const found = [];
	const walk = (element, parents) => {
		const where = [...parents, element.localName];
		if (element.children.length === 0)
			found.push({ name: element.localName, value: element.textContent.trim(), where: parents.join(" › "), path: () => xpathOf(element) });
		for (const attr of element.attributes)
			if (attr.prefix !== "xmlns" && attr.name !== "xmlns")
				found.push({ name: `@${attr.localName}`, value: attr.value, where: where.join(" › "), path: () => `${xpathOf(element)}/${attributePath(attr)}` });
		for (const child of element.children) walk(child, where);
	};
	walk(doc.documentElement, []);
	return found;
}

/** The values of a message in a list to search; a click chooses one. */
function valuePicker(values, { t, choose, close }) {
	const search = el("input", { class: "k-input", type: "search", placeholder: t("Search a name or a value"), "aria-label": t("Search a name or a value") });
	const list = el("div", { class: "transfer-values" });
	const render = () => {
		const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
		const matching = values.filter((each) => {
			const text = `${each.where} ${each.name} ${each.value}`.toLowerCase();
			return words.every((word) => text.includes(word));
		});
		list.replaceChildren(
			...matching.slice(0, MAX_ROWS).map((each) =>
				el("button", { type: "button", class: "transfer-value", "data-name": each.name, title: each.where, onclick: () => choose(each) }, [
					el("span", { class: "transfer-value-name k-mono", text: each.name }),
					el("span", { class: "transfer-value-text k-mono", text: each.value || "∅" }),
					el("span", { class: "transfer-value-where k-muted", text: each.where }),
				]),
			),
		);
		if (matching.length === 0) list.append(el("p", { class: "k-muted k-small", text: t("No value matches") }));
		if (matching.length > MAX_ROWS) list.append(el("p", { class: "k-muted k-small", text: fill(t("{n} more: search to narrow them"), { n: String(matching.length - MAX_ROWS) }) }));
	};
	search.addEventListener("input", render);
	const box = el("div", { class: "transfer-picker" }, [search, list]);
	box.addEventListener("keydown", (event) => {
		if (event.key !== "Escape") return;
		event.preventDefault();
		event.stopPropagation();
		close();
	});
	render();
	return { box, search };
}

/** A path with its namespaces folded away, what it finds now, and a button to choose it from the message. */
function pathField({ t, label, placeholder, pickLabel, value, change, read, values, missing }) {
	let parts = splitNamespaces(value());
	const input = el("textarea", { class: "k-textarea k-mono transfer-path", rows: "1", spellcheck: "false", placeholder, "aria-label": label });
	const declared = el("textarea", { class: "k-textarea k-mono transfer-path", rows: "1", spellcheck: "false", "aria-label": t("Namespaces") });
	const count = el("summary", {});
	const namespaces = el("details", { class: "transfer-namespaces" }, [count, declared]);
	const preview = el("div", { class: "transfer-preview", role: "status" });
	const place = el("div");
	const pick = el("button", { type: "button", class: "k-button ghost small", "aria-expanded": "false" }, [icon("search"), document.createTextNode(pickLabel)]);

	const showParts = () => {
		input.value = parts.path;
		declared.value = parts.namespaces;
		namespaces.hidden = parts.count === 0;
		count.textContent = fill(t("{n} namespaces"), { n: String(parts.count) });
	};
	const showValue = () => {
		const text = missing();
		pick.disabled = text !== null;
		pick.title = text ?? "";
		const found = text === null && !PLACEHOLDER.test(input.value) ? read(value()) : null;
		preview.className = `transfer-preview ${found?.error ? "is-error" : ""}`;
		preview.replaceChildren(
			...(text !== null
				? [el("span", { class: "k-muted", text })]
				: found === null
					? []
					: found.error
						? [icon("alert"), el("span", { text: found.error })]
						: [el("span", { class: "k-muted", text: found.label }), el("span", { class: "k-mono transfer-found", text: found.value || "∅", title: found.value })]),
		);
	};
	let timer = 0;
	const write = (next) => {
		change(next);
		clearTimeout(timer);
		timer = setTimeout(showValue, PREVIEW_WAIT);
	};
	input.addEventListener("input", () => write(joinNamespaces(declared.value, input.value)));
	declared.addEventListener("input", () => write(joinNamespaces(declared.value, input.value)));
	/** Pasted with its namespaces, a path leaves them where they belong. */
	const settle = () => {
		parts = splitNamespaces(value());
		if (parts.path !== input.value || parts.namespaces !== declared.value) showParts();
	};
	input.addEventListener("change", settle);
	declared.addEventListener("change", settle);

	const close = (focus = true) => {
		place.replaceChildren();
		pick.setAttribute("aria-expanded", "false");
		if (focus) pick.focus();
	};
	pick.addEventListener("click", () => {
		if (place.firstChild) return close();
		const { box, search } = valuePicker(values(), {
			t,
			close,
			choose: (each) => {
				const path = each.path();
				change(path, each);
				parts = splitNamespaces(path);
				showParts();
				showValue();
				close();
			},
		});
		place.append(box);
		pick.setAttribute("aria-expanded", "true");
		search.focus({ preventScroll: true });
		box.scrollIntoView({ block: "nearest" });
	});
	showParts();
	showValue();
	return {
		element: el("div", { class: "transfer-field" }, [el("div", { class: "transfer-label" }, [el("span", { text: label }), pick]), input, namespaces, preview, place]),
		refresh() {
			close(false);
			showValue();
		},
	};
}

const labelled = (label, control) => el("label", { class: "transfer-field" }, [el("span", { class: "transfer-label", text: label }), control]);

function select(label, options, value, change) {
	const control = el("select", { class: "k-select", "aria-label": label }, options.map(([id, text]) => el("option", { value: id, text })));
	control.value = value;
	control.addEventListener("change", () => change(control.value));
	return control;
}

/**
 * The cards of a step's transfers. `source` and `target` read the message of a step: `missing(step)` says why
 * there is none to look at (or null), `read(step, path)` what a path finds in it, `values(step)` all it holds.
 */
export function transferCards({ step, sources, requests, t, words, source, target, done, save, cardClass, headClass }) {
	const list = el("div", { class: "transfer-cards" });
	const byId = (steps, id) => steps.find((each) => each.id === id);

	/** What a path finds, as a preview: null while there is nothing to say. */
	const reader = (side, steps, id, label) => (path) => {
		const at = byId(steps, id());
		if (!at || (path.trim() === "" && !(side.whole?.(at) ?? false))) return null;
		try {
			const value = side.read(at, path);
			return value === null ? { error: t("Nothing matches here") } : { label, value };
		} catch (error) {
			return { error: side.failed(error, path) };
		}
	};
	const missing = (side, steps, id) => () => {
		const at = byId(steps, id());
		return at ? side.missing(at) : t("Choose a step first");
	};
	const valuesOf = (side, steps, id) => () => side.values(byId(steps, id()));

	const card = (transfer, index) => {
		const title = el("strong", { class: "transfer-title" });
		const showTitle = () => {
			const from = shortName(splitNamespaces(transfer.expression).path) || byId(sources, transfer.source)?.name || "?";
			const to =
				transfer.target === "Request"
					? [byId(requests, transfer.targetStep)?.name ?? "?", shortName(splitNamespaces(transfer.targetPath).path)].filter(Boolean).join(" › ")
					: transfer.property || "?";
			title.textContent = `${from} → ${to}`;
			title.title = title.textContent;
		};
		const changed = () => {
			showTitle();
			save();
		};

		const property = el("input", { class: "k-input", type: "text", spellcheck: "false", placeholder: "orderId", "aria-label": t("Property") });
		property.value = transfer.property ?? "";
		property.addEventListener("input", () => {
			transfer.property = property.value;
			changed();
		});
		const sourceId = () => transfer.source;
		const taken = pathField({
			t,
			label: words.sourcePath,
			placeholder: words.placeholder,
			pickLabel: t("Choose from the response"),
			value: () => transfer.expression ?? "",
			change: (path, chosen) => {
				transfer.expression = path;
				if (chosen && transfer.target !== "Request" && !transfer.property) transfer.property = property.value = shortName(chosen.name);
				changed();
			},
			read: reader(source, sources, sourceId, t("Last value:")),
			values: valuesOf(source, sources, sourceId),
			missing: missing(source, sources, sourceId),
		});
		const from = el("fieldset", { class: "transfer-side" }, [
			el("legend", { text: t("Take from") }),
			labelled(
				t("Source step"),
				select(t("Source step"), [["", "—"], ...sources.map((each) => [each.id, each.name])], transfer.source ?? "", (id) => {
					transfer.source = id;
					taken.refresh();
					changed();
				}),
			),
			taken.element,
		]);

		const to = el("fieldset", { class: "transfer-side" });
		const showTarget = () => {
			const kind = labelled(
				t("Target"),
				select(
					t("Target"),
					[
						["TestCase", t("Test case property")],
						["TestSuite", t("Test suite property")],
						["Request", words.request],
					],
					transfer.target ?? "TestCase",
					(next) => {
						transfer.target = next;
						showTarget();
						changed();
						to.querySelector("select").focus();
					},
				),
			);
			if (transfer.target !== "Request") {
				to.replaceChildren(el("legend", { text: t("Write to") }), kind, labelled(t("Property"), property));
				return;
			}
			const targetId = () => transfer.targetStep;
			const put = pathField({
				t,
				label: words.targetPath,
				placeholder: words.placeholder,
				pickLabel: t("Choose from the request"),
				value: () => transfer.targetPath ?? "",
				change: (path) => {
					transfer.targetPath = path;
					changed();
				},
				read: reader(target, requests, targetId, t("There now:")),
				values: valuesOf(target, requests, targetId),
				missing: missing(target, requests, targetId),
			});
			const toStep = select(t("Target step"), [["", "—"], ...requests.map((each) => [each.id, each.name])], transfer.targetStep ?? "", (id) => {
				transfer.targetStep = id;
				put.refresh();
				changed();
			});
			to.replaceChildren(el("legend", { text: t("Write to") }), el("div", { class: "transfer-pair" }, [kind, labelled(t("Target step"), toStep)]), put.element);
		};
		showTarget();
		showTitle();

		const result = done(index);
		const remove = el("button", { type: "button", class: "k-button ghost icon small", title: t("Remove"), "aria-label": t("Remove") }, [icon("close")]);
		remove.addEventListener("click", () => {
			step.transfers.splice(index, 1);
			save();
			render();
		});
		return el("div", { class: `${cardClass} transfer-card`, "data-transfer": String(index) }, [
			el("div", { class: headClass }, [
				el("span", { class: "transfer-number", text: String(index + 1) }),
				title,
				el("span", { class: "k-spacer" }),
				result ? el("span", { class: "k-badge ok k-mono transfer-result", text: result.value, title: result.value }) : null,
				remove,
			]),
			el("div", { class: "transfer-flow" }, [from, el("span", { class: "transfer-arrow", "aria-hidden": "true", text: "→" }), to]),
		]);
	};
	const render = () => list.replaceChildren(...step.transfers.map(card));
	render();
	return { element: list, render };
}
