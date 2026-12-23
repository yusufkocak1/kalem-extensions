import { startCluster } from "./cluster.js";
import { startConnect } from "./connect.js";
import { plainErrors } from "./dom.js";
import { startGroup } from "./group.js";
import { translator } from "./i18n.js";
import { startKsql } from "./ksql.js";
import { startPane } from "./pane.js";
import { startRegistry } from "./registry.js";
import { startTopic } from "./topic.js";
import { keyboardRows } from "./keys.js";

keyboardRows('[role="treeitem"], .x-row.clickable, tr.clickable');

const kalem = window.kalem;
plainErrors(kalem);
const t = translator(kalem.language);
const app = document.getElementById("app");
document.documentElement.lang = kalem.language;

const EDITORS = { topic: startTopic, group: startGroup, cluster: startCluster, registry: startRegistry, connect: startConnect, ksql: startKsql };
(EDITORS[kalem.editor?.id] ?? startPane)(kalem, t, app);
