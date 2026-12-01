import { plainErrors } from "./dom.js";
import { startGroup } from "./group.js";
import { translator } from "./i18n.js";
import { startPane } from "./pane.js";
import { startTopic } from "./topic.js";

const kalem = window.kalem;
plainErrors(kalem);
const t = translator(kalem.language);
const app = document.getElementById("app");
document.documentElement.lang = kalem.language;

if (kalem.editor?.id === "topic") startTopic(kalem, t, app);
else if (kalem.editor?.id === "group") startGroup(kalem, t, app);
else startPane(kalem, t, app);
