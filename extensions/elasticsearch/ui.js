import { startConsole } from "./console.js";
import { plainErrors } from "./dom.js";
import { translator } from "./i18n.js";
import { startIndex } from "./index.js";
import { startPane } from "./pane.js";
import { keyboardRows } from "./keys.js";

keyboardRows('[role="treeitem"], .x-row.clickable, tr.clickable');

const kalem = window.kalem;
plainErrors(kalem);
const t = translator(kalem.language);
const app = document.getElementById("app");
document.documentElement.lang = kalem.language;

if (kalem.editor?.id === "index") startIndex(kalem, t, app);
else if (kalem.editor?.id === "console") startConsole(kalem, t, app);
else startPane(kalem, t, app);
