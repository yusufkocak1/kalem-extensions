/** XPath over a SOAP message, with the prefixes it declares and SoapUI's `declare namespace`. */

import { ENVELOPE } from "./wsdl.js";

export const parse = (xml) => {
	const doc = new DOMParser().parseFromString(String(xml ?? "").trim(), "application/xml");
	return doc.querySelector("parsererror") ? null : doc;
};

/** The prefixes an XPath can use on a document: its own, and ns1, ns2… for its default namespaces. */
function prefixesOf(doc) {
	const prefixes = {};
	const defaults = new Set();
	for (const node of doc.getElementsByTagName("*")) {
		for (const attr of node.attributes)
			if (attr.prefix === "xmlns") prefixes[attr.localName] ??= attr.value;
		if (node.namespaceURI && !node.prefix) defaults.add(node.namespaceURI);
	}
	const known = new Set(Object.values(prefixes));
	let n = 0;
	for (const uri of defaults) {
		if (known.has(uri)) continue;
		let name;
		do name = `ns${++n}`;
		while (Object.hasOwn(prefixes, name));
		prefixes[name] = uri;
	}
	return prefixes;
}

/** SoapUI's `declare namespace p='…';` lines for a document, to paste above an XPath. */
export function declarations(xml) {
	const doc = parse(xml);
	if (doc === null) return "";
	return Object.entries(prefixesOf(doc))
		.filter(([, uri]) => uri !== "http://www.w3.org/2001/XMLSchema-instance")
		.map(([prefix, uri]) => `declare namespace ${prefix}='${uri}';`)
		.join("\n");
}

/** An XPath for an element that `xpathValue` reads back: `//p:name` when that is enough, else the full path. */
export function xpathOf(element) {
	const doc = element.ownerDocument;
	const byUri = new Map(Object.entries(prefixesOf(doc)).map(([prefix, uri]) => [uri, prefix]));
	const step = (node) => {
		const prefix = node.namespaceURI ? byUri.get(node.namespaceURI) : null;
		return prefix ? `${prefix}:${node.localName}` : node.localName;
	};
	const same = [...doc.getElementsByTagNameNS(element.namespaceURI ?? "", element.localName)];
	const leafHasNoChildren = element.children.length === 0;
	if (same.length === 1 && leafHasNoChildren) return `//${step(element)}`;
	const parts = [];
	for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
		const siblings = node.parentElement
			? [...node.parentElement.children].filter(
					(each) => each.localName === node.localName && each.namespaceURI === node.namespaceURI,
				)
			: [node];
		parts.unshift(siblings.length > 1 ? `${step(node)}[${siblings.indexOf(node) + 1}]` : step(node));
	}
	return `/${parts.join("/")}`;
}

const DECLARE = /declare\s+namespace\s+([\w.-]+)\s*=\s*(['"])(.*?)\2\s*;?/g;

function evaluate(xml, expression, namespaces = {}) {
	const doc = typeof xml === "object" && xml !== null ? xml : parse(xml);
	if (doc === null) throw new Error("not-xml");
	const declared = { ...namespaces };
	const path = String(expression ?? "")
		.replace(DECLARE, (_, prefix, _quote, uri) => {
			declared[prefix] = uri;
			return "";
		})
		.trim();
	const prefixes = {
		soapenv: ENVELOPE["1.1"],
		soap12: ENVELOPE["1.2"],
		...prefixesOf(doc),
		...declared,
	};
	const result = doc.evaluate(
		path,
		doc,
		(prefix) => prefixes[prefix] ?? null,
		XPathResult.ANY_TYPE,
		null,
	);
	return { doc, result };
}

/** An XPath's value on a document: text for a node, the number, string or boolean otherwise. */
export function xpathValue(xml, expression) {
	const { result } = evaluate(xml, expression);
	switch (result.resultType) {
		case XPathResult.NUMBER_TYPE:
			return String(result.numberValue);
		case XPathResult.STRING_TYPE:
			return result.stringValue;
		case XPathResult.BOOLEAN_TYPE:
			return String(result.booleanValue);
		default: {
			const node = result.iterateNext();
			return node === null ? null : node.textContent.trim();
		}
	}
}

/** The document with the first node an XPath finds given a new text; null when nothing matches. */
export function xpathSet(xml, expression, value) {
	const { doc, result } = evaluate(xml, expression);
	if (result.resultType < XPathResult.UNORDERED_NODE_ITERATOR_TYPE) return null;
	const node = result.iterateNext();
	if (node === null) return null;
	node.textContent = value;
	return new XMLSerializer().serializeToString(doc);
}

/** The nodes an XPath finds on a document, or its number, string or boolean as a text. */
export function xpathAll(doc, expression, namespaces) {
	const { result } = evaluate(doc, expression, namespaces);
	if (result.resultType === XPathResult.NUMBER_TYPE) return [String(result.numberValue)];
	if (result.resultType === XPathResult.STRING_TYPE) return [result.stringValue];
	if (result.resultType === XPathResult.BOOLEAN_TYPE) return [String(result.booleanValue)];
	const nodes = [];
	for (let node = result.iterateNext(); node !== null; node = result.iterateNext()) nodes.push(node);
	return nodes;
}
