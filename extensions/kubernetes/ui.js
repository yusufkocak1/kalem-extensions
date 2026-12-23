import { plainErrors } from "./dom.js";
import { translator } from "./i18n.js";
import { startLogs } from "./logs.js";
import { startPane } from "./pane.js";
import { startResource } from "./resource.js";
import { startShell } from "./shell.js";
import { keyboardRows } from "./keys.js";

keyboardRows(".kb-row");

const kalem = window.kalem;
plainErrors(kalem);
const t = translator(kalem.language);
const app = document.getElementById("app");
document.documentElement.lang = kalem.language;

const start = { resource: startResource, logs: startLogs, shell: startShell }[kalem.editor?.id] ?? startPane;
start(kalem, t, app);
