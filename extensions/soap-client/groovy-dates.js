/** java.util.Date, Calendar, SimpleDateFormat and java.time for Groovy scripts. */

import { ScriptError } from "./groovy-parser.js";
import { Class, Obj, Thrown, isNumber, toIndex, toText } from "./groovy-values.js";

const DAY = 86_400_000;
const zones = new Map();

/** How far a zone is ahead of UTC then, in ms; a null zone is the computer's own. */
function offsetAt(ms, zone) {
	if (zone === null) return -new Date(ms).getTimezoneOffset() * 60_000;
	if (typeof zone === "number") return zone;
	const parts = Object.fromEntries(zones.get(zone).formatToParts(ms).map((each) => [each.type, each.value]));
	const there = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
	return there - Math.floor(ms / 1000) * 1000;
}

export function zoneOf(id) {
	const text = toText(id).trim();
	const fixed = /^(?:GMT|UTC|UT)?([+-])(\d{1,2}):?(\d{2})?$/.exec(text);
	if (fixed) return (fixed[1] === "-" ? -1 : 1) * (Number(fixed[2]) * 60 + Number(fixed[3] ?? 0)) * 60_000;
	if (/^(GMT|UTC|UT|Z|Etc\/UTC|Zulu)$/.test(text)) return 0;
	if (!zones.has(text)) {
		try {
			zones.set(
				text,
				new Intl.DateTimeFormat("en-US", {
					timeZone: text,
					hourCycle: "h23",
					year: "numeric",
					month: "numeric",
					day: "numeric",
					hour: "numeric",
					minute: "numeric",
					second: "numeric",
				}),
			);
		} catch {
			throw new ScriptError("Unknown time zone: {zone}", { zone: text });
		}
	}
	return text;
}

/** The clock's reading in a zone, as a UTC time; and back. */
const toLocal = (ms, zone) => ms + offsetAt(ms, zone);
function fromLocal(local, zone) {
	const guess = local - offsetAt(local, zone);
	return local - offsetAt(guess, zone);
}

const zoneText = (offset, colon, z) => {
	if (z && offset === 0) return "Z";
	const minutes = Math.abs(offset) / 60_000;
	const two = (n) => String(Math.trunc(n)).padStart(2, "0");
	return `${offset < 0 ? "-" : "+"}${two(minutes / 60)}${colon ? ":" : ""}${two(minutes % 60)}`;
};

const PATTERN = /'((?:[^']|'')*)'|([A-Za-z])\2*|[^A-Za-z']+/g;

function weekOf(date) {
	const day = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
	const thursday = day + (3 - ((new Date(day).getUTCDay() + 6) % 7)) * DAY;
	const first = Date.UTC(new Date(thursday).getUTCFullYear(), 0, 1);
	return Math.floor((thursday - first) / DAY / 7) + 1;
}

function format(local, offset, zone, pattern, locale) {
	const date = new Date(local);
	const words = (options) => new Intl.DateTimeFormat(locale, { timeZone: "UTC", ...options }).format(date);
	const hours = date.getUTCHours();
	return pattern.replace(PATTERN, (token, quoted, letter) => {
		if (quoted !== undefined) return quoted === "" ? "'" : quoted.replaceAll("''", "'");
		if (letter === undefined) return token;
		const size = token.length;
		const pad = (n) => String(n).padStart(size, "0");
		switch (letter) {
			case "y":
			case "u":
			case "Y": {
				const year = date.getUTCFullYear();
				return size === 2 ? String(year % 100).padStart(2, "0") : pad(year);
			}
			case "M":
			case "L":
				return size > 2 ? words({ month: size === 3 ? "short" : "long" }) : pad(date.getUTCMonth() + 1);
			case "d":
				return pad(date.getUTCDate());
			case "D":
				return pad(Math.floor((local - Date.UTC(date.getUTCFullYear(), 0, 1)) / DAY) + 1);
			case "E":
				return words({ weekday: size <= 3 ? "short" : "long" });
			case "w":
				return pad(weekOf(date));
			case "a":
				return hours < 12 ? "AM" : "PM";
			case "H":
				return pad(hours);
			case "k":
				return pad(hours || 24);
			case "h":
				return pad(hours % 12 || 12);
			case "K":
				return pad(hours % 12);
			case "m":
				return pad(date.getUTCMinutes());
			case "s":
				return pad(date.getUTCSeconds());
			case "S":
				return pad(date.getUTCMilliseconds());
			case "n":
				return pad(date.getUTCMilliseconds() * 1_000_000);
			case "Z":
				return zoneText(offset, false, false);
			case "X":
				return size === 1 ? (offset === 0 ? "Z" : zoneText(offset, false).slice(0, 3)) : zoneText(offset, size === 3, true);
			case "x":
				return size === 1 ? zoneText(offset, false).slice(0, 3) : zoneText(offset, size === 3);
			case "z":
			case "V":
				return zone === 0 ? "UTC" : typeof zone === "string" ? zone : zoneText(offset, true);
			default:
				throw new ScriptError("Kalem does not know “{letter}” in a date pattern", { letter });
		}
	});
}

