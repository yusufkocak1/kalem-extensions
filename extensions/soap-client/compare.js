/** Two responses compared as XML: prefixes, attribute order and (if asked) element order ignored. */

const XMLNS = "http://www.w3.org/2000/xmlns/";

/**
 * The XML as lines in a canonical form. Options: `ignorePrefixes` (by local name), `ignoreOrder`
 * (siblings sorted), `structureOnly` (values left out). Text that is not XML is split as it is.
 */
export function canonicalLines(text, options = {}) {
	const source = String(text ?? "");
	const doc = new DOMParser().parseFromString(source.trim(), "application/xml");
	if (source.trim() === "" || doc.querySelector("parsererror")) return source.split(/\r?\n/);
	const { ignorePrefixes = true, ignoreOrder = false, structureOnly = false } = options;
	const nameOf = (node) => (ignorePrefixes ? node.localName : node.nodeName);
	const render = (node, depth) => {
		const pad = "  ".repeat(depth);
		const attrs = [...node.attributes]
			.filter((attr) => attr.namespaceURI !== XMLNS && attr.name !== "xmlns")
			.map((attr) => `${ignorePrefixes ? attr.localName : attr.name}="${structureOnly ? "…" : attr.value}"`)
			.sort();
		const head = `${nameOf(node)}${attrs.length ? ` ${attrs.join(" ")}` : ""}`;
		const kids = [...node.children];
		const value = kids.length === 0 ? node.textContent.trim() : "";
		if (kids.length === 0)
			return [value === "" ? `${pad}<${head}/>` : `${pad}<${head}>${structureOnly ? "…" : value}</${nameOf(node)}>`];
		let blocks = kids.map((each) => render(each, depth + 1));
		if (ignoreOrder) blocks = blocks.sort((a, b) => (a.join("\n") < b.join("\n") ? -1 : a.join("\n") > b.join("\n") ? 1 : 0));
		return [`${pad}<${head}>`, ...blocks.flat(), `${pad}</${nameOf(node)}>`];
	};
	return render(doc.documentElement, 0);
}

/** Myers' diff of two line lists: `[{ type: "same" | "del" | "add", line }]`. */
export function diffLines(a, b) {
	const n = a.length;
	const m = b.length;
	const max = n + m;
	const offset = max;
	let v = new Int32Array(2 * max + 2);
	const trace = [];
	let found = false;
	for (let d = 0; d <= max && !found; d++) {
		if (d > 2000)
			return [...a.map((line) => ({ type: "del", line })), ...b.map((line) => ({ type: "add", line }))];
		trace.push(v.slice());
		for (let k = -d; k <= d; k += 2) {
			let x =
				k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])
					? v[offset + k + 1]
					: v[offset + k - 1] + 1;
			let y = x - k;
			while (x < n && y < m && a[x] === b[y]) {
				x++;
				y++;
			}
			v[offset + k] = x;
			if (x >= n && y >= m) {
				found = true;
				break;
			}
		}
	}
	const out = [];
	let x = n;
	let y = m;
	for (let d = trace.length - 1; d >= 0; d--) {
		v = trace[d];
		const k = x - y;
		const previous =
			k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? k + 1 : k - 1;
		const px = v[offset + previous];
		const py = px - previous;
		while (x > px && y > py) {
			out.push({ type: "same", line: a[x - 1] });
			x--;
			y--;
		}
		if (d > 0) {
			if (x === px) out.push({ type: "add", line: b[y - 1] });
			else out.push({ type: "del", line: a[x - 1] });
		}
		x = px;
		y = py;
	}
	return out.reverse();
}

/**
 * Side-by-side rows: `{ kind: "same" | "change" | "del" | "add", left, right, leftNo, rightNo }`,
 * a run of deletions met with the additions after it as changed lines.
 */
export function sideBySide(a, b) {
	const ops = diffLines(a, b);
	const rows = [];
	let leftNo = 0;
	let rightNo = 0;
	for (let i = 0; i < ops.length; ) {
		if (ops[i].type === "same") {
			rows.push({ kind: "same", left: ops[i].line, right: ops[i].line, leftNo: ++leftNo, rightNo: ++rightNo });
			i++;
			continue;
		}
		const dels = [];
		const adds = [];
		while (i < ops.length && ops[i].type === "del") dels.push(ops[i++].line);
		while (i < ops.length && ops[i].type === "add") adds.push(ops[i++].line);
		for (let j = 0; j < Math.max(dels.length, adds.length); j++) {
			const left = dels[j];
			const right = adds[j];
			rows.push({
				kind: left !== undefined && right !== undefined ? "change" : left !== undefined ? "del" : "add",
				left: left ?? null,
				right: right ?? null,
				leftNo: left !== undefined ? ++leftNo : null,
				rightNo: right !== undefined ? ++rightNo : null,
			});
		}
	}
	return rows;
}

export function summary(rows) {
	const count = (kind) => rows.filter((row) => row.kind === kind).length;
	return { changed: count("change"), removed: count("del"), added: count("add") };
}
