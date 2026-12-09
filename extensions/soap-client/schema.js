/** An envelope checked against its operation's shape (see `shapeBody` in wsdl.js). */

import { ENVELOPE } from "./wsdl.js";

const XSI = "http://www.w3.org/2001/XMLSchema-instance";

export function parseXml(text) {
	const doc = new DOMParser().parseFromString(String(text ?? ""), "application/xml");
	const error = doc.querySelector("parsererror");
	return error ? { doc: null, error: error.textContent.split("\n")[0] } : { doc, error: null };
}

export const elementsOf = (node) => [...(node?.children ?? [])];

export function bodyOf(doc) {
	const root = doc?.documentElement;
	if (!root || root.localName !== "Envelope") return null;
	return elementsOf(root).find(
		(each) => each.localName === "Body" && Object.values(ENVELOPE).includes(each.namespaceURI),
	);
}

/** The line (from 0) of each element's start tag, in document order. */
export function elementLines(text) {
	const lines = [];
	const source = String(text ?? "");
	const token = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<![^>]*>|<([A-Za-z_][\w.:-]*)/g;
	let line = 0;
	let at = 0;
	for (const match of source.matchAll(token)) {
		for (let i = at; i < match.index; i++) if (source.charCodeAt(i) === 10) line++;
		at = match.index;
		if (match[1] !== undefined) lines.push(line);
	}
	return lines;
}

const sameName = (element, field) =>
	element.localName === field.name && (element.namespaceURI ?? "") === (field.ns ?? "");

/** Each child element with the field it is for (or null), and how many each field has. */
export function matchChildren(element, fields) {
	const counts = new Map(fields.map((field) => [field, 0]));
	const matched = elementsOf(element).map((each) => {
		const field =
			fields.find((candidate) => sameName(each, candidate)) ??
			fields.find((candidate) => candidate.name === each.localName) ??
			null;
		if (field) counts.set(field, counts.get(field) + 1);
		return { element: each, field };
	});
	return { matched, counts };
}

const INTEGER_RANGES = {
	byte: [-128, 127],
	short: [-32768, 32767],
	int: [-2147483648, 2147483647],
	unsignedByte: [0, 255],
	unsignedShort: [0, 65535],
	unsignedInt: [0, 4294967295],
	nonNegativeInteger: [0, Infinity],
	positiveInteger: [1, Infinity],
	nonPositiveInteger: [-Infinity, 0],
	negativeInteger: [-Infinity, -1],
	long: [-Infinity, Infinity],
	unsignedLong: [0, Infinity],
	integer: [-Infinity, Infinity],
};
const ZONE = "(Z|[+-]\\d{2}:\\d{2})?";
const DATE = new RegExp(`^-?(\\d{4,})-(\\d{2})-(\\d{2})${ZONE}$`);
const DATE_TIME = new RegExp(`^-?(\\d{4,})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2}):(\\d{2})(\\.\\d+)?${ZONE}$`);
const TIME = new RegExp(`^(\\d{2}):(\\d{2}):(\\d{2})(\\.\\d+)?${ZONE}$`);

const realDate = (year, month, day) => {
	const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
	return date.getUTCMonth() === Number(month) - 1 && date.getUTCDate() === Number(day);
};

/** What is wrong with a value for the field: `[message, values]`, or null. */
export function checkValue(field, raw) {
	const value = String(raw ?? "").trim();
	if (value.includes("${")) return null;
	if (field.enum.length > 0 && !field.enum.includes(value))
		return ["“{value}” is not one of {list}", { value, list: field.enum.join(", ") }];
	if (field.type in INTEGER_RANGES) {
		if (!/^[+-]?\d+$/.test(value)) return ["“{value}” is not a whole number ({type})", { value, type: field.type }];
		const [low, high] = INTEGER_RANGES[field.type];
		const number = Number(value);
		if (number < low || number > high)
			return ["{value} is out of range for {type}", { value, type: field.type }];
	} else if (["decimal", "double", "float"].includes(field.type)) {
		const special = field.type !== "decimal" && /^(-?INF|NaN)$/.test(value);
		if (!special && !/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(value))
			return ["“{value}” is not a number ({type})", { value, type: field.type }];
		if (field.type === "decimal" && /[eE]/.test(value))
			return ["“{value}” is not a number ({type})", { value, type: field.type }];
	} else if (field.type === "boolean") {
		if (!/^(true|false|1|0)$/.test(value)) return ["“{value}” is not true or false", { value }];
	} else if (field.type === "date") {
		const match = DATE.exec(value);
		if (!match || !realDate(match[1], match[2], match[3]))
			return ["“{value}” is not a date (YYYY-MM-DD)", { value }];
	} else if (field.type === "dateTime") {
		const match = DATE_TIME.exec(value);
		if (!match || !realDate(match[1], match[2], match[3]) || Number(match[4]) > 24)
			return ["“{value}” is not a date and time (YYYY-MM-DDThh:mm:ss)", { value }];
	} else if (field.type === "time") {
		if (!TIME.test(value)) return ["“{value}” is not a time (hh:mm:ss)", { value }];
	}
	const length = [...String(raw ?? "")].length;
	if (field.minLength >= 0 && length < field.minLength)
		return ["Shorter than {n} characters", { n: field.minLength }];
	if (field.maxLength >= 0 && length > field.maxLength)
		return ["Longer than {n} characters", { n: field.maxLength }];
	if (field.pattern) {
		try {
			if (!new RegExp(`^(?:${field.pattern})$`, "u").test(String(raw ?? "")))
				return ["“{value}” does not match the pattern {pattern}", { value, pattern: field.pattern }];
		} catch {
			// An XSD pattern JavaScript cannot read is not checked.
		}
	}
	return null;
}

