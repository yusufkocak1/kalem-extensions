import assert from "node:assert/strict";
import test from "node:test";
import { exactJson, layoutJson } from "../shared/layout-json.js";

test("JSON laid out anew keeps its numbers as they are written", () => {
	assert.equal(layoutJson('{"id":9007199254740993,"price":1.10,"list":[1,{}],"none":[]}'), '{\n  "id": 9007199254740993,\n  "price": 1.10,\n  "list": [\n    1,\n    {}\n  ],\n  "none": []\n}');
	assert.equal(layoutJson('{ "a" : [ 1.0 , "x, {y}: \\"z\\"" ] }', ""), '{"a":[1.0,"x, {y}: \\"z\\""]}');
	assert.throws(() => layoutJson('{"a":}'), SyntaxError);
});

test("JSON read and written back keeps the numbers a double cannot hold", () => {
	assert.equal(JSON.stringify(exactJson('{"id":9007199254740993,"n":7,"text":"9007199254740993"}')), '{"id":9007199254740993,"n":7,"text":"9007199254740993"}');
});
