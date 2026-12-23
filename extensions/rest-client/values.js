/** A value of a response, or a place in a body: `$…` is a JSONPath, `header:Name` a header, the rest an XPath. */

import { jsonSet, jsonValue } from "./json-path.js";
import { xpathSet, xpathValue } from "./xpath.js";

const HEADER = /^header:\s*(.+)$/i;
const isJsonPath = (expression) => expression.trimStart().startsWith("$");

export function headerOf(headers, name) {
	const wanted = name.trim().toLowerCase();
	return Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === wanted)?.[1] ?? null;
}

export function valueOf({ body, headers }, expression) {
	const text = String(expression ?? "").trim();
	const header = HEADER.exec(text);
	if (header) return headerOf(headers, header[1]);
	return isJsonPath(text) ? jsonValue(body, text) : xpathValue(body, text);
}

export const setValue = (body, expression, value) => (isJsonPath(String(expression ?? "")) ? jsonSet : xpathSet)(body, String(expression ?? "").trim(), value);

/** What is wrong with an expression, or with the text it was run on, as a translation's key and values. */
export function whatFailed(error, expression) {
	if (error.message === "not-json") return ["The body is not JSON", {}];
	if (error.message === "not-xml") return ["The body is not XML", {}];
	return [isJsonPath(String(expression ?? "")) ? "JSONPath: {error}" : "XPath: {error}", { error: error.message }];
}
