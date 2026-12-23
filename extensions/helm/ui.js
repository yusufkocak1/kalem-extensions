import { plainErrors } from "./dom.js";
import { translator } from "./i18n.js";
import { startInstall, startTemplate } from "./install.js";
import { startPane } from "./pane.js";
import { startRelease } from "./release.js";
import { keyboardRows } from "./keys.js";

keyboardRows(".hm-row");

const kalem = window.kalem;
plainErrors(kalem);
const t = translator(kalem.language);
const app = document.getElementById("app");
document.documentElement.lang = kalem.language;

const start = { release: startRelease, install: startInstall, template: startTemplate }[kalem.editor?.id] ?? startPane;
start(kalem, t, app);
