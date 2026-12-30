import { organizesSuites, refersToSuites } from "./suite-tree.js";
import { test } from "./test.js";

const CLIENT = { name: "rest-client", title: "REST", css: "rt", tools: "rest" } as const;

test("the REST client's test suites are kept in groups, moved by dragging and linked to Jira and Confluence", () => organizesSuites(CLIENT));
test("the REST client's test suites are referred to in the assistant", () => refersToSuites(CLIENT));
