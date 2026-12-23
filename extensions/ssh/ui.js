import { startBrowser } from "./browser.js";
import { plainErrors } from "./dom.js";
import { startFile } from "./file.js";
import { translator } from "./i18n.js";
import { startPane } from "./pane.js";
import { startTerminal } from "./terminal.js";
import { keyboardRows } from "./keys.js";

keyboardRows('[role="treeitem"], .fb-entry', { follow: ".fb-entry" });

const kalem = window.kalem;
plainErrors(kalem);
const t = translator(kalem.language);
const app = document.getElementById("app");
document.documentElement.lang = kalem.language;

if (kalem.editor?.id === "browser") startBrowser(kalem, t, app);
else if (kalem.editor?.id === "file") startFile(kalem, t, app);
else if (kalem.editor?.id === "terminal") startTerminal(kalem, t, app);
else startPane(kalem, t, app);
