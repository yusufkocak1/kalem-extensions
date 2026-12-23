import { plainErrors } from "./dom.js";
import { translator } from "./i18n.js";
import { startPane } from "./pane.js";
import { startQueue } from "./queue.js";
import { keyboardRows } from "./keys.js";

keyboardRows('[role="treeitem"], .x-row.clickable, tr.clickable');

const kalem = window.kalem;
plainErrors(kalem);
const t = translator(kalem.language);
const app = document.getElementById("app");
document.documentElement.lang = kalem.language;

if (kalem.editor?.id === "queue") startQueue(kalem, t, app);
else startPane(kalem, t, app);
