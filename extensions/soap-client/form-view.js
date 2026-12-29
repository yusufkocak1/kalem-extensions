/** The envelope's body as a form: a field for each value, laid out by the operation's schema. */

import { el, icon, prettyEnvelope } from "./highlight.js";
import { bodyOf, checkValue, elementsOf, matchChildren, parseXml, typeHint } from "./schema.js";

const XMLNS = "http://www.w3.org/2000/xmlns/";
const STARTING = {
	boolean: "false",
	date: "2026-01-01",
	dateTime: "2026-01-01T00:00:00",
	time: "00:00:00",
	decimal: "0.0",
	double: "0.0",
	float: "0.0",
	positiveInteger: "1",
};
const NUMBERS = /^(byte|short|int|long|integer|unsigned\w+|\w+Integer|decimal|double|float)$/;

const startingValue = (field) =>
	field.enum[0] ?? STARTING[field.type] ?? (NUMBERS.test(field.type) ? "0" : "?");

/** The prefix for a namespace at `node`, declared on the envelope when it has none yet. */
function prefixFor(doc, node, ns) {
	if (!ns) return "";
	const found = node.lookupPrefix(ns);
	if (found) return `${found}:`;
	if (node.isDefaultNamespace(ns)) return "";
	let n = 1;
	while (doc.documentElement.lookupNamespaceURI(`ns${n}`) !== null) n++;
	doc.documentElement.setAttributeNS(XMLNS, `xmlns:ns${n}`, ns);
	return `ns${n}:`;
}

function create(doc, parent, field) {
	const element = doc.createElementNS(field.ns || null, `${prefixFor(doc, parent, field.ns)}${field.name}`);
	if (field.type === "complex") {
		const chosen = new Set();
		for (const each of field.children) {
			if (each.min < 1) continue;
			if (each.choice) {
				if (chosen.has(each.choice)) continue;
				chosen.add(each.choice);
			}
			element.append(create(doc, element, each));
		}
	} else element.textContent = startingValue(field);
	return element;
}

/** Takes the element out, with the `<!--Optional:-->` comments just before it. */
function remove(element) {
	let previous = element.previousSibling;
	while (previous && (previous.nodeType === 8 || (previous.nodeType === 3 && previous.nodeValue.trim() === ""))) {
		const before = previous.previousSibling;
		if (previous.nodeType === 8) previous.remove();
		previous = before;
	}
	element.remove();
}

/**
 * The form for `xml`. `onChange(xml)` gets the new envelope after each edit; `t` translates.
 * Without a shape (an imported request) the form follows the envelope's own elements.
 */
