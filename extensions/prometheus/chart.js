import { el } from "./dom.js";
import { formatValue } from "./promql.js";

const SVG = "http://www.w3.org/2000/svg";
const MAX_SERIES = 8;
const svg = (tag, attrs = {}) => {
	const node = document.createElementNS(SVG, tag);
	for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
	return node;
};

/** Round steps for an axis: 1, 2, 5 × 10ⁿ. */
function ticks(min, max, count) {
	if (min === max) return [min];
	const raw = (max - min) / count;
	const power = 10 ** Math.floor(Math.log10(raw));
	const step = [1, 2, 5, 10].map((each) => each * power).find((each) => each >= raw) ?? raw;
	const out = [];
	const top = Math.ceil(max / step - 1e-9) * step;
	for (let value = Math.floor(min / step + 1e-9) * step; value <= top + step * 1e-9; value += step) out.push(Number(value.toPrecision(12)));
	return out;
}

function timeTicks(start, end, count) {
	const span = end - start;
	const steps = [60, 300, 600, 900, 1800, 3600, 7200, 10_800, 21_600, 43_200, 86_400, 172_800];
	const step = steps.find((each) => span / each <= count) ?? 86_400 * Math.ceil(span / count / 86_400);
	const out = [];
	for (let value = Math.ceil(start / step) * step; value <= end; value += step) out.push(value);
	return out;
}

/**
 * A line chart of a range query's series (time in seconds, values as text from Prometheus):
 * at most eight drawn, a legend that hides and shows them, and a crosshair with the values at
 * the time under the pointer.
 */
