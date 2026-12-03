import { defineConfig } from "@playwright/test";

export default defineConfig({
	testDir: "./tests",
	testMatch: "*.spec.ts",
	timeout: 60_000,
	// Each test launches its own Kalem.
	workers: 1,
	// On CI's small machines a test can miss a moment now and then: it runs again, up to twice,
	// before it fails the build (and holds back the catalog). A real failure fails all three.
	retries: process.env.CI ? 2 : 0,
	reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
	outputDir: "test-results",
});