/** A text read with a pattern: the clock's reading, and the offset when the text has one. */
function read(text, pattern, locale) {
	const fields = { y: 1970, M: 1, d: 1, H: 0, m: 0, s: 0, S: 0 };
	let offset = null;
	let pm = null;
	let rest = text;
	const bad = () => {
		throw new Thrown("ParseException", `Unparseable date: "${text}"`);
	};
	const eat = (regex) => {
		const match = regex.exec(rest);
		if (!match) bad();
		rest = rest.slice(match[0].length);
		return match[0];
	};
	const tokens = [...pattern.matchAll(PATTERN)];
	for (const [index, [token, quoted, letter]] of tokens.entries()) {
		if (letter === undefined) {
			const literal = quoted === undefined ? token : quoted === "" ? "'" : quoted.replaceAll("''", "'");
			if (!rest.startsWith(literal)) bad();
			rest = rest.slice(literal.length);
			continue;
		}
		const tight = tokens[index + 1]?.[2] !== undefined;
		const digits = () => Number(eat(tight ? new RegExp(`^\\d{1,${token.length}}`) : /^\d+/));
		if (letter === "M" && token.length > 2) {
			const names = Array.from({ length: 12 }, (_, month) =>
				new Intl.DateTimeFormat(locale, { timeZone: "UTC", month: token.length === 3 ? "short" : "long" }).format(
					Date.UTC(2020, month, 1),
				),
			);
			const found = names.findIndex((each) => rest.toLowerCase().startsWith(each.toLowerCase()));
			if (found < 0) bad();
			fields.M = found + 1;
			rest = rest.slice(names[found].length);
		} else if (letter === "E") eat(/^[\p{L}.]+/u);
		else if (letter === "a") pm = eat(/^[AP]M/i).toUpperCase() === "PM";
		else if ("ZXxz".includes(letter)) {
			const zone = zoneOf(eat(/^(?:Z|[+-]\d{2}:?(?:\d{2})?|[A-Za-z]+(?:\/\w+)*)/));
			offset = zone;
		} else if (letter === "y" || letter === "u") {
			const year = digits();
			fields.y = token.length === 2 && year < 100 ? (year > (new Date().getFullYear() % 100) + 20 ? 1900 : 2000) + year : year;
		} else if ("hkK".includes(letter)) fields.H = digits() % (letter === "k" ? 24 : 12);
		else if (Object.hasOwn(fields, letter)) fields[letter] = digits();
		else throw new ScriptError("Kalem does not know “{letter}” in a date pattern", { letter });
	}
	if (pm && fields.H < 12) fields.H += 12;
	return {
		local: Date.UTC(fields.y, fields.M - 1, fields.d, fields.H, fields.m, fields.s, fields.S),
		offset,
		rest,
	};
}

const addMonths = (local, months) => {
	const date = new Date(local);
	const day = date.getUTCDate();
	date.setUTCDate(1);
	date.setUTCMonth(date.getUTCMonth() + months);
	const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
	date.setUTCDate(Math.min(day, last));
	return date.getTime();
};

