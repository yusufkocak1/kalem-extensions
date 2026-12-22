import { expect } from "@playwright/test";
// @ts-expect-error: the extension is plain JavaScript
import { checkScript, runScript } from "../extensions/soap-client/groovy.js";
// @ts-expect-error: the extension is plain JavaScript
import { Obj, toText } from "../extensions/soap-client/groovy-values.js";
import { test } from "./test.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What it gives as a text, or `!Type:message@line` when it fails. */
const run = async (source: string): Promise<string> => {
	const log = new Obj("Logger", { info: () => null });
	try {
		return toText(await runScript(source, { variables: { log }, wait }));
	} catch (error) {
		const { type = "", message, line } = error as { type?: string; message: string; line: number };
		return `!${type}:${message}@${line}`;
	}
};

const SCRIPTS: [script: string, result: string][] = [
["1/2","0.5"],["10/2","5"],["10/3","3.3333333333"],["2/3","0.6666666667"],["0.1+0.2","0.3"],["100.00*2","200.00"],["7.intdiv(2)","3"],["7 % 3","1"],["2**10","1024"],["1.0d*5","5.0"],["1.5e10d","1.5E10"],
["def a='abcdef'; a[0..2]+a[-1]+a[0..-2]","abcfabcde"],["'abc'[1..<3]","bc"],["(('A'..'Z')+('0'..'9')).join('').size()","36"],
["def n=3\nif (n>2) {\n 'big'\n} else {\n 'small'\n}","big"],
["def x = [a:1, 'b':2, (\"c\"):3]\nx.d = 4\nx.collect { k, v -> \"$k=$v\" }.join('&')","a=1&b=2&c=3&d=4"],
["def sum = 0\nfor (i in 1..5) { if (i==3) continue; sum += i }\nsum","12"],
["def s=0; for (int i=0;i<10;i++) { s+=i }; return s","45"],
["def f(int a, b=2) { a*b }\nf(3)+f(3,4)","18"],
["[3,1,2].sort().reverse()","[3, 2, 1]"],["[3,1,2].sort { a, b -> b <=> a }","[3, 2, 1]"],["['bb','a'].sort { it.size() }","[a, bb]"],
["try { 'x'.toInteger() } catch (NumberFormatException e) { e.message }","For input string: \"x\""],
["try { throw new Exception('no') } catch (e) { return e.message } finally { log.info 'f' }","no"],
["def m = 'ORD-2026-7' =~ /ORD-(\\d+)-(\\d+)/\nm[0][1] + ':' + m[0][2]","2026:7"],
["'a1b22'.replaceAll(/\\d+/, '#')","a#b#"],["'a1b22'.replaceAll(/(\\d+)/) { all, d -> \"<$d>\" }","a<1>b<22>"],["'2026' ==~ /\\d{4}/","true"],
["new Date(0).format('yyyy-MM-dd', TimeZone.getTimeZone('UTC'))","1970-01-01"],
["def f = new java.text.SimpleDateFormat(\"yyyy-MM-dd'T'HH:mm:ss.SSSZ\")\nf.setTimeZone(TimeZone.getTimeZone('Europe/Istanbul'))\nf.format(new Date(0))","1970-01-01T02:00:00.000+0200"],
["java.time.LocalDate.of(2026,1,31).plusMonths(1)","2026-02-28"],["java.time.LocalDate.parse('2026-12-22').plusDays(10).format(java.time.format.DateTimeFormatter.ofPattern('dd.MM.yyyy'))","01.01.2027"],
["Date.parse('dd/MM/yyyy','22/12/2026').format('yyyyMMdd')","20261222"],["(Date.parse('dd/MM/yyyy','30/12/2026') + 3).format('yyyyMMdd')","20270102"],
["def c = Calendar.getInstance(); c.setTime(Date.parse('yyyy-MM-dd','2026-01-31')); c.add(Calendar.MONTH, 1); c.time.format('yyyy-MM-dd')","2026-02-28"],
["java.time.ZonedDateTime.parse('2026-12-22T10:00:00+03:00').toInstant()","2026-12-22T07:00:00Z"],["java.time.temporal.ChronoUnit.DAYS.between(java.time.LocalDate.parse('2026-12-01'), java.time.LocalDate.parse('2026-12-22'))","21"],
["String.format('%05d|%.2f|%-5s|%s', 42, 3.14159, 'ab', null)","00042|3.14|ab   |null"],["'7'.padLeft(5,'0')","00007"],
["def j = new groovy.json.JsonSlurper().parseText('{\"a\":[1,2.50,{\"b\":null}]}')\nj.a[1] + j.a[0]","3.50"],["groovy.json.JsonOutput.toJson([a:1,b:[true,null,'x']])",'{"a":1,"b":[true,null,"x"]}'],
["def x = null; x?.foo ?: 'none'","none"],["def l=[1,2]; l << 3; l*.toString().join('')","123"],["[1,2,3].sum()+[1,2,3].max()","9"],["[1,2,3].inject(0) { a, b -> a + b }","6"],
["def (a, b) = [1, 2]; a + b","3"],["switch(5) { case 1..3: 'low'; break; case Integer: 'int'; break; default: 'x' }","int"],
["'hi'.bytes.encodeBase64().toString()","aGk="],["new String('aGk='.decodeBase64())","hi"],["import java.util.UUID\nString cid = UUID.randomUUID().toString()\ncid.length()","36"],
["def sb = new StringBuilder(); 3.times { sb << it }; sb.toString()","012"],["(Math.random()*1000) as int < 1000","true"],["int x = (int)(5.9); x","5"],["def c = { it * 2 }; c(4) + c.call(1)","10"],
["println 'a'; log.info \"b ${1+1} ${'x'.toUpperCase()}\"; null","null"],["def x = 5\nassert x == 6 : 'bad x'","!AssertionError:bad x@2"],["def x = 5\nassert x == 6","!AssertionError:assert x == 6@2"],
["new File('/etc/passwd').text","!:Kalem does not have File for scripts@1"],["'ls'.execute()","!:Kalem does not run programs from a script@1"],["foo.bar","!:There is no variable named foo@1"],
["constructor","!:There is no variable named constructor@1"],["''.constructor","!:Kalem does not have String.constructor for scripts@1"],["[:].getClass().constructor","!:Kalem does not have LinkedHashMap.constructor for scripts@1"],["''.__proto__","!:Kalem does not have String.__proto__ for scripts@1"],
["def f(n) { n < 2 ? n : f(n-1)+f(n-2) }\nf(18)","2584"],["def f(n) { f(n+1) }\nf(1)","!StackOverflowError:The script calls itself too deep@1"],
["def a = [1,2,3,4].findAll { it % 2 == 0 }.collect { it * it }\na","[4, 16]"],["def xs = 'a,b;c'.split(/[,;]/); xs.length","3"],
["def m = [:]\nm['x'] = 1\nm.each { e -> log.info(e.key + e.value) }\nm.size()","1"],["def i = 0\nwhile (true) { i++; if (i > 5) break }\ni","6"],
["'abc'.with { toUpperCase() }","ABC"],["def s = '''a\nb'''\ns.readLines().size()","2"],["\"\"\"x${1}\ny\"\"\".toString()","x1\ny"],
["new java.math.BigDecimal('10.255').setScale(2, java.math.RoundingMode.HALF_UP)","10.26"],["new java.text.DecimalFormat('#,##0.00').format(1234567.891)","1,234,567.89"],
["1 in [1,2] && !(3 in [1,2])","true"],["def a = 1\n def b = a == 1 ?\n 'y' :\n 'n'\nb","y"],["def q = [\n a: 1,\n b: 2\n]\nq.b","2"],
["def r = 'x'\n  .concat('y')\n  .toUpperCase()\nr","XY"],["(1..3)","1..3"],["'${#TestCase#a}'","${#TestCase#a}"],["def a = 10 / 4 as int; a","2"],["List<String> l = new ArrayList<String>(); l.add('a'); l","[a]"],
["Map<String, List<String>> m = [:]; m.a = ['x']; m","[a:[x]]"],["def t=0; [1,2].each { x -> if (x == 1) return; t += x }; t","2"],["MessageDigest.getInstance('SHA-256').digest('a'.bytes).encodeHex().toString().take(8)","ca978112"],
["-5.abs()","-5"],["def x=1;x+=2;x*=3;x--;x","8"],["'x' * 3","xxx"],["class A {}","!:Kalem does not run classes defined in a script@1"],["def x = (","!:The script ends too early@1"],
["@Grab('x:y:1')\nimport foo.Bar\n1","1"],["def a=[1,2,3]; a[1..2]","[2, 3]"],["true ? 'a' : 'b'","a"],["def d = 4\nd / 2","2"],["\"$x.y\"".replace('$x.y','${[y:3].y}'),"3"],["def o=[y:3]; \"v=$o.y!\"","v=3!"],
["System.currentTimeMillis().toString().length()","13"],["1234567890123456789 + 1","1234567890123456790"],["3.7.round()","4"],["10.0.toString()","10.0"],["5 <=> 3","1"],["def f = this.&toString; 1","1"],
];

test("Groovy scripts give what Groovy gives", async () => {
	for (const [script, result] of SCRIPTS) expect.soft(await run(script), script).toBe(result);
});

test("a Groovy script without an end stops when told to, and what it lacks is found before it runs", async () => {
	let stop = false;
	setTimeout(() => {
		stop = true;
	}, 200);
	await expect(runScript("while (true) { }", { wait, stopped: () => stop })).rejects.toThrow("Stopped");
	const missing = checkScript("def f = new File('x')\nSql.newInstance()\nUUID.randomUUID()") as Error[];
	expect(missing.map((each) => each.message)).toEqual([
		"Kalem does not have File for scripts",
		"Kalem does not have Sql for scripts",
	]);
});
