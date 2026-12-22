const PACK_FROM = 4096;
const PIECES = /[^>}]*[>}]|[^>}]+$/g;
const END = "\0";

const through = async (bytes, stream) =>
	new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());

const toBase64 = (bytes) =>
	new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(new Blob([bytes]));
	});

const fromBase64 = (text) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

/** JSON, its repeated pieces kept once: gzip alone only sees repeats within 32 KB, less than one big envelope. */
export async function pack(value) {
	const json = JSON.stringify(value);
	if (json === undefined || json.length < PACK_FROM) return value;
	const known = new Map();
	const steps = [];
	let last = 0;
	for (const [piece] of json.matchAll(PIECES)) {
		let at = known.get(piece);
		if (at === undefined) {
			at = known.size;
			known.set(piece, at);
		}
		steps.push(at - last);
		last = at;
	}
	const text = `${[...known.keys()].join(END)}${END}${END}${steps.join(",")}`;
	const bytes = await through(new TextEncoder().encode(text), new CompressionStream("gzip"));
	return { packed: 1, data: await toBase64(bytes) };
}

export async function unpack(kept) {
	if (kept?.packed !== 1 || typeof kept.data !== "string") return kept;
	const bytes = await through(fromBase64(kept.data), new DecompressionStream("gzip"));
	const text = new TextDecoder().decode(bytes);
	const split = text.indexOf(END + END);
	const pieces = text.slice(0, split).split(END);
	let at = 0;
	const out = text
		.slice(split + 2)
		.split(",")
		.map((step) => {
			at += Number(step);
			return pieces[at];
		});
	return JSON.parse(out.join(""));
}

const isFull = (error) => /keeps too much|at most \d+ MB/i.test(error?.message ?? "");

/**
 * The extension's storage with big values packed and changes to a key made in order.
 * Values read are shared: change them only through `update`. When it is full, `makeRoom(key)` is asked,
 * again and again until it gives false, to drop what can be got again.
 */
export function createStore(storage, makeRoom = async () => false) {
	const cache = new Map();
	const queues = new Map();

	const inOrder = (key, task) => {
		const run = (queues.get(key) ?? Promise.resolve()).then(task);
		queues.set(
			key,
			run.catch(() => {}),
		);
		return run;
	};

	async function read(key, fallback = null) {
		if (!cache.has(key)) {
			const value = await unpack(await storage.get(key));
			if (!cache.has(key)) cache.set(key, value);
		}
		return cache.get(key) ?? fallback;
	}

	async function write(key, value) {
		const packed = await pack(value);
		for (;;) {
			try {
				await storage.set(key, packed);
				break;
			} catch (error) {
				if (!isFull(error)) throw error;
				if (!(await makeRoom(key)))
					throw new Error(
						"There is no room left to keep this: Kalem gives an extension 5 MB. Remove test suites or services you no longer use, then try again.",
					);
			}
		}
		cache.set(key, value);
	}

	return {
		read,
		set: (key, value) => inOrder(key, () => write(key, value)),
		/** `change` gives the next value, leaving the one it gets as it was. */
		update: (key, fallback, change) =>
			inOrder(key, async () => {
				const next = change(await read(key, fallback));
				await write(key, next);
				return next;
			}),
		remove: (key) =>
			inOrder(key, async () => {
				await storage.set(key, null);
				cache.delete(key);
			}),
		drop: (key) => cache.delete(key),
		keys: () => storage.keys(),
	};
}