const localeOf = (value) => (value instanceof Obj && value.type === "Locale" ? value.data.tag : undefined);
const zoneIn = (value) => {
	if (value instanceof Obj && value.data && "zone" in value.data) return value.data.zone;
	return zoneOf(value);
};
const zoneObj = (type, zone) =>
	new Obj(type, { getId: () => zoneName(zone), getID: () => zoneName(zone) }, { text: () => zoneName(zone), data: { zone } });
const zoneName = (zone) =>
	zone === null
		? Intl.DateTimeFormat().resolvedOptions().timeZone
		: zone === 0
			? "UTC"
			: typeof zone === "number"
				? zoneText(zone, true)
				: zone;

export function jdate(ms) {
	const local = () => new Date(toLocal(ms, null));
	const plus = (days) => jdate(fromLocal(toLocal(ms, null) + toIndex(days) * DAY, null));
	return new Obj(
		"Date",
		{
			getTime: () => BigInt(ms),
			format: (pattern, zone) => {
				const where = zone === undefined ? null : zoneIn(zone);
				return format(toLocal(ms, where), offsetAt(ms, where), where, toText(pattern), undefined);
			},
			plus,
			minus: (other) =>
				other instanceof Obj ? BigInt(Math.trunc((ms - other.data.ms) / DAY)) : plus(-toIndex(other)),
			next: () => plus(1n),
			previous: () => plus(-1n),
			before: (other) => ms < other.data.ms,
			after: (other) => ms > other.data.ms,
			clearTime: () => jdate(fromLocal(Math.floor(toLocal(ms, null) / DAY) * DAY, null)),
			toInstant: () => temporal("Instant", ms, 0),
			toCalendar: () => calendar(ms),
			getYear: () => BigInt(local().getUTCFullYear() - 1900),
			getMonth: () => BigInt(local().getUTCMonth()),
			getDate: () => BigInt(local().getUTCDate()),
			getHours: () => BigInt(local().getUTCHours()),
			getMinutes: () => BigInt(local().getUTCMinutes()),
			getSeconds: () => BigInt(local().getUTCSeconds()),
		},
		{
			text: () => format(toLocal(ms, null), offsetAt(ms, null), null, "EEE MMM dd HH:mm:ss z yyyy", "en-US"),
			data: { ms },
		},
	);
}

const FIELDS = {
	ERA: 0n, YEAR: 1n, MONTH: 2n, WEEK_OF_YEAR: 3n, DATE: 5n, DAY_OF_MONTH: 5n, DAY_OF_YEAR: 6n, DAY_OF_WEEK: 7n,
	AM_PM: 9n, HOUR: 10n, HOUR_OF_DAY: 11n, MINUTE: 12n, SECOND: 13n, MILLISECOND: 14n,
	...Object.fromEntries(
		"JANUARY FEBRUARY MARCH APRIL MAY JUNE JULY AUGUST SEPTEMBER OCTOBER NOVEMBER DECEMBER"
			.split(" ")
			.map((name, index) => [name, BigInt(index)]),
	),
	...Object.fromEntries(
		"SUNDAY MONDAY TUESDAY WEDNESDAY THURSDAY FRIDAY SATURDAY".split(" ").map((name, index) => [name, BigInt(index + 1)]),
	),
};
const STEPS = { 5: DAY, 6: DAY, 7: DAY, 10: 3_600_000, 11: 3_600_000, 12: 60_000, 13: 1000, 14: 1 };

