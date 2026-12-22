import { type ElectronApplication, type FrameLocator, expect } from "@playwright/test";

/** The lowest contrast of the texts a selector finds with what is behind them, as WCAG counts it. */
function lowest(nodes: Element[]): { ratio: number; text: string } {
	const canvas = document.createElement("canvas");
	canvas.width = canvas.height = 1;
	const context = canvas.getContext("2d", { willReadFrequently: true }) as CanvasRenderingContext2D;
	const over = (colors: string[]) => {
		context.clearRect(0, 0, 1, 1);
		for (const color of colors) {
			context.fillStyle = color;
			context.fillRect(0, 0, 1, 1);
		}
		return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
	};
	const luminance = (color: number[]) => {
		const [r, g, b] = color.map((value) => (value / 255 <= 0.03928 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4));
		return 0.2126 * r + 0.7152 * g + 0.0722 * b;
	};
	const all = nodes.map((node) => {
		const behind: string[] = [];
		for (let at: Element | null = node; at; at = at.parentElement) behind.unshift(getComputedStyle(at).backgroundColor);
		const [a, b] = [luminance(over(behind)), luminance(over([...behind, getComputedStyle(node).color]))];
		return { ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), text: `${node.className} "${node.textContent?.trim().slice(0, 20)}"` };
	});
	return all.sort((a, b) => a.ratio - b.ratio)[0];
}

/** Fails when a text the selector finds is hard to read (contrast under 4.5) in the light or the dark theme. */
export async function expectReadable(app: ElectronApplication, frame: FrameLocator, selector: string): Promise<void> {
	const before = await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource);
	for (const theme of ["light", "dark"] as const) {
		await app.evaluate(({ nativeTheme }, source) => {
			nativeTheme.themeSource = source;
		}, theme);
		await expect(frame.locator("html")).toHaveAttribute("data-theme", theme);
		await expect(frame.locator(selector).first()).toBeVisible();
		await expect.poll(async () => (await frame.locator(selector).evaluateAll(lowest)).ratio, { message: `${selector} in the ${theme} theme` }).toBeGreaterThanOrEqual(4.5);
	}
	await app.evaluate(({ nativeTheme }, source) => {
		nativeTheme.themeSource = source;
	}, before);
}
