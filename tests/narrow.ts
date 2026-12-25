import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type FrameLocator, expect } from "@playwright/test";

/** The width of a side panel. */
const NARROW = 360;
/** What a pane has when it opens, at its smallest: the icons on the left take some of it. */
export const PANE = 247;

/**
 * What cannot be reached or read in the page as it is: controls outside it (or cut by what they are
 * in) with nothing to scroll sideways, controls too narrow to use, and text broken letter by letter.
 */
function problems(): string[] {
	const found: string[] = [];
	const name = (node: Element) => {
		const text = node.getAttribute("aria-label") || node.getAttribute("title") || node.getAttribute("placeholder") || node.textContent || "";
		return `${node.tagName.toLowerCase()}${typeof node.className === "string" && node.className ? `.${node.className.trim().split(/\s+/).join(".")}` : ""} "${text.trim().slice(0, 40)}"`;
	};
	const width = document.documentElement.clientWidth;
	if (document.documentElement.scrollWidth > width + 1) found.push(`the page is ${document.documentElement.scrollWidth}px wide`);
	const scope = document.querySelector("dialog[open]") ?? document.body;
	for (const node of scope.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], [role=tab], .k-badge")) {
		if (!node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
		const box = node.getBoundingClientRect();
		if (box.width === 0 || box.height === 0) continue;
		let left = 0;
		let right = width;
		for (let parent = node.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
			const style = getComputedStyle(parent);
			if (style.overflowX === "visible") continue;
			const edge = parent.getBoundingClientRect();
			if (/auto|scroll/.test(style.overflowX)) {
				left = Number.NEGATIVE_INFINITY;
				right = Number.POSITIVE_INFINITY;
				break;
			}
			left = Math.max(left, edge.left);
			right = Math.min(right, edge.right);
		}
		if (box.right > right + 1 || box.left < left - 1) found.push(`${name(node)} is cut: ${Math.round(box.left)}–${Math.round(box.right)} of ${Math.round(left)}–${Math.round(right)}`);
		else if (node.matches("select, textarea, input:not([type=checkbox], [type=radio], [type=color], [type=range], [type=file])") && box.width < (node.matches("[type=number]") ? 48 : 64)) found.push(`${name(node)} is only ${Math.round(box.width)}px wide`);
	}
	// A form is filled in, not scrolled sideways.
	for (const form of scope.querySelectorAll("form")) {
		const room = form.parentElement?.clientWidth ?? width;
		if (form.checkVisibility() && form.scrollWidth > room + 1) found.push(`${name(form).slice(0, 60)} is ${form.scrollWidth}px wide in ${room}px`);
	}
	for (const node of scope.querySelectorAll<HTMLElement>("*")) {
		const text = [...node.childNodes].filter((child) => child.nodeType === Node.TEXT_NODE).map((child) => child.textContent?.trim()).join("");
		if (text.length < 8 || !node.checkVisibility()) continue;
		const box = node.getBoundingClientRect();
		const line = Number.parseFloat(getComputedStyle(node).lineHeight) || 18;
		if (box.width > 0 && box.width < 44 && box.height > line * 3.5) found.push(`${name(node)} is broken into ${Math.round(box.height / line)} lines at ${Math.round(box.width)}px`);
	}
	return [...new Set(found)];
}

/** Fails when the extension's page, made as narrow as a side panel, has something cut or unreadable. */
export async function expectFitsSidePanel(frame: FrameLocator, label: string, narrow = NARROW): Promise<void> {
	const owner = frame.owner();
	const body = frame.locator("body");
	const settled = async (width: number) => {
		await expect.poll(() => body.evaluate(() => window.innerWidth)).toBe(width);
		await body.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
	};
	const wide = await body.evaluate(() => window.innerWidth);
	const before = await owner.evaluate((node, width) => {
		const style = node.getAttribute("style");
		node.style.setProperty("width", `${width}px`, "important");
		node.style.setProperty("min-width", "0", "important");
		node.style.setProperty("flex", "none", "important");
		return style;
	}, narrow);
	await settled(narrow);
	const shots = process.env.NARROW_SHOTS;
	if (shots) {
		mkdirSync(shots, { recursive: true });
		await owner.screenshot({ path: join(shots, `${label.replace(/\W+/g, "-")}.png`) });
	}
	const found = await body.evaluate(problems);
	await owner.evaluate((node, style) => (style === null ? node.removeAttribute("style") : node.setAttribute("style", style)), before);
	// A click right after this would otherwise aim at where things were in the narrow page.
	await settled(wide);
	if (shots && found.length > 0) console.log(`NARROW ${label}\n  ${found.join("\n  ")}`);
	else expect(found, `${label} at ${narrow}px`).toEqual([]);
}