function calendar(start, startZone = null) {
	const data = { ms: start, zone: startZone };
	const local = () => toLocal(data.ms, data.zone);
	const put = (next) => {
		data.ms = fromLocal(next, data.zone);
		return null;
	};
	const unknown = (field) => {
		throw new ScriptError("Kalem does not know this Calendar field: {field}", { field });
	};
	const add = (field, by) => {
		const [key, n] = [toIndex(field), toIndex(by)];
		if (key === 1) return put(addMonths(local(), 12 * n));
		if (key === 2) return put(addMonths(local(), n));
		if (key === 3) return put(local() + 7 * DAY * n);
		if (!STEPS[key]) unknown(key);
		if (STEPS[key] === DAY) return put(local() + DAY * n);
		data.ms += STEPS[key] * n;
		return null;
	};
	const get = (field) => {
		const date = new Date(local());
		const key = toIndex(field);
		const value = {
			1: () => date.getUTCFullYear(),
			2: () => date.getUTCMonth(),
			3: () => weekOf(date),
			5: () => date.getUTCDate(),
			6: () => Math.floor((date.getTime() - Date.UTC(date.getUTCFullYear(), 0, 1)) / DAY) + 1,
			7: () => date.getUTCDay() + 1,
			9: () => (date.getUTCHours() < 12 ? 0 : 1),
			10: () => date.getUTCHours() % 12,
			11: () => date.getUTCHours(),
			12: () => date.getUTCMinutes(),
			13: () => date.getUTCSeconds(),
			14: () => date.getUTCMilliseconds(),
		}[key];
		return BigInt((value ?? (() => unknown(key)))());
	};
	const set = (field, value, ...more) => {
		const date = new Date(local());
		if (more.length > 0) {
			const [year, month, day, hour = date.getUTCHours(), minute = date.getUTCMinutes(), second = date.getUTCSeconds()] = [
				field,
				value,
				...more,
			].map(toIndex);
			return put(Date.UTC(year, month, day, hour, minute, second, date.getUTCMilliseconds()));
		}
		const [key, n] = [toIndex(field), toIndex(value)];
		if (key === 1) date.setUTCFullYear(n);
		else if (key === 2) date.setUTCMonth(n);
		else if (key === 5) date.setUTCDate(n);
		else if (key === 6) date.setUTCMonth(0, n);
		else if (key === 7) date.setUTCDate(date.getUTCDate() + n - 1 - date.getUTCDay());
		else if (key === 10) date.setUTCHours((date.getUTCHours() < 12 ? 0 : 12) + n);
		else if (key === 11) date.setUTCHours(n);
		else if (key === 12) date.setUTCMinutes(n);
		else if (key === 13) date.setUTCSeconds(n);
		else if (key === 14) date.setUTCMilliseconds(n);
		else unknown(key);
		return put(date.getTime());
	};
	return new Obj(
		"Calendar",
		{
			add,
			roll: () => unknown("roll"),
			get,
			getAt: get,
			set,
			putAt: set,
			getTime: () => jdate(data.ms),
			setTime: (date) => {
				data.ms = date.data.ms;
				return null;
			},
			getTimeInMillis: () => BigInt(data.ms),
			setTimeInMillis: (ms) => {
				data.ms = toIndex(ms);
				return null;
			},
			setTimeZone: (zone) => {
				data.zone = zoneIn(zone);
				return null;
			},
			getTimeZone: () => zoneObj("TimeZone", data.zone),
			format: (pattern) => format(local(), offsetAt(data.ms, data.zone), data.zone, toText(pattern), undefined),
			before: (other) => data.ms < other.data.ms,
			after: (other) => data.ms > other.data.ms,
			getActualMaximum: (field) => {
				const date = new Date(local());
				if (toIndex(field) !== 5) unknown(toIndex(field));
				return BigInt(new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate());
			},
			clone: () => calendar(data.ms, data.zone),
		},
		{ text: () => toText(jdate(data.ms)), data },
	);
}

function simpleFormat(pattern, locale) {
	const data = { zone: null };
	const text = toText(pattern);
	const tag = localeOf(locale);
	return new Obj("SimpleDateFormat", {
		format: (date) => {
			const ms = date instanceof Obj && date.data?.ms !== undefined ? date.data.ms : toIndex(date);
			return format(toLocal(ms, data.zone), offsetAt(ms, data.zone), data.zone, text, tag);
		},
		parse: (source) => {
			const found = read(toText(source), text, tag);
			return jdate(fromLocal(found.local, found.offset ?? data.zone));
		},
		setTimeZone: (zone) => {
			data.zone = zoneIn(zone);
			return null;
		},
		setLenient: () => null,
		toPattern: () => text,
	});
}

