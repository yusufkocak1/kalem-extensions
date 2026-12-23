import assert from "node:assert/strict";
import test from "node:test";
import { connectionStore } from "../shared/connections.js";

/** Kalem's storage: a value written as encrypted is told apart by `secret`. */
function fakeKalem({ canEncrypt, stored = {} }) {
	const values = new Map(Object.entries(stored));
	const secret = new Set();
	return {
		values,
		secret,
		ui: { handle: async () => {} },
		storage: {
			...(canEncrypt === undefined ? {} : { canEncrypt: async () => canEncrypt }),
			get: async (key) => structuredClone(values.get(key)),
			async set(key, value, options) {
				if (value === null) values.delete(key);
				else values.set(key, structuredClone(value));
				if (options?.encrypted) secret.add(key);
			},
		},
	};
}
const t = (text) => text;
const normalize = ({ encrypted, ...raw }) => ({ password: "", savePassword: false, ...raw });
const open = (kalem) => connectionStore(kalem, t, { normalize });
const plain = (kalem) => JSON.stringify([...kalem.values].filter(([key]) => !kalem.secret.has(key)));

test("a kept password is encrypted, and is there after a restart", async () => {
	const kalem = fakeKalem({ canEncrypt: true });
	await (await open(kalem)).save({ id: "a", name: "A", password: "s3cret", savePassword: true });
	assert.ok(!plain(kalem).includes("s3cret"));
	const again = await open(kalem);
	assert.equal(again.resolved(again.get("a")).password, "s3cret");
	assert.equal(again.hasSecret(again.get("a")), true);
});

test("passwords kept in the open by an older version are encrypted at the first start", async () => {
	const kalem = fakeKalem({ canEncrypt: true, stored: { connections: [{ id: "a", name: "A", password: "s3cret", savePassword: true }] } });
	const store = await open(kalem);
	assert.ok(!plain(kalem).includes("s3cret"));
	assert.equal(store.resolved(store.get("a")).password, "s3cret");
});

test("a Kalem or a computer that cannot encrypt keeps them as before", async () => {
	for (const canEncrypt of [undefined, false]) {
		const kalem = fakeKalem({ canEncrypt });
		await (await open(kalem)).save({ id: "a", name: "A", password: "s3cret", savePassword: true });
		const again = await open(kalem);
		assert.equal(again.resolved(again.get("a")).password, "s3cret");
	}
});

test("a password that cannot be read here is asked for, and one not kept is never written", async () => {
	const kalem = fakeKalem({ canEncrypt: true, stored: { connections: [{ id: "a", name: "A", savePassword: true, encrypted: true }] } });
	const store = await open(kalem);
	assert.equal(store.hasSecret(store.get("a")), false);
	await store.save({ id: "b", name: "B", password: "typed", savePassword: false });
	assert.ok(!JSON.stringify([...kalem.values]).includes("typed"));
	assert.equal(store.resolved(store.get("b")).password, "typed");
});

test("removing a connection removes its password", async () => {
	const kalem = fakeKalem({ canEncrypt: true });
	const store = await open(kalem);
	await store.save({ id: "a", name: "A", password: "s3cret", savePassword: true });
	await store.remove("a");
	assert.ok(!JSON.stringify([...kalem.values]).includes("s3cret"));
});
