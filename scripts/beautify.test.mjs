import assert from "node:assert/strict";
import test from "node:test";
import { beautify, layoutXml } from "../shared/beautify.js";

test("XML laid out anew keeps its values, CDATA, comments and entities", () => {
	assert.equal(
		layoutXml('<?xml version="1.0"?><a:e xmlns:a="u"\n  b="1 > 0"  ><!--Optional:--><a:x>  two  words </a:x><a:y><![CDATA[<raw/> & text]]></a:y><a:z>x&#13;&quot;</a:z><a:n></a:n><a:s/></a:e>'),
		'<?xml version="1.0"?>\n<a:e xmlns:a="u" b="1 > 0">\n  <!--Optional:-->\n  <a:x>  two  words </a:x>\n  <a:y><![CDATA[<raw/> & text]]></a:y>\n  <a:z>x&#13;&quot;</a:z>\n  <a:n></a:n>\n  <a:s/>\n</a:e>',
	);
	assert.equal(layoutXml("<p><i>mixed <b>text</b></i><q>\n\n</q></p>", "   "), "<p>\n   <i>mixed <b>text</b></i>\n   <q></q>\n</p>");
	const once = layoutXml("<a><b><c>1</c></b></a>");
	assert.equal(layoutXml(once), once);
});

test("XML that is not well formed is refused, with the line", () => {
	const line = (text) => {
		try {
			layoutXml(text);
		} catch (error) {
			return error.line;
		}
	};
	assert.equal(line("<a>\n<b>\n</a>"), 3);
	assert.equal(line("\n<a>\n<b>1 < 2</b></a>"), 3);
	assert.equal(line("<a>\n<b/>"), 1);
	assert.equal(line("text"), 1);
});

test("JSON with variables outside quotes is laid out, the variables as they are", () => {
	assert.equal(beautify('{"id":{{id}},"n":${#TestCase#n},"s":"{{x}} ${y}","big":9007199254740993}', "json"), '{\n  "id": {{id}},\n  "n": ${#TestCase#n},\n  "s": "{{x}} ${y}",\n  "big": 9007199254740993\n}');
	assert.throws(() => beautify('{"a":\n1,}', "json"), { kind: "JSON", line: 2 });
	assert.equal(beautify("<a><b/></a>", "text"), "<a>\n  <b/>\n</a>");
	assert.equal(beautify(JSON.stringify({ file: "A".repeat(5_000_000) }), "json").length, 5_000_016);
});
