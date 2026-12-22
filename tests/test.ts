import { test as base } from "@playwright/test";
import { closeLaunched } from "./launch.js";

/** What a test leaves to be closed (its stand-in servers), after its Kalem. */
export const cleanup: (() => Promise<unknown>)[] = [];

/**
 * Playwright's `test`, which closes every Kalem a test launched when it ends. Left open they pile up over
 * a run, slow the machine down until steps miss their moment, and hold the connections of stand-in servers.
 */
export const test = base.extend<{ closed: undefined }>({
	closed: [
		async ({}, use) => {
			await use(undefined);
			await closeLaunched();
			const failures: unknown[] = [];
			for (const close of cleanup.splice(0)) await close().catch((error) => failures.push(error));
			if (failures.length > 0) throw failures[0];
		},
		{ auto: true, timeout: 60_000 },
	],
});
