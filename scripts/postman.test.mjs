import assert from "node:assert/strict";
import test from "node:test";
import { parsePostmanTests, readScript } from "../extensions/rest-client/postman.js";

const checks = (source) => readScript(source).assertions.map(({ id: _id, type, ignoreCase: _case, ...rest }) => [type, ...Object.values(rest)].join(" ").trim());

test("the checks of a Postman script become assertions", () => {
	assert.deepEqual(
		checks(`
			// the status
			pm.test("Status", function () { pm.response.to.have.status(201); });
			pm.test("One of", () => pm.expect(pm.response.code).to.be.oneOf([200, 201]));
			pm.test("Fast", () => { pm.expect(pm.response.responseTime).to.be.below(500) })
			pm.test("Body; with a ; in it", function () {
				const json = pm.response.json();
				const user = json.users[0];
				pm.expect(user.name).to.eql("O'Neil \\u00e7");
				pm.expect(user["first-name"]).to.exist;
				pm.expect(json).to.have.property("page", 2);
				pm.expect(json.ok).to.be.true
				pm.expect(json.owner).to.equal(pm.environment.get("owner"));
				pm.expect(json.users.length).to.be.above(1);
				pm.expect(json.users).to.be.an("array").that.is.not.empty;
			});
			pm.expect(pm.response.text()).to.include("Ada");
			pm.response.to.have.header("Content-Type");
			pm.expect(pm.response.headers.get("X-Id")).to.eql("7");
			tests["old"] = responseCode.code === 200;
			tests["has"] = responseBody.has("x");
		`),
		[
			"status 201",
			"status 200, 201",
			"sla 499",
			"path $.users[0].name O'Neil ç",
			"exists $.users[0]['first-name']",
			"path $.page 2",
			"path $.ok true",
			"path $.owner {{owner}}",
			"script assert new groovy.json.JsonSlurper().parseText(messageExchange.responseContent)['users'].size() > 1",
			"contains Ada",
			"header Content-Type",
			"header X-Id 7",
			"status 200",
			"contains x",
		],
	);
});

test("what a Postman script does that is not understood is told, not guessed", () => {
	const { assertions, unknown } = readScript(`
		if (pm.response.code === 200) { pm.expect(1).to.eql(1); }
		const list = pm.response.json().items.map((each) => each.id);
		pm.expect(list).to.include(3);
		pm.expect(pm.response.json().a).to.be.closeTo(1, 2);
		pm.sendRequest("https://x", function () {});
		console.log("hi");
	`);
	assert.equal(assertions.length, 0);
	assert.equal(unknown.length, 5);
});

test("a collection's folders become test cases, and what is set goes to the requests after", () => {
	const event = (listen, ...exec) => ({ listen, script: { exec } });
	const { suites, skipped, checks: total } = parsePostmanTests({
		info: { name: "Shop" },
		auth: { type: "bearer", bearer: [{ key: "token", value: "{{token}}" }] },
		variable: [{ key: "host", value: "https://api" }],
		event: [event("test", "pm.response.to.be.success;")],
		item: [
			{
				name: "Orders",
				item: [
					{ name: "Login", request: { method: "POST", url: "{{host}}/login", auth: { type: "noauth" }, body: { mode: "raw", raw: '{"id":"{{$guid}}"}' } }, event: [event("prerequest", 'pm.environment.set("who", "ada");'), event("test", 'pm.environment.set("token", pm.response.json().data.token);', 'pm.globals.set("etag", pm.response.headers.get("ETag"));')] },
					{ name: "List", request: "{{host}}/orders" },
				],
			},
		],
	});
	assert.deepEqual(skipped, []);
	assert.equal(total, 2);
	const [testCase] = suites[0].cases;
	assert.deepEqual(testCase.steps.map((each) => `${each.type} ${each.name}`), ["groovy Before Login", "request Login", "transfer Transfer token", "request List"]);
	const [, login, transfer, list] = testCase.steps;
	assert.deepEqual([login.auth.type, list.auth.type, list.auth.token], ["none", "bearer", "{{token}}"]);
	assert.match(login.body.text, /\$\{=java\.util\.UUID/);
	assert.deepEqual(transfer.transfers.map((each) => [each.expression, each.target, each.property]), [["$.data.token", "TestSuite", "token"], ["header:ETag", "TestSuite", "etag"]]);
});
