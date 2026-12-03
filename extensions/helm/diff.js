/** Line differences between two texts (Myers' algorithm), grouped in hunks with some context around. */

export function diffLines(before, after) {
	const a = String(before ?? "").split("\n");
	const b = String(after ?? "").split("\n");
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) start++;
	let endA = a.length;
	let endB = b.length;
	while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
		endA--;
		endB--;
	}
	const middle = myers(a.slice(start, endA), b.slice(start, endB));
	return [
		...a.slice(0, start).map((text, index) => ({ type: "same", text, left: index + 1, right: index + 1 })),
		...middle.map((each) => ({
			...each,
			left: each.left === undefined ? undefined : each.left + start + 1,
			right: each.right === undefined ? undefined : each.right + start + 1,
		})),
		...a.slice(endA).map((text, index) => ({ type: "same", text, left: endA + index + 1, right: endB + index + 1 })),
	];
}

function myers(a, b) {
	const n = a.length;
	const m = b.length;
	if (n === 0) return b.map((text, index) => ({ type: "add", text, right: index }));
	if (m === 0) return a.map((text, index) => ({ type: "remove", text, left: index }));
	const max = n + m;
	if (max > 40_000) return [...a.map((text, index) => ({ type: "remove", text, left: index })), ...b.map((text, index) => ({ type: "add", text, right: index }))];
	const offset = max;
	let v = new Int32Array(2 * max + 2);
	const trace = [];
	for (let d = 0; d <= max; d++) {
		trace.push(v.slice());
		for (let k = -d; k <= d; k += 2) {
			let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
			let y = x - k;
			while (x < n && y < m && a[x] === b[y]) {
				x++;
				y++;
			}
			v[offset + k] = x;
			if (x >= n && y >= m) return backtrack(trace, a, b, offset, d);
		}
	}
	return [];
}

function backtrack(trace, a, b, offset, last) {
	const out = [];
	let x = a.length;
	let y = b.length;
	for (let d = last; d >= 0; d--) {
		const v = trace[d];
		const k = x - y;
		const previousK = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? k + 1 : k - 1;
		const previousX = v[offset + previousK];
		const previousY = previousX - previousK;
		while (x > previousX && y > previousY) {
			out.push({ type: "same", text: a[x - 1], left: x - 1, right: y - 1 });
			x--;
			y--;
		}
		if (d > 0) {
			if (x === previousX) out.push({ type: "add", text: b[y - 1], right: y - 1 });
			else out.push({ type: "remove", text: a[x - 1], left: x - 1 });
		}
		x = previousX;
		y = previousY;
	}
	return out.reverse();
}

/** The changed lines with `context` lines around them; long unchanged stretches become one gap. */
export function hunks(lines, context = 3) {
	const keep = new Array(lines.length).fill(false);
	lines.forEach((line, index) => {
		if (line.type === "same") return;
		for (let i = Math.max(0, index - context); i <= Math.min(lines.length - 1, index + context); i++) keep[i] = true;
	});
	const out = [];
	let skipped = 0;
	lines.forEach((line, index) => {
		if (keep[index]) {
			if (skipped > 0) out.push({ type: "gap", count: skipped });
			skipped = 0;
			out.push(line);
		} else skipped++;
	});
	if (skipped > 0 && out.length > 0) out.push({ type: "gap", count: skipped });
	return out;
}

export const changeCount = (lines) => ({
	added: lines.filter((line) => line.type === "add").length,
	removed: lines.filter((line) => line.type === "remove").length,
});