export function formView({ xml, shape, onChange, t }) {
	const box = el("div", { class: "soap-form" });
	const { doc, error } = parseXml(xml);
	const body = doc ? bodyOf(doc) : null;
	if (body == null) {
		box.append(
			el("div", { class: "k-notice warn" }, [
				icon("alert"),
				el("span", {
					text: error
						? t("The envelope is not well-formed XML; fix it in the Envelope tab.")
						: t("There is no soap:Body in the envelope."),
				}),
			]),
		);
		return box;
	}
	const commit = () => onChange(prettyEnvelope(new XMLSerializer().serializeToString(doc)) ?? xml);
	const redraw = () => {
		const scroll = box.parentElement?.scrollTop ?? 0;
		draw();
		if (box.parentElement) box.parentElement.scrollTop = scroll;
	};

	const valueInput = (element, field) => {
		const value = element.textContent;
		let control;
		const mark = () => {
			const problem = field && control.value.trim() !== "?" ? checkValue(field, control.value) : null;
			control.classList.toggle("soap-invalid", problem !== null);
			control.title = problem
				? Object.entries(problem[1]).reduce((out, [k, v]) => out.replaceAll(`{${k}}`, String(v)), t(problem[0]))
				: "";
		};
		const write = () => {
			element.textContent = control.value;
			mark();
			commit();
		};
		if (field && (field.enum.length > 0 || field.type === "boolean")) {
			const options = field.enum.length > 0 ? field.enum : ["true", "false"];
			control = el("select", { class: "k-select soap-form-input", "aria-label": field.name });
			for (const option of options.includes(value) ? options : [value, ...options])
				control.append(el("option", { value: option, text: option }));
			control.value = value;
			control.addEventListener("change", write);
			mark();
			return control;
		}
		control = el("input", {
			class: "k-input soap-form-input",
			value,
			spellcheck: "false",
			"aria-label": field?.name ?? element.localName,
			inputmode: field && NUMBERS.test(field.type) ? "decimal" : undefined,
		});
		control.addEventListener("input", write);
		mark();
		const picker = { date: "date", dateTime: "datetime-local", time: "time" }[field?.type];
		if (!picker) return control;
		const native = el("input", {
			type: picker,
			class: "soap-form-picker",
			step: picker === "date" ? undefined : "1",
			title: t("Pick"),
			"aria-label": t("Pick"),
		});
		native.addEventListener("change", () => {
			if (native.value === "") return;
			control.value = picker === "datetime-local" && native.value.length === 16 ? `${native.value}:00` : native.value;
			write();
		});
		return el("div", { class: "soap-form-date" }, [control, native]);
	};

	const label = (name, field) =>
		el("span", { class: "soap-form-label", title: field?.documentation || undefined }, [
			el("span", { text: name }),
			field && field.min > 0 && !field.choice ? el("span", { class: "soap-form-required", text: "*" }) : null,
			field ? el("span", { class: "soap-form-type", text: typeHint(field) }) : null,
		]);

	const removeButton = (element) =>
		el(
			"button",
			{
				type: "button",
				class: "k-button ghost icon small",
				title: t("Remove"),
				"aria-label": `${t("Remove")} ${element.localName}`,
				onclick: () => {
					remove(element);
					commit();
					redraw();
				},
			},
			[icon("close")],
		);

	/** The element's fields: by the schema when there is one, else by what is there. */
	function fieldsOf(element, fields) {
		const rows = [];
		if (fields === null) {
			for (const each of elementsOf(element)) rows.push(...instance(each, null, true));
			return rows;
		}
		const { matched, counts } = matchChildren(element, fields);
		const presentChoices = new Set(fields.filter((f) => f.choice && counts.get(f) > 0).map((f) => f.choice));
		for (const field of fields) {
			const instances = matched.filter((each) => each.field === field).map((each) => each.element);
			const removable = instances.length > field.min || field.choice !== "";
			for (const each of instances) rows.push(...instance(each, field, removable));
			const room = field.max === -1 || instances.length < field.max;
			const blockedByChoice = field.choice && presentChoices.has(field.choice) && instances.length === 0;
			if (room && !blockedByChoice && (instances.length === 0 || field.max !== 1))
				rows.push(
					el(
						"button",
						{
							type: "button",
							class: `k-button ghost small soap-form-add${instances.length === 0 && field.min > 0 ? " soap-form-missing" : ""}`,
							onclick: () => {
								const fresh = create(doc, element, field);
								const after = instances.at(-1);
								const laterField = fields.slice(fields.indexOf(field) + 1);
								const before = matched.find((each) => laterField.includes(each.field))?.element;
								if (after) after.after(fresh);
								else if (before) before.before(fresh);
								else element.append(fresh);
								commit();
								redraw();
							},
						},
						[icon("plus"), document.createTextNode(field.name)],
					),
				);
		}
		for (const { element: each, field } of matched)
			if (field === null) rows.push(...instance(each, null, true, true));
		return rows;
	}

	function instance(element, field, removable, unknown = false) {
		const complex = field ? field.type === "complex" : elementsOf(element).length > 0;
		if (complex) {
			const inner = field && !field.recursive ? field.children : null;
			return [
				el("fieldset", { class: `soap-form-group${unknown ? " soap-form-unknown" : ""}` }, [
					el("legend", {}, [
						label(element.localName, field),
						removable ? removeButton(element) : null,
					]),
					...fieldsOf(element, inner),
				]),
			];
		}
		return [
			el("div", { class: `soap-form-row${unknown ? " soap-form-unknown" : ""}`, "data-field": element.localName }, [
				label(element.localName, field),
				valueInput(element, field),
				removable ? removeButton(element) : el("span"),
			]),
		];
	}

	function draw() {
		box.replaceChildren(
			...(shape === null || shape === undefined
				? [el("p", { class: "k-muted k-small", text: t("No schema for this request: the form follows the envelope.") })]
				: []),
			...fieldsOf(body, shape ?? null),
		);
	}
	draw();
	return box;
}
