export const LIMITS = { users: 50, iterations: 10_000, thinkMs: 60_000 };

const clamp = (value, min, max, fallback) => {
	const number = Math.round(Number(value));
	return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
};

export const normalizePlan = (raw = {}) => ({
	users: clamp(raw.users, 1, LIMITS.users, 5),
	iterations: clamp(raw.iterations, 1, LIMITS.iterations, 20),
	thinkMs: clamp(raw.thinkMs, 0, LIMITS.thinkMs, 0),
});

export function percentile(sorted, p) {
	if (sorted.length === 0) return 0;
	const rank = Math.ceil((p / 100) * sorted.length) - 1;
	return sorted[Math.min(sorted.length - 1, Math.max(0, rank))];
}

/** samples: { at (ms from start), ms, ok, status, error? } */
export function summarize(samples, elapsedMs) {
	const times = samples.map((each) => each.ms).sort((a, b) => a - b);
	const errors = samples.filter((each) => !each.ok);
	const reasons = {};
	for (const each of errors) {
		const reason = each.error ?? `HTTP ${each.status}`;
		reasons[reason] = (reasons[reason] ?? 0) + 1;
	}
	return {
		count: samples.length,
		errors: errors.length,
		errorRate: samples.length ? errors.length / samples.length : 0,
		perSecond: elapsedMs > 0 ? (samples.length * 1000) / elapsedMs : 0,
		min: times[0] ?? 0,
		max: times.at(-1) ?? 0,
		avg: times.length ? Math.round(times.reduce((sum, each) => sum + each, 0) / times.length) : 0,
		p50: percentile(times, 50),
		p90: percentile(times, 90),
		p95: percentile(times, 95),
		p99: percentile(times, 99),
		reasons: Object.entries(reasons)
			.sort((a, b) => b[1] - a[1])
			.slice(0, 5)
			.map(([reason, count]) => ({ reason, count })),
	};
}

/** Runs `users` loops of `iterations` calls each; `send()` resolves to { ok, status, error? }. */
export async function runLoad({ plan, send, stopped, onProgress, now = () => performance.now(), wait }) {
	const { users, iterations, thinkMs } = normalizePlan(plan);
	const started = now();
	const samples = [];
	let sent = 0;
	let lastPost = 0;
	const post = (done) => {
		const at = now();
		if (!done && at - lastPost < 250) return;
		const fresh = samples.slice(sent);
		sent = samples.length;
		lastPost = at;
		onProgress({ done, total: users * iterations, samples: fresh, stats: summarize(samples, at - started) });
	};
	const user = async () => {
		for (let i = 0; i < iterations && !stopped(); i++) {
			const begin = now();
			let result;
			try {
				result = await send();
			} catch (error) {
				result = { ok: false, status: 0, error: error.message };
			}
			samples.push({ at: Math.round(begin - started), ms: Math.round(now() - begin), ...result });
			post(false);
			if (thinkMs > 0 && i < iterations - 1 && !stopped()) await wait(thinkMs);
		}
	};
	await Promise.all(Array.from({ length: users }, user));
	post(true);
	return summarize(samples, now() - started);
}
