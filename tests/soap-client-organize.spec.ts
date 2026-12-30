import { organizesSuites, refersToSuites } from "./suite-tree.js";
import { test } from "./test.js";

const CLIENT = { name: "soap-client", title: "SOAP", css: "soap", tools: "soap" } as const;

test("the SOAP client's test suites are kept in groups, moved by dragging and linked to Jira and Confluence", () => organizesSuites(CLIENT));
test("the SOAP client's test suites are referred to in the assistant", () => refersToSuites(CLIENT));
