/** A rule's description from SonarQube (HTML) as DOM nodes: known elements only, no attributes but a link's address. */

const KEEP = new Set(["P", "H1", "H2", "H3", "H4", "H5", "H6", "UL", "OL", "LI", "PRE", "CODE", "STRONG", "B", "EM", "I", "A", "TABLE", "THEAD", "TBODY", "TR", "TH", "TD", "BLOCKQUOTE", "BR", "HR", "SPAN", "DIV", "SUP", "SUB"]);

export function safeHtml(html, openUrl) {
	const parsed = new DOMParser().parseFromString(`<body>${html ?? ""}</body>`, "text/html");
	const fragment = document.createDocumentFragment();
	const copy = (node, target) => {
		for (const child of node.childNodes) {
			if (child.nodeType === Node.TEXT_NODE) {
				target.append(child.textContent);
				continue;
			}
			if (child.nodeType !== Node.ELEMENT_NODE) continue;
			if (!KEEP.has(child.tagName)) {
				if (!["SCRIPT", "STYLE", "IFRAME", "OBJECT", "EMBED", "FORM", "INPUT", "BUTTON", "TEMPLATE"].includes(child.tagName)) copy(child, target);
				continue;
			}
			const element = document.createElement(child.tagName.toLowerCase());
			if (child.tagName === "A") {
				const href = child.getAttribute("href") ?? "";
				if (/^https?:\/\//i.test(href)) {
					element.setAttribute("href", "#");
					element.title = href;
					element.addEventListener("click", (event) => {
						event.preventDefault();
						openUrl(href);
					});
				}
			}
			if (child.tagName === "PRE") element.className = "k-code wrap";
			copy(child, element);
			target.append(element);
		}
	};
	copy(parsed.body, fragment);
	return fragment;
}