const UNITS = {
	NANOS: 1e-6, MILLIS: 1, SECONDS: 1000, MINUTES: 60_000, HOURS: 3_600_000, DAYS: DAY, WEEKS: 7 * DAY, MONTHS: null, YEARS: null,
};
const HAS_DATE = new Set(["LocalDate", "LocalDateTime", "ZonedDateTime", "OffsetDateTime"]);
const HAS_ZONE = new Set(["ZonedDateTime", "OffsetDateTime"]);

const monthsBetween = (a, b) => {
	const [x, y] = [new Date(a), new Date(b)];
	let n = (y.getUTCFullYear() - x.getUTCFullYear()) * 12 + y.getUTCMonth() - x.getUTCMonth();
	if (n > 0 && addMonths(a, n) > b) n -= 1;
	if (n < 0 && addMonths(a, n) < b) n += 1;
	return n;
};

/** `local` is the clock's reading as a UTC time (an Instant's is its time). */
function temporal(kind, local, zone = null) {
	const date = new Date(local);
	const again = (next) => temporal(kind, next, zone);
	const instant = () => (kind === "Instant" ? local : fromLocal(local, zone));
	const shift = (unit, by) => {
		const n = toIndex(by);
		if (unit === "MONTHS") return again(addMonths(local, n));
		if (unit === "YEARS") return again(addMonths(local, 12 * n));
		const next = local + Math.trunc(UNITS[unit] * n);
		return again(kind === "LocalTime" ? ((next % DAY) + DAY) % DAY : next);
	};
	const change = (edit) => (value) => {
		const next = new Date(local);
		edit(next, toIndex(value));
		return again(next.getTime());
	};
	const members = {
		format: (formatter) => {
			const pattern = formatter instanceof Obj ? formatter.data.pattern : toText(formatter);
			if (kind === "Instant" && formatter.data?.zone !== undefined)
				return temporal("ZonedDateTime", toLocal(local, formatter.data.zone), formatter.data.zone).members.format(formatter);
			const offset = HAS_ZONE.has(kind) ? offsetAt(instant(), zone) : 0;
			if (pattern === null) {
				const { iso } = formatter.data;
				const time = format(local, 0, 0, `yyyy-MM-dd'T'HH:mm:ss${date.getUTCMilliseconds() ? ".SSS" : ""}`);
				if (iso === "ISO_INSTANT") return temporal("Instant", instant(), 0).text();
				return iso === "ISO_LOCAL_DATE_TIME" || !HAS_ZONE.has(kind) ? time : time + zoneText(offset, true, true);
			}
			return format(local, offset, zone, pattern, formatter.data?.tag);
		},
		isBefore: (other) => local < other.data.local,
		isAfter: (other) => local > other.data.local,
		isEqual: (other) => local === other.data.local,
		toEpochMilli: () => BigInt(instant()),
		getEpochSecond: () => BigInt(Math.floor(instant() / 1000)),
		toEpochSecond: () => BigInt(Math.floor(instant() / 1000)),
		toEpochDay: () => BigInt(Math.floor(local / DAY)),
		toInstant: () => temporal("Instant", instant(), 0),
		atZone: (to) => {
			const where = zoneIn(to);
			return temporal("ZonedDateTime", kind === "Instant" ? toLocal(local, where) : local, where);
		},
		atOffset: (to) => {
			const where = zoneIn(to);
			return temporal("OffsetDateTime", kind === "Instant" ? toLocal(local, where) : local, where);
		},
		withZoneSameInstant: (to) => temporal(kind, toLocal(instant(), zoneIn(to)), zoneIn(to)),
		withOffsetSameInstant: (to) => temporal(kind, toLocal(instant(), zoneIn(to)), zoneIn(to)),
		atStartOfDay: (to) =>
			to === undefined
				? temporal("LocalDateTime", local)
				: temporal("ZonedDateTime", local, zoneIn(to)),
		toLocalDate: () => temporal("LocalDate", Math.floor(local / DAY) * DAY),
		toLocalTime: () => temporal("LocalTime", ((local % DAY) + DAY) % DAY),
		toLocalDateTime: () => temporal("LocalDateTime", local),
		toOffsetDateTime: () => temporal("OffsetDateTime", local, offsetAt(instant(), zone)),
		truncatedTo: (unit) => again(Math.floor(local / UNITS[unit.data.unit]) * UNITS[unit.data.unit]),
		plus: (by, unit) => (by instanceof Obj ? again(local + by.data.span) : shift(unit?.data.unit ?? "DAYS", by)),
		minus: (by, unit) =>
			by instanceof Obj ? again(local - by.data.span) : shift(unit?.data.unit ?? "DAYS", BigInt(-toIndex(by))),
		withDayOfMonth: change((next, n) => next.setUTCDate(n)),
		withMonth: change((next, n) => next.setUTCMonth(n - 1)),
		withYear: change((next, n) => next.setUTCFullYear(n)),
		withHour: change((next, n) => next.setUTCHours(n)),
		withMinute: change((next, n) => next.setUTCMinutes(n)),
		withSecond: change((next, n) => next.setUTCSeconds(n)),
		withNano: change((next, n) => next.setUTCMilliseconds(Math.floor(n / 1e6))),
		lengthOfMonth: () => BigInt(new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()),
	};
	for (const unit of Object.keys(UNITS)) {
		const name = unit[0] + unit.slice(1).toLowerCase();
		members[`plus${name}`] = (by) => shift(unit, by);
		members[`minus${name}`] = (by) => shift(unit, BigInt(-toIndex(by)));
	}
	if (HAS_DATE.has(kind))
		Object.assign(members, {
			getYear: () => BigInt(date.getUTCFullYear()),
			getMonthValue: () => BigInt(date.getUTCMonth() + 1),
			getMonth: () => format(local, 0, 0, "MMMM", "en-US").toUpperCase(),
			getDayOfMonth: () => BigInt(date.getUTCDate()),
			getDayOfYear: () => BigInt(format(local, 0, 0, "D")),
			getDayOfWeek: () => format(local, 0, 0, "EEEE", "en-US").toUpperCase(),
		});
	if (kind !== "LocalDate" && kind !== "Instant")
		Object.assign(members, {
			getHour: () => BigInt(date.getUTCHours()),
			getMinute: () => BigInt(date.getUTCMinutes()),
			getSecond: () => BigInt(date.getUTCSeconds()),
			getNano: () => BigInt(date.getUTCMilliseconds()) * 1_000_000n,
		});
	const self = new Obj(kind, members, {
		text: () => {
			const day = format(local, 0, 0, "yyyy-MM-dd");
			if (kind === "LocalDate") return day;
			const [seconds, millis] = [date.getUTCSeconds(), date.getUTCMilliseconds()];
			let time = format(local, 0, 0, "HH:mm");
			if (seconds || millis || kind === "Instant") time += format(local, 0, 0, millis ? ":ss.SSS" : ":ss");
			if (kind === "LocalTime") return time;
			if (kind === "Instant") return `${day}T${time}Z`;
			const offset = HAS_ZONE.has(kind) ? zoneText(offsetAt(instant(), zone), true, true) : "";
			const named = kind === "ZonedDateTime" && typeof zone !== "number" ? `[${zoneName(zone)}]` : "";
			return `${day}T${time}${offset}${named}`;
		},
		data: {
			local,
			zone,
			get ms() {
				return instant();
			},
		},
	});
	return self;
}

