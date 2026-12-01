/** Shared by the host code and the tabs. */

/** A step that gives about 250 points over the range, rounded to a whole second. */
export const stepFor = (seconds) => Math.max(1, Math.round(seconds / 250));

/** Series labels as PromQL writes them: `up{job="api", instance="a:9090"}`. */
export function seriesName(metric) {
	const { __name__: name = "", ...labels } = metric ?? {};
	const inner = Object.entries(labels)
		.map(([key, value]) => `${key}="${value}"`)
		.join(", ");
	return inner ? `${name}{${inner}}` : name || "{}";
}

/** A value for people: 1234567 → 1.23M, 0.000123 → 123µ, with the locale's digits. */
export function formatValue(value, language) {
	const n = Number(value);
	if (!Number.isFinite(n)) return String(value);
	const abs = Math.abs(n);
	if (abs !== 0 && abs < 0.001) {
		const units = [[1e-3, "m"], [1e-6, "µ"], [1e-9, "n"]];
		const [scale, unit] = units.find(([each]) => abs >= each) ?? units.at(-1);
		return `${new Intl.NumberFormat(language, { maximumSignificantDigits: 3 }).format(n / scale)}${unit}`;
	}
	return new Intl.NumberFormat(language, { notation: abs >= 10_000 ? "compact" : "standard", maximumSignificantDigits: abs >= 10_000 ? 3 : 4 }).format(n);
}