/** A short type label for a field: `int`, `date`, `enum`, `1..*`… */
export function typeHint(field) {
	const occurs =
		field.min === 1 && field.max === 1
			? ""
			: ` ${field.min}..${field.max === -1 ? "*" : field.max}`;
	return `${field.enum.length > 0 ? "enum" : field.type}${occurs}`;
}

const fill = (text, values = {}) =>
	Object.entries(values).reduce((out, [k, v]) => out.replaceAll(`{${k}}`, String(v)), text);

/**
 * Checks the envelope against the shape: missing and unknown elements, too many of one,
 * values of the wrong type, and `?` left from the sample. Each issue has the line it is on.
 */
export function validateEnvelope(text, shape, t = (s) => s) {
	const issues = [];
	const { doc, error } = parseXml(text);
	if (doc === null) return { issues: [{ line: 0, severity: "error", path: "", message: fill(t("Not well-formed XML: {error}"), { error }) }] };
	const body = bodyOf(doc);
	if (!body) return { issues: [{ line: 0, severity: "error", path: "", message: t("There is no soap:Body in the envelope.") }] };
	const lines = elementLines(text);
	const order = new Map([...doc.getElementsByTagName("*")].map((each, i) => [each, i]));
	const lineOf = (element) => lines[order.get(element)] ?? 0;
	const say = (element, severity, message, values, path) =>
		issues.push({ line: lineOf(element), severity, path, message: fill(t(message), values) });

	const walk = (element, fields, path) => {
		const { matched, counts } = matchChildren(element, fields);
		for (const { element: each, field } of matched) {
			const here = `${path}/${each.localName}`;
			if (field === null) {
				say(each, "error", "{name} is not in the schema here", { name: each.localName }, here);
				continue;
			}
			if ((each.namespaceURI ?? "") !== (field.ns ?? ""))
				say(each, "warn", "{name} should be in namespace “{ns}”", { name: field.name, ns: field.ns || "—" }, here);
			if (each.getAttributeNS(XSI, "nil") === "true") continue;
			if (field.type === "complex") {
				if (!field.recursive) walk(each, field.children, here);
				continue;
			}
			if (elementsOf(each).length > 0) {
				say(each, "error", "{name} takes a value, not elements", { name: field.name }, here);
				continue;
			}
			const value = each.textContent;
			if (value.trim() === "?") {
				say(each, "warn", "{name} is not filled in (still “?”)", { name: field.name }, here);
				continue;
			}
			if (value.trim() === "" && field.type === "string" && field.enum.length === 0) continue;
			const problem = checkValue(field, value);
			if (problem) say(each, "error", `{name}: ${t(problem[0])}`, { name: field.name, ...problem[1] }, here);
		}
		const choices = new Map();
		for (const field of fields) {
			if (field.choice) {
				const list = choices.get(field.choice) ?? [];
				list.push(field);
				choices.set(field.choice, list);
				continue;
			}
			const count = counts.get(field);
			if (count < field.min)
				say(element, "error", "{name} is required in {parent}", { name: field.name, parent: element.localName }, `${path}/${field.name}`);
			if (field.max !== -1 && count > field.max)
				say(element, "error", "{name} may be there at most {n} times", { name: field.name, n: field.max }, `${path}/${field.name}`);
		}
		for (const group of choices.values()) {
			const present = group.filter((field) => counts.get(field) > 0);
			if (present.length > 1)
				say(element, "error", "Only one of {list} may be there", { list: group.map((f) => f.name).join(", ") }, path);
			if (present.length === 0 && group.every((field) => field.min > 0))
				say(element, "error", "One of {list} is required", { list: group.map((f) => f.name).join(", ") }, path);
		}
	};
	walk(body, shape, "");
	issues.sort((a, b) => a.line - b.line);
	return { issues };
}