export function lineChart({ series, start, end, language, label }) {
	const hidden = new Set();
	const drawn = series.slice(0, MAX_SERIES);
	const root = el("figure", { class: "pm-chart", "aria-label": label });
	const plot = el("div", { class: "pm-plot" });
	const tooltip = el("div", { class: "pm-tooltip", role: "status", hidden: true });
	const legend = el("div", { class: "pm-legend" });
	root.append(plot, legend);
	plot.append(tooltip);

	const draw = () => {
		const width = Math.max(320, plot.clientWidth || 800);
		const height = 260;
		const pad = { left: 56, right: 12, top: 12, bottom: 26 };
		const visible = drawn.map((each, index) => ({ ...each, slot: index + 1 })).filter((_, index) => !hidden.has(index));
		const values = visible.flatMap((each) => each.values.map(([, value]) => Number(value)).filter(Number.isFinite));
		let low = values.length ? Math.min(...values) : 0;
		let high = values.length ? Math.max(...values) : 1;
		if (low > 0 && low / Math.max(high, 1e-12) < 0.6) low = 0;
		if (low === high) {
			const margin = Math.abs(low) * 0.1 || 1;
			high += margin;
			low = low >= 0 && low - margin < 0 ? 0 : low - margin;
		}
		const yTicks = ticks(low, high, 4);
		low = Math.min(low, yTicks[0]);
		high = Math.max(high, yTicks.at(-1));
		const x = (time) => pad.left + ((time - start) / Math.max(1, end - start)) * (width - pad.left - pad.right);
		const y = (value) => pad.top + (1 - (value - low) / Math.max(1e-12, high - low)) * (height - pad.top - pad.bottom);
		const chart = svg("svg", { viewBox: `0 0 ${width} ${height}`, width, height, role: "img", "aria-hidden": "true" });
		for (const value of yTicks) {
			chart.append(svg("line", { x1: pad.left, x2: width - pad.right, y1: y(value), y2: y(value), class: "pm-grid" }));
			const text = svg("text", { x: pad.left - 8, y: y(value) + 4, class: "pm-axis", "text-anchor": "end" });
			text.textContent = formatValue(value, language);
			chart.append(text);
		}
		const span = end - start;
		const format = new Intl.DateTimeFormat(language, span > 172_800 ? { month: "short", day: "numeric" } : span > 43_200 ? { weekday: "short", hour: "2-digit", minute: "2-digit" } : { hour: "2-digit", minute: "2-digit" });
		for (const time of timeTicks(start, end, Math.max(3, Math.floor(width / 110)))) {
			if (x(time) > width - pad.right - 28 || x(time) < pad.left + 20) continue;
			const text = svg("text", { x: x(time), y: height - 8, class: "pm-axis", "text-anchor": "middle" });
			text.textContent = format.format(new Date(time * 1000));
			chart.append(text);
		}
		chart.append(svg("line", { x1: pad.left, x2: width - pad.right, y1: height - pad.bottom, y2: height - pad.bottom, class: "pm-baseline" }));
		for (const each of visible) {
			let path = "";
			let previous = null;
			for (const [time, raw] of each.values) {
				const value = Number(raw);
				if (!Number.isFinite(value)) {
					previous = null;
					continue;
				}
				const gap = previous !== null && time - previous > (end - start) / 40;
				path += `${path === "" || gap ? "M" : "L"}${x(time).toFixed(1)},${y(value).toFixed(1)}`;
				previous = time;
			}
			chart.append(svg("path", { d: path, class: "pm-line", style: `stroke: var(--series-${each.slot})` }));
		}
		const cross = svg("line", { y1: pad.top, y2: height - pad.bottom, class: "pm-cross", visibility: "hidden" });
		const dots = svg("g");
		chart.append(cross, dots);
		const hit = svg("rect", { x: pad.left, y: pad.top, width: width - pad.left - pad.right, height: height - pad.top - pad.bottom, fill: "transparent" });
		chart.append(hit);
		hit.addEventListener("pointermove", (event) => {
			const box = chart.getBoundingClientRect();
			const px = ((event.clientX - box.left) / box.width) * width;
			const time = start + ((px - pad.left) / (width - pad.left - pad.right)) * (end - start);
			const rows = [];
			dots.replaceChildren();
			let at = null;
			for (const each of visible) {
				let best = null;
				for (const point of each.values) if (best === null || Math.abs(point[0] - time) < Math.abs(best[0] - time)) best = point;
				if (!best || !Number.isFinite(Number(best[1]))) continue;
				at = best[0];
				rows.push({ each, value: Number(best[1]) });
				dots.append(svg("circle", { cx: x(best[0]), cy: y(Number(best[1])), r: 4, class: "pm-dot", style: `fill: var(--series-${each.slot})` }));
			}
			if (at === null) return;
			cross.setAttribute("x1", x(at));
			cross.setAttribute("x2", x(at));
			cross.setAttribute("visibility", "visible");
			rows.sort((a, b) => b.value - a.value);
			tooltip.replaceChildren(
				el("div", { class: "pm-tooltip-time", text: new Date(at * 1000).toLocaleString(language) }),
				...rows.slice(0, 10).map((row) => el("div", { class: "pm-tooltip-row" }, [el("span", { class: "pm-swatch", style: `background: var(--series-${row.each.slot})` }), el("span", { class: "pm-tooltip-name", text: row.each.name }), el("strong", { text: formatValue(row.value, language) })])),
			);
			tooltip.hidden = false;
			const left = (x(at) / width) * box.width;
			tooltip.style.left = `${Math.min(Math.max(8, left + 12), box.width - tooltip.offsetWidth - 8)}px`;
			tooltip.style.top = "8px";
		});
		hit.addEventListener("pointerleave", () => {
			tooltip.hidden = true;
			cross.setAttribute("visibility", "hidden");
			dots.replaceChildren();
		});
		plot.querySelector("svg")?.remove();
		plot.prepend(chart);
		legend.hidden = drawn.length < 2;
		legend.replaceChildren(
			...drawn.map((each, index) =>
				el(
					"button",
					{
						class: "pm-legend-item",
						type: "button",
						"aria-pressed": String(!hidden.has(index)),
						title: each.name,
						onclick: () => {
							if (hidden.has(index)) hidden.delete(index);
							else hidden.add(index);
							draw();
						},
					},
					[el("span", { class: "pm-swatch", style: `background: var(--series-${index + 1})` }), el("span", { text: each.name })],
				),
			),
		);
	};
	new ResizeObserver(() => draw()).observe(plot);
	queueMicrotask(draw);
	return root;
}