const formatter = (pattern, tag, zone, iso) =>
	new Obj(
		"DateTimeFormatter",
		{
			format: (value) => value.members.format(formatter(pattern, tag, zone, iso)),
			withZone: (to) => formatter(pattern, tag, zoneIn(to), iso),
			withLocale: (locale) => formatter(pattern, localeOf(locale), zone, iso),
		},
		{ data: { pattern, tag, zone, iso } },
	);

function temporalClass(kind) {
	const now = (zone) => {
		const ms = Date.now();
		if (kind === "Instant") return temporal(kind, ms, 0);
		const where = zone === undefined ? null : zoneIn(zone);
		const local = toLocal(ms, where);
		if (kind === "LocalDate") return temporal(kind, Math.floor(local / DAY) * DAY);
		if (kind === "LocalTime") return temporal(kind, local % DAY);
		return temporal(kind, local, HAS_ZONE.has(kind) ? where : null);
	};
	const defaults = {
		LocalDate: "yyyy-MM-dd",
		LocalTime: "HH:mm",
		LocalDateTime: "yyyy-MM-dd'T'HH:mm",
		ZonedDateTime: "yyyy-MM-dd'T'HH:mm",
		OffsetDateTime: "yyyy-MM-dd'T'HH:mm",
		Instant: "yyyy-MM-dd'T'HH:mm",
	};
	return new Class(kind, {
		statics: {
			now,
			parse: (text, with_) => {
				const source = toText(text);
				const custom = with_ instanceof Obj ? with_.data.pattern : null;
				const found = read(source, custom ?? defaults[kind], with_?.data?.tag);
				let { local, offset, rest } = found;
				if (custom === null) {
					const tail = /^(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?(?:\[([\w/+-]+)\])?$/.exec(rest);
					if (!tail) throw new Thrown("DateTimeParseException", `Text '${source}' could not be parsed`);
					local += Number(tail[1] ?? 0) * 1000 + Math.floor(Number(`0.${tail[2] ?? 0}`) * 1000);
					if (tail[3]) offset = zoneOf(tail[3]);
				} else if (rest !== "") throw new Thrown("DateTimeParseException", `Text '${source}' could not be parsed`);
				return kind === "Instant" ? temporal(kind, local - (offset ?? 0), 0) : temporal(kind, local, HAS_ZONE.has(kind) ? offset : null);
			},
			of: (...given) => {
				const [first, second] = given;
				if (first instanceof Obj && second instanceof Obj && first.type === "LocalDate")
					return temporal(kind, first.data.local + second.data.local, given[2] ? zoneIn(given[2]) : null);
				if (first instanceof Obj) return temporal(kind, first.data.local, zoneIn(second));
				const n = given.filter((each) => isNumber(each)).map(toIndex);
				if (kind === "LocalTime") return temporal(kind, Date.UTC(1970, 0, 1, n[0], n[1] ?? 0, n[2] ?? 0));
				const zone = given.at(-1) instanceof Obj ? zoneIn(given.at(-1)) : null;
				return temporal(kind, Date.UTC(n[0], n[1] - 1, n[2], n[3] ?? 0, n[4] ?? 0, n[5] ?? 0), zone);
			},
			ofEpochMilli: (ms) => temporal(kind, toIndex(ms), 0),
			ofEpochSecond: (seconds) => temporal(kind, toIndex(seconds) * 1000, 0),
			ofEpochDay: (day) => temporal(kind, toIndex(day) * DAY),
			ofInstant: (instant, zone) => temporal(kind, toLocal(instant.data.ms, zoneIn(zone)), zoneIn(zone)),
			from: (other) => temporal(kind, other.data.local, other.data.zone),
		},
	});
}

function span(ms) {
	const members = { toMillis: () => BigInt(ms) };
	for (const [unit, size] of Object.entries(UNITS))
		if (size !== null) {
			const name = unit[0] + unit.slice(1).toLowerCase();
			members[`to${name}`] ??= () => BigInt(Math.trunc(ms / size));
		}
	members.getSeconds = members.toSeconds;
	return new Obj("Duration", members, { text: () => `PT${ms / 1000}S`, data: { span: ms, ms } });
}

const durationClass = new Class("Duration", {
	statics: {
		between: (from, to) => span(to.data.ms - from.data.ms),
		...Object.fromEntries(
			Object.entries(UNITS)
				.filter(([, size]) => size !== null)
				.map(([unit, size]) => [`of${unit[0]}${unit.slice(1).toLowerCase()}`, (n) => span(size * toIndex(n))]),
		),
	},
});

const units = Object.fromEntries(
	Object.keys(UNITS).map((unit) => [
		unit,
		new Obj(
			"ChronoUnit",
			{
				between: (from, to) => {
					const [a, b] = from.data.local !== undefined ? [from.data.local, to.data.local] : [from.data.ms, to.data.ms];
					if (unit === "MONTHS") return BigInt(monthsBetween(a, b));
					if (unit === "YEARS") return BigInt(Math.trunc(monthsBetween(a, b) / 12));
					return BigInt(Math.trunc((b - a) / UNITS[unit]));
				},
			},
			{ text: () => unit, data: { unit } },
		),
	]),
);

const locale = (tag) => new Obj("Locale", {}, { text: () => tag.replace("-", "_"), data: { tag } });
const offsetClass = {
	statics: {
		of: (id) => zoneObj("ZoneId", zoneOf(id)),
		systemDefault: () => zoneObj("ZoneId", null),
		ofHours: (n) => zoneObj("ZoneId", toIndex(n) * 3_600_000),
	},
	constants: { UTC: zoneObj("ZoneId", 0) },
};
const gregorian = {
	create: (...given) =>
		given.length < 3
			? calendar(Date.now())
			: calendar(fromLocal(Date.UTC(...given.map(toIndex)), null)),
	statics: {
		getInstance: (zone) => calendar(Date.now(), zone === undefined || zone.type === "Locale" ? null : zoneIn(zone)),
	},
	constants: FIELDS,
};

export const DATE_CLASSES = {
	Date: new Class("Date", {
		create: (ms) => jdate(ms === undefined ? Date.now() : toIndex(ms)),
		statics: {
			parse: (pattern, text) => simpleFormat(pattern).members.parse(text),
			from: (instant) => jdate(instant.data.ms),
		},
	}),
	Timestamp: new Class("Timestamp", { create: (ms) => jdate(toIndex(ms)) }),
	Calendar: new Class("Calendar", { ...gregorian, create: null }),
	GregorianCalendar: new Class("GregorianCalendar", gregorian),
	SimpleDateFormat: new Class("SimpleDateFormat", { create: simpleFormat }),
	TimeZone: new Class("TimeZone", {
		statics: {
			getTimeZone: (id) => zoneObj("TimeZone", zoneOf(id)),
			getDefault: () => zoneObj("TimeZone", null),
		},
	}),
	Locale: new Class("Locale", {
		create: (language, country) => locale([language, country].filter(Boolean).map(toText).join("-")),
		statics: { getDefault: () => locale(Intl.DateTimeFormat().resolvedOptions().locale), forLanguageTag: (tag) => locale(toText(tag)) },
		constants: {
			ENGLISH: locale("en"), US: locale("en-US"), UK: locale("en-GB"), ROOT: locale("en-US"), GERMANY: locale("de-DE"), FRANCE: locale("fr-FR"),
		},
	}),
	ZoneId: new Class("ZoneId", offsetClass),
	ZoneOffset: new Class("ZoneOffset", offsetClass),
	DateTimeFormatter: new Class("DateTimeFormatter", {
		statics: { ofPattern: (pattern, tag) => formatter(toText(pattern), localeOf(tag)) },
		constants: {
			...Object.fromEntries(
				["ISO_LOCAL_DATE_TIME", "ISO_DATE_TIME", "ISO_OFFSET_DATE_TIME", "ISO_ZONED_DATE_TIME", "ISO_INSTANT"].map((name) => [
					name,
					formatter(null, undefined, undefined, name),
				]),
			),
			ISO_LOCAL_DATE: formatter("yyyy-MM-dd"),
			ISO_DATE: formatter("yyyy-MM-dd"),
			BASIC_ISO_DATE: formatter("yyyyMMdd"),
			ISO_LOCAL_TIME: formatter("HH:mm:ss"),
		},
	}),
	Duration: durationClass,
	ChronoUnit: new Class("ChronoUnit", { constants: units }),
	...Object.fromEntries(
		["LocalDate", "LocalDateTime", "LocalTime", "ZonedDateTime", "OffsetDateTime", "Instant"].map((kind) => [
			kind,
			temporalClass(kind),
		]),
	),
};
