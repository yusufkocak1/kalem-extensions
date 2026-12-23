import assert from "node:assert/strict";
import test from "node:test";
import { compareCases, findCase, isCaseFile, newCaseFrom, patchCase, readCases, writeCases } from "../shared/case-file.js";

const types = { stepTypes: ["request", "transfer", "groovy", "delay"], assertionTypes: ["status", "path"] };
const request = (id, name, more = {}) => ({
	id,
	type: "request",
	name,
	method: "GET",
	url: `https://api/${id}`,
	headers: [],
	body: { mode: "none", text: "", form: [] },
	auth: { type: "bearer", token: "mine" },
	assertions: [{ id: `${id}-a`, type: "status", codes: "2xx" }],
	...more,
});
const start = () => ({
	id: "s",
	name: "Suite",
	properties: [{ key: "host", value: "test", on: true }],
	cases: [{ id: "c", name: "Case", properties: [{ key: "password", value: "p1", on: true }], stopOnFailure: true, steps: [request("a", "A"), request("b", "B")] }],
});
const send = (suite, options) => readCases(writeCases("rest", suite, suite.cases, options).text, "rest", types);
const receive = (file) => {
	const suite = { ...file.suite, cases: [] };
	suite.cases.push(newCaseFrom(file, file.cases[0], suite));
	return suite;
};
const compare = (file, suite) => compareCases(file, file.cases[0], suite, suite.cases[0]);
const patch = (file, suite, keep = (change) => change.state === "take") => {
	const compared = compare(file, suite);
	suite.cases[0] = patchCase(file, compared, new Set(compared.changes.filter(keep).map((each) => each.id)), suite, suite.cases[0]);
	return compared.changes;
};
const brief = (changes) => changes.map((each) => [each.kind, each.part, each.step ?? each.name, each.state].join(" "));

test("a file leaves passwords and tokens out unless asked, not what stands for one", () => {
	const suite = start();
	Object.assign(suite.cases[0].steps[0], { url: "https://u:pw@api/a?api_key=k1&page=2", headers: [{ key: "Authorization", value: "Basic abc", on: true }] });
	suite.cases[0].steps[1].auth = { type: "bearer", token: "{{token}}" };
	const { text, hidden } = writeCases("rest", suite, suite.cases);
	assert.ok(isCaseFile(text));
	assert.equal(hidden, 5);
	for (const secret of ["mine", "p1", "pw@", "k1", "abc"]) assert.ok(!text.includes(secret), secret);
	assert.ok(text.includes("{{token}}") && text.includes("page=2"));
	assert.ok(writeCases("rest", suite, suite.cases, { secrets: true }).text.includes("Basic abc"));
	const other = structuredClone(suite);
	assert.deepEqual(compare(send(suite), other).changes, []);
});

test("SOAP's password in an envelope is left out, and one's own stays when the envelope is patched", () => {
	const envelope = (password, value) => `<e><wsse:Password Type="t">${password}</wsse:Password><v>${value}</v></e>`;
	const suite = start();
	suite.cases[0].steps[0].envelope = envelope("theirs", 1);
	const mine = structuredClone(suite);
	mine.cases[0].steps[0].envelope = envelope("own", 1);
	suite.cases[0].steps[0].envelope = envelope("theirs", 2);
	assert.deepEqual(brief(patch(send(suite), mine)), ["change envelope A take"]);
	assert.equal(mine.cases[0].steps[0].envelope, envelope("own", 2));
});

test("a file that came back brings only what was changed there", () => {
	const mine = start();
	const theirs = receive(send(mine));
	const [a, b] = theirs.cases[0].steps;
	a.url = "https://api/new";
	b.assertions.push({ id: "n", type: "path", expression: "$.id", expected: "1" });
	theirs.cases[0].steps.splice(1, 0, { id: "d", type: "delay", name: "Wait", ms: 5 });
	theirs.cases[0].steps[0].auth.token = "theirs";
	mine.cases[0].steps[1].method = "PUT";
	mine.cases[0].steps[1].name = "B mine";
	const changes = patch(send(theirs), mine);
	assert.deepEqual(brief(changes), ["change url A take", "add step Wait take", "change name B mine yours", "change method B mine yours", "add assertion B mine take"]);
	const [first, wait, last] = mine.cases[0].steps;
	assert.deepEqual([first.url, first.auth.token, wait.name, last.method, last.assertions.length], ["https://api/new", "mine", "Wait", "PUT", 2]);
	assert.deepEqual(brief(compare(send(theirs), mine).changes), ["change name B mine yours", "change method B mine yours"]);
});

test("what both changed, and what one took out, is told apart", () => {
	const mine = start();
	const theirs = receive(send(mine));
	theirs.cases[0].steps[0].url = "https://api/theirs";
	mine.cases[0].steps[0].url = "https://api/mine";
	theirs.cases[0].steps.pop();
	mine.cases[0].steps.push(request("c", "C"));
	assert.deepEqual(brief(patch(send(theirs), mine)), ["change url A both", "remove step B take", "remove step C yours"]);
	assert.deepEqual(mine.cases[0].steps.map((each) => each.name), ["A", "C"]);
	assert.equal(mine.cases[0].steps[0].url, "https://api/mine");
});

test("a second version goes over the first, with the order and the properties", () => {
	const mine = start();
	const theirs = receive(send(mine));
	theirs.cases[0].properties[0].value = "their own";
	mine.cases[0].steps.reverse();
	mine.properties[0].value = "prod";
	mine.cases[0].properties.push({ key: "n", value: "1", on: true });
	assert.deepEqual(brief(patch(send(mine), theirs)), ["change suiteProperty host take", "add property n take", "order order  take"]);
	assert.deepEqual(theirs.cases[0].steps.map((each) => each.name), ["B", "A"]);
	assert.deepEqual([theirs.properties[0].value, theirs.cases[0].properties[0].value], ["prod", "their own"]);
	assert.deepEqual(compare(send(mine), theirs).changes, []);
});

test("test cases made apart are matched by their names, and keep their transfers", () => {
	const mine = start();
	const other = start();
	other.id = "s2";
	Object.assign(other.cases[0], { id: "c2", steps: [request("x", "A"), request("y", "B"), { id: "t", type: "transfer", name: "T", transfers: [{ id: "t1", source: "x", expression: "$.id", target: "Request", targetStep: "y", targetPath: "$.a" }] }] });
	const file = send(other);
	assert.equal(findCase([mine], file, file.cases[0]).testCase.id, "c");
	assert.deepEqual(brief(patch(file, mine)), ["change url A take", "change url B take", "add step T take"]);
	assert.deepEqual([mine.cases[0].steps[2].transfers[0].source, mine.cases[0].steps[2].transfers[0].targetStep], ["a", "b"]);
});

test("a file that is not one says what is wrong", () => {
	const good = writeCases("rest", start(), start().cases).text;
	assert.throws(() => readCases(good, "soap", types), /REST client/);
	assert.throws(() => readCases(good.slice(0, 200), "rest", types), /not whole/);
	assert.throws(() => readCases(good.replace('"version": 1', '"version": 9'), "rest", types), /newer/);
	assert.throws(() => readCases('{"format":"kalem-test-cases","client":"rest"}', "rest", types), /no test case/);
	const odd = JSON.parse(good);
	odd.cases[0].steps[0].type = "shell";
	assert.equal(readCases(JSON.stringify(odd), "rest", types).cases[0].steps.length, 1);
});
