import { plainErrors } from "./dom.js";
import { translator } from "./i18n.js";
import { startPane } from "./pane.js";
import { startQuery } from "./query.js";
import { startStatus } from "./status.js";
import { keyboardRows } from "./keys.js";

keyboardRows('[role="treeitem"], .x-row.clickable, tr.clickable');

const kalem = window.kalem;
plainErrors(kalem);
const t = translator(kalem.language);
const app = document.getElementById("app");
document.documentElement.lang = kalem.language;

if (kalem.editor?.id === "query") startQuery(kalem, t, app);
else if (kalem.editor?.id === "status") startStatus(kalem, t, app);
else startPane(kalem, t, app);
