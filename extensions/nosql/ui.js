import { startCouchbase } from "./cb.js";
import { plainErrors } from "./dom.js";
import { translator } from "./i18n.js";
import { startMongo } from "./mongo.js";
import { startPane } from "./pane.js";
import { keyboardRows } from "./keys.js";

keyboardRows('[role="treeitem"]');

const kalem = window.kalem;
plainErrors(kalem);
const t = translator(kalem.language);
const app = document.getElementById("app");
document.documentElement.lang = kalem.language;

const start = { mongo: startMongo, couchbase: startCouchbase }[kalem.editor?.id] ?? startPane;
start(kalem, t, app);
