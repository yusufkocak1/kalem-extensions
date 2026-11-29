import type { Frame, Locator } from "@playwright/test";

export interface LayoutProblem {
	readonly kind: "page-scroll" | "outside" | "clipped" | "overlap" | "cut-text";
	readonly where: string;
	readonly detail: string;
}

/**
 * Looks for what a narrow or short pane breaks: a page that scrolls sideways,
 * elements outside the window or cut off by a box that does not scroll,
 * siblings drawn over each other, and text cut off without an ellipsis.
 */
export function findLayoutProblems(frame: Frame): Promise<LayoutProblem[]> {
	return frame.evaluate(() => {
		const problems: { kind: string; where: string; detail: string }[] = [];
		const root = document.documentElement;
		const width = root.clientWidth;
		const name = (element: Element): string => {
			const parts: string[] = [];
			let current: Element | null = element;
			for (let depth = 0; current !== null && current !== document.body && depth < 3; depth++) {
				const classes = [...current.classList].slice(0, 2).join(".");
				parts.unshift(current.tagName.toLowerCase() + (classes ? `.${classes}` : ""));
				current = current.parentElement;
			}
			return parts.join(" > ");
		};
		const shown = (element: Element): boolean => {
			if (element.closest("[hidden]") !== null) return false;
			const style = getComputedStyle(element);
			if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")
				return false;
			const box = element.getBoundingClientRect();
			return box.width > 0 && box.height > 0;
		};
		const floating = (element: Element): boolean => {
			for (
				let current: Element | null = element;
				current !== null;
				current = current.parentElement
			) {
				const position = getComputedStyle(current).position;
				if (position === "fixed") return true;
				if (
					current.matches("dialog, [role=menu], [role=listbox], [role=tooltip], .g-menu, .g-dialog")
				)
					return true;
			}
			return false;
		};
		const clipper = (element: Element): Element | null => {
			for (let current = element.parentElement; current !== null; current = current.parentElement) {
				const style = getComputedStyle(current);
				if (style.overflowX !== "visible" || style.overflowY !== "visible") return current;
			}
			return null;
		};
		if (root.scrollWidth > width + 1)
			problems.push({
				kind: "page-scroll",
				where: "html",
				detail: `${root.scrollWidth}px > ${width}px`,
			});

		const seen = new Set<string>();
		const add = (kind: string, element: Element, detail: string): void => {
			const where = name(element);
			const key = `${kind} ${where}`;
			if (seen.has(key)) return;
			seen.add(key);
			problems.push({ kind, where, detail });
		};
		for (const element of document.body.querySelectorAll("*")) {
			if (element instanceof SVGElement && !(element instanceof SVGSVGElement)) continue;
			if (["SCRIPT", "STYLE", "OPTION", "BR"].includes(element.tagName)) continue;
			if (!shown(element) || floating(element)) continue;
			const box = element.getBoundingClientRect();
			const clip = clipper(element);
			if (clip === null) {
				if (box.right > width + 1 || box.left < -1)
					add(
						"outside",
						element,
						`x ${Math.round(box.left)}..${Math.round(box.right)} of ${width}`,
					);
			} else {
				const style = getComputedStyle(clip);
				const scrolls = (axis: string) => axis === "auto" || axis === "scroll";
				const area = clip.getBoundingClientRect();
				const visible =
					box.right > area.left &&
					box.left < area.right &&
					box.bottom > area.top &&
					box.top < area.bottom;
				if (
					visible &&
					!scrolls(style.overflowX) &&
					box.right > area.right + 1 &&
					box.left < area.right - 1
				) {
					const textual =
						element.children.length === 0 && (element.textContent ?? "").trim() !== "";
					const ellipsis =
						getComputedStyle(element).textOverflow === "ellipsis" ||
						style.textOverflow === "ellipsis";
					if (
						!(textual && ellipsis) &&
						clip !== element.parentElement?.closest(".k-code, pre, textarea")
					)
						add(
							"clipped",
							element,
							`right ${Math.round(box.right)} > ${Math.round(area.right)} in ${name(clip)}`,
						);
				}
			}
			const own = getComputedStyle(element);
			if (
				element.children.length === 0 &&
				own.overflowX !== "visible" &&
				!["auto", "scroll"].includes(own.overflowX) &&
				own.textOverflow !== "ellipsis" &&
				!["INPUT", "TEXTAREA", "SELECT", "IMG", "CANVAS", "svg"].includes(element.tagName) &&
				element.scrollWidth > element.clientWidth + 1 &&
				(element.textContent ?? "").trim() !== ""
			)
				add("cut-text", element, `${element.scrollWidth}px in ${element.clientWidth}px`);

			// Siblings in a row or column drawn over each other.
			const parent = element.parentElement;
			if (parent !== null && element === parent.firstElementChild) {
				const display = getComputedStyle(parent).display;
				if (!display.includes("flex") && !display.includes("grid")) continue;
				const children = [...parent.children].filter(
					(child) =>
						shown(child) && !["absolute", "fixed"].includes(getComputedStyle(child).position),
				);
				children.forEach((first, i) => {
					const a = first.getBoundingClientRect();
					for (const second of children.slice(i + 1)) {
						const b = second.getBoundingClientRect();
						const x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
						const y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
						if (x > 2 && y > 2)
							add("overlap", second, `over ${name(first)} by ${Math.round(x)}x${Math.round(y)}`);
					}
				});
			}
		}
		return problems as LayoutProblem[];
	});
}

export async function frameOf(iframe: Locator): Promise<Frame> {
	const frame = await (await iframe.elementHandle())?.contentFrame();
	if (frame == null) throw new Error("No frame");
	return frame;
}
