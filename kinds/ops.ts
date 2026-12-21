/**
 * Processes, services, `curl`, waits and listings: `ps`, `systemctl`, `curl`, `sleep`, `ls`.
 *
 *    Process  pgrep node                    3 processes      0.1s
 *    Service  status nginx             ● active (running)    0.2s
 *    HTTP     GET api.github.com/repos/x  200 OK             0.4s
 *    Wait     30s                                            30.0s
 *    List     src lib                      24 entries        0.0s
 *
 * Each kind reads the words the command already says, and the output decides the rest. Doubt keeps
 * the plain Bash cell: a chain of unlike commands, a program this file does not know, or an option
 * that changes what the output means. A pipe that rewrites the lines drops every hook that reads the
 * command's own output, and the title, the detail and the colours stay.
 */

import type { CommandWords } from "../risk.ts";
import { type CommandKind, type Detector, type KindTheme, type OutlineEntry, skipOptions } from "./types.ts";

export const DETECTORS: Detector[] = [processKind, serviceKind, httpKind, waitKind, listKind];

/** `text` in `color`, and nothing at all for empty text. */
const paint = (theme: KindTheme, color: string, text: string) => (text ? theme.fg(color, text) : "");

/** `<lead> <operand>…`: the program muted, its pattern, pid or unit as a value. */
function labelled(theme: KindTheme, lead: string, operands: string[]): string {
	return [theme.fg("muted", lead), ...operands.map((operand) => theme.fg("syntaxString", operand))].join(" ");
}

/** Filters that leave another command's lines as the program wrote them, whether they re-colour, re-page or copy the stream. */
const PASSTHROUGH_FILTERS = new Set(["cat", "less", "more", "tee"]);

/** Whether a pipe changes the lines, so the kind no longer reads the command's own output. */
const changesLines = (filters: string[]) => filters.some((filter) => !PASSTHROUGH_FILTERS.has(filter));

/** Output lines at or under this count that carry no structure draw as they are, with no folded view. */
const SHORT_OUTPUT_ROWS = 5;

/** `1 line`, `3 lines`: a count and its noun. */
const counted = (count: number, noun: string, plural = `${noun}s`) => `${count} ${count === 1 ? noun : plural}`;

/** An outline head: its label muted, then a dim count of the rows it opens to. */
const entryHead = (theme: KindTheme, label: string, count: string) => `${theme.fg("muted", label)}  ${theme.fg("dim", count)}`;

/** The indices of the first `count` lines: the rows a collapsed view keeps from the head of its output. */
const headRows = (lines: string[], count: number) => lines.slice(0, count).map((_, index) => index);

// ---------------------------------------------------------------------------------------------
// Process

const PROCESS = new Set(["ps", "pgrep", "pkill", "kill", "killall"]);
const PROCESS_VALUE_OPTIONS = new Set(["-o", "-O", "-p", "-q", "-P", "-t", "-u", "-U", "-G", "-g", "-C", "-s", "-d", "-F", "--sort", "--format", "--pid", "--user", "--euid", "--uid", "--group", "--cols", "--ppid", "--sid", "--tty", "--pgroup", "--session", "--terminal", "--signal", "--ns", "--nslist", "--pidfile", "--delimiter"]);
/** A `ps` header row names a column, not a process. */
const PS_HEADER = /^(PID|USER|UID)\b/;
/** Rows a collapsed process table keeps from its start, the `ps` column header among them. */
const PROCESS_ROWS = 5;

/** `ps aux`, `pgrep -fl node`, `kill -9 1234`: the process table, or a signal sent to one. */
function processKind(heads: CommandWords[], filters: string[], theme: KindTheme): CommandKind | undefined {
	if (heads.length !== 1 || !PROCESS.has(heads[0].name)) return undefined;
	const { name, args } = heads[0];
	const { rest } = skipOptions(args, PROCESS_VALUE_OPTIONS);
	const counts = name === "ps" || name === "pgrep";
	const noMatch = name === "pgrep" || name === "pkill";
	// A pipe's exit code, line count and kept rows belong to the program it feeds.
	const own = !changesLines(filters);
	return {
		glyph: "process",
		title: "Process",
		detail: labelled(theme, name, rest),
		emptyExit: noMatch && !filters.length ? { code: 1, label: "no match" } : undefined,
		summary: counts && own ? (output) => countProcesses(output, name) : undefined,
		// The table's first rows read as a table only with its column header, which leads them.
		focus: counts && own ? (lines) => headRows(lines, PROCESS_ROWS) : undefined,
	};
}

/** `3 processes`, with a `ps` header row left out. */
function countProcesses(output: string, name: string): string | undefined {
	const lines = output.split("\n").filter((line) => line.trim());
	if (name === "ps" && lines.length && PS_HEADER.test(lines[0].trim())) lines.shift();
	if (!lines.length) return undefined;
	return counted(lines.length, "process", "processes");
}

// ---------------------------------------------------------------------------------------------
// Service

const SYSTEMCTL_VALUE_OPTIONS = new Set(["-H", "--host", "-M", "-t", "--type", "-p", "--property", "-n", "--lines", "-o", "--output", "-s", "--signal", "--state", "--job-mode", "--kill-whom", "--when", "--message", "--root", "--image"]);

/** `systemctl <verb> <unit…>` and `journalctl`: unit state and the log. */
function serviceKind(heads: CommandWords[], filters: string[], theme: KindTheme): CommandKind | undefined {
	if (heads.length !== 1) return undefined;
	const { name, args } = heads[0];
	if (name === "systemctl") return systemctlKind(args, filters, theme);
	if (name === "journalctl") return journalKind(args, filters, theme);
	return undefined;
}

function systemctlKind(args: string[], filters: string[], theme: KindTheme): CommandKind {
	const { rest } = skipOptions(args, SYSTEMCTL_VALUE_OPTIONS);
	const [verb, ...units] = rest;
	const reports = verb === "status";
	// A pipe's exit code, state and rows belong to the program it feeds.
	const own = !changesLines(filters);
	return {
		glyph: "service",
		title: "Service",
		detail: verb ? labelled(theme, verb, units) : undefined,
		// A unit that is not running exits 3, which is a state rather than a failure.
		emptyExit: reports && !filters.length ? { code: 3, label: "inactive" } : undefined,
		summary: reports && own ? (output) => {
			const state = activeState(output);
			return state ? `● ${state.text}` : undefined;
		} : undefined,
		styleOutput: (lines, th, base) => styleUnit(lines, th, base),
		outline: reports && own ? (lines, th) => unitOutline(lines, th) : undefined,
	};
}

/** The unit's own rows, which `systemctl status` prints before the log. */
const UNIT_ROW = /^\s*(Loaded|Active|Main PID|Tasks|Memory):/;

/**
 * The unit's rows, and the journal lines it printed at the end. The log starts open when the unit
 * failed, since the lines that explain the failure are the verdict.
 */
function unitOutline(lines: string[], theme: KindTheme): OutlineEntry[] | undefined {
	const state = activeState(lines.join("\n"));
	const rows: number[] = [];
	const log: number[] = [];
	let inLog = false;
	for (const [index, line] of lines.entries()) {
		if (JOURNAL_PREFIX.test(line)) inLog = true;
		if (inLog) log.push(index);
		else if (UNIT_ROW.test(line)) rows.push(index);
	}
	const entries: OutlineEntry[] = [];
	if (rows.length) entries.push({ key: "unit", head: entryHead(theme, "unit", counted(rows.length, "row")), body: rows });
	if (log.length) entries.push({ key: "log", head: entryHead(theme, "log", counted(log.length, "line")), body: log, open: state?.text.startsWith("failed") === true });
	return entries.length ? entries : undefined;
}

/** Lines a collapsed log keeps. */
const JOURNAL_ROWS = 5;

function journalKind(args: string[], filters: string[], theme: KindTheme): CommandKind {
	// A pipe's line count and kept rows belong to the program it feeds.
	const own = !changesLines(filters);
	return {
		glyph: "service",
		title: "Service",
		detail: labelled(theme, "journalctl", journalUnits(args)),
		summary: own ? (output) => journalSummary(output) : undefined,
		focus: own ? (lines) => journalRows(lines) : undefined,
		styleOutput: (lines, th, base) => lines.map((line) => styleJournalLine(line, th, base)),
	};
}

/** `8 lines · 2 errors`: the log's size, and how much of it failed. */
function journalSummary(output: string): string | undefined {
	const lines = output.split("\n").filter((line) => line.trim());
	if (!lines.length) return undefined;
	const total = counted(lines.length, "line");
	const errors = lines.filter(isJournalError).length;
	return errors ? `${total} · ${counted(errors, "error")}` : total;
}

/** The last lines of the log, or only the lines that failed when any did. */
function journalRows(lines: string[]): number[] {
	const rows = lines.flatMap((line, index) => (line.trim() ? [index] : []));
	const failed = rows.filter((index) => isJournalError(lines[index]));
	return (failed.length ? failed : rows).slice(-JOURNAL_ROWS);
}

/** The units a `journalctl` command names with `-u` or `--unit`. */
function journalUnits(args: string[]): string[] {
	const units: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const word = args[i];
		if (word === "-u" || word === "--unit") {
			const unit = args[i + 1];
			if (unit && !unit.startsWith("-")) {
				units.push(unit);
				i++;
			}
		} else if (word.startsWith("--unit=")) units.push(word.slice("--unit=".length));
	}
	return units;
}

/** The `Active:` state of a unit and the colour it reads: active, failed, or neither. */
function activeState(output: string): { text: string; color: string } | undefined {
	const match = /^\s*(?:●\s*)?Active:\s*(.+)$/m.exec(output);
	if (!match) return undefined;
	const text = match[1].split(" since ")[0].split(";")[0].trim();
	if (!text) return undefined;
	return { text, color: text.startsWith("active") ? "success" : text.startsWith("failed") ? "error" : "dim" };
}

/** The `●` dot and the `Active:` value carry the unit's state. */
function styleUnit(lines: string[], theme: KindTheme, base: string): string[] {
	const state = activeState(lines.join("\n"));
	return lines.map((line) => {
		const dot = /^(\s*)(●)(.*)$/.exec(line);
		if (dot && state) return dot[1] + theme.fg(state.color, dot[2]) + paint(theme, base, dot[3]);
		const active = /^(\s*Active:)(.*)$/.exec(line);
		if (active && state) return paint(theme, base, active[1]) + theme.fg(state.color, active[2]);
		return paint(theme, base, line);
	});
}

/** `Dec 03 20:44:21 host program[12]: message`: the timestamp and host faint. */
const JOURNAL_PREFIX = /^([A-Z][a-z]{2}\s+\d+\s+\d\d:\d\d:\d\d\s+\S+\s+)/;
const JOURNAL_ERROR = /error|fail|panic/i;
const JOURNAL_WARN = /warn/i;

/** A journal line's message, without the timestamp and host printed before it. */
const journalMessage = (line: string) => line.slice(JOURNAL_PREFIX.exec(line)?.[1].length ?? 0);

/** Whether a journal line reports an error the reader must see. */
const isJournalError = (line: string) => JOURNAL_ERROR.test(journalMessage(line));

function styleJournalLine(line: string, theme: KindTheme, base: string): string {
	const message = journalMessage(line);
	const prefix = line.slice(0, line.length - message.length);
	const color = JOURNAL_ERROR.test(message) ? "error" : JOURNAL_WARN.test(message) ? "warning" : base;
	return paint(theme, "dim", prefix) + paint(theme, color, message);
}

// ---------------------------------------------------------------------------------------------
// HTTP

/** Short `curl` options that take the next word as their value. */
const CURL_SHORT_VALUES = new Set(["-X", "-d", "-H", "-u", "-o", "-w", "-A", "-e", "-b", "-c", "-m", "-T", "-E", "-x", "-r", "-K", "-Y", "-y", "-z", "-D", "-P", "-F", "-Q", "-U"]);
/** Long `curl` options that take the next word as their value. */
const CURL_LONG_VALUES = new Set(["--request", "--data", "--data-raw", "--data-binary", "--data-urlencode", "--data-ascii", "--form", "--form-string", "--header", "--user", "--output", "--write-out", "--user-agent", "--referer", "--cookie", "--cookie-jar", "--max-time", "--connect-timeout", "--upload-file", "--cert", "--key", "--proxy", "--resolve", "--retry", "--retry-delay", "--retry-max-time", "--range", "--cacert", "--capath", "--config", "--interface", "--limit-rate", "--dump-header", "--oauth2-bearer", "--json", "--url", "--cert-type", "--key-type", "--proxy-user", "--unix-socket", "--header-file", "--proto"]);
/** `HTTP/1.1 200 OK`, the first line of a `-i` or `-I` response. */
const STATUS_LINE = /^HTTP\/[\d.]+\s+(\d{3})(?:\s+(.*))?$/;
const STATUS_CODE = /^(\d{3})$/;
/** Body rows a collapsed response shows before its head counts the rest. */
const HTTP_BODY_ROWS = 8;

/** `curl`: the request the command makes and the status and body it reads back. */
function httpKind(heads: CommandWords[], filters: string[], theme: KindTheme): CommandKind | undefined {
	if (heads.length !== 1 || heads[0].name !== "curl") return undefined;
	const args = heads[0].args;
	const url = curlUrl(args);
	if (!url) return undefined;
	const wantsCode = args.some((arg) => arg.includes("{http_code}"));
	// A pipe's status and rows belong to the program it feeds, which no longer writes them as curl did.
	const own = !changesLines(filters);
	return {
		glyph: "web_fetch",
		title: "HTTP",
		detail: `${theme.fg("syntaxKeyword", curlMethod(args))} ${theme.fg("mdLink", hostAndPath(url))}`,
		summary: own ? (output) => httpSummary(output, wantsCode, theme) : undefined,
		styleOutput: (lines, th, base) => styleHttp(lines, th, base, own),
		outline: own ? (lines, th) => httpOutline(lines, th) : undefined,
	};
}

/** The URL `curl` fetches: the `--url` value, or the first word that is not an option or its value. */
function curlUrl(args: string[]): string | undefined {
	const explicit = optionValue(args, undefined, "url");
	if (explicit) return explicit;
	for (let i = 0; i < args.length; i++) {
		const word = args[i];
		if (word.startsWith("--")) {
			if (!word.includes("=") && CURL_LONG_VALUES.has(word)) i++;
		} else if (word.startsWith("-") && word !== "-") {
			if (word.length === 2 && CURL_SHORT_VALUES.has(word)) i++;
		} else if (/[./:]/.test(word)) return word;
	}
	return undefined;
}

/** The request method: what `-X` says, else what the body options imply. */
function curlMethod(args: string[]): string {
	const request = optionValue(args, "X", "request");
	if (request) return request.toUpperCase();
	// `-I` and `-T` send no body and set their own method, which would otherwise read as GET.
	if (hasOption(args, "I", "head")) return "HEAD";
	if (hasOption(args, "T", "upload-file")) return "PUT";
	if (hasOption(args, "d", "data", "data-raw", "data-binary", "data-urlencode", "data-ascii") || hasOption(args, "F", "form", "form-string") || hasOption(args, undefined, "json")) return "POST";
	return "GET";
}

/** Whether an option appears: `-I`, inside a cluster such as `-sIL`, or as the long name `--head`. */
function hasOption(args: string[], short: string | undefined, ...names: string[]): boolean {
	return args.some((arg) => (short !== undefined && /^-[A-Za-z]+$/.test(arg) && arg.includes(short)) || names.some((name) => arg === `--${name}` || arg.startsWith(`--${name}=`)));
}

/** The value of `-X POST`, `-XPOST` or `--request=POST`. A missing `short` skips the short forms. */
function optionValue(args: string[], short: string | undefined, ...names: string[]): string | undefined {
	for (const [i, arg] of args.entries()) {
		for (const name of names) {
			if (arg === `--${name}`) return args[i + 1];
			if (arg.startsWith(`--${name}=`)) return arg.slice(name.length + 3);
		}
		if (short === undefined) continue;
		if (arg === `-${short}`) return args[i + 1];
		if (arg.startsWith(`-${short}`) && arg.length > 2) return arg.slice(2);
	}
	return undefined;
}

/** `api.github.com/repos/x`: the host and the path, without the scheme or the query. */
function hostAndPath(raw: string): string {
	let url: URL;
	try {
		url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
	} catch {
		return raw;
	}
	return url.host + (url.pathname === "/" ? "" : url.pathname);
}

/** The status the response reports: the `-i` status line, or the trailing `-w '%{http_code}'` code. */
function httpSummary(output: string, wantsCode: boolean, theme: KindTheme): string | undefined {
	const lines = output.split("\n");
	if (wantsCode) {
		for (const line of [...lines].reverse()) {
			const code = STATUS_CODE.exec(line.trim());
			if (code) return statusText(code[1], "", theme);
		}
	}
	const status = STATUS_LINE.exec((lines[0] ?? "").trim());
	return status ? statusText(status[1], status[2] ?? "", theme) : undefined;
}

/** The code and its reason in the colour of its class. */
function statusText(code: string, reason: string, theme: KindTheme): string {
	const value = Number(code);
	const color = value >= 500 ? "error" : value >= 400 ? "warning" : value >= 300 ? "accent" : "success";
	return theme.fg(color, `${code}${reason ? ` ${reason}` : ""}`);
}

/** Response header lines faint, and the body painted as JSON when it parses and curl wrote it. */
function styleHttp(lines: string[], theme: KindTheme, base: string, own: boolean): string[] {
	const { headers, body } = splitHeaders(lines);
	const styled = (own ? jsonBody(body, theme, base) : undefined) ?? body.map((line) => paint(theme, base, line));
	return [...lines.slice(0, headers).map((line) => paint(theme, "dim", line)), ...styled];
}

/**
 * The response as two entries: its headers, and its body. The body draws as it is, cut at
 * `HTTP_BODY_ROWS` with its head naming the rows it keeps back, since a body has no structure to fold.
 */
function httpOutline(lines: string[], theme: KindTheme): OutlineEntry[] | undefined {
	const headers = headerRows(lines);
	const body = bodyRows(lines);
	const entries: OutlineEntry[] = [];
	if (headers.length) entries.push({ key: "headers", head: entryHead(theme, "headers", counted(headers.length, "header")), body: headers });
	if (body.length) {
		const shown = body.slice(0, HTTP_BODY_ROWS);
		entries.push({ key: "body", head: body.length > HTTP_BODY_ROWS ? entryHead(theme, "body", counted(body.length, "line")) : theme.fg("muted", "body"), body: shown, open: true });
	}
	// A short body with no headers is the whole output: the plain view shows it, with no head over it.
	if (!headers.length && body.length <= SHORT_OUTPUT_ROWS) return undefined;
	return entries.length ? entries : undefined;
}

/** The response's header rows: the status line heads them, and the blank line that ends them is no row. */
function headerRows(lines: string[]): number[] {
	if (!STATUS_LINE.test((lines[0] ?? "").trim())) return [];
	const rows: number[] = [];
	for (let index = 1; index < lines.length && lines[index].trim(); index++) rows.push(index);
	return rows;
}

/** The body's rows: everything past the blank line that ends the headers, or every line of a bare body. */
function bodyRows(lines: string[]): number[] {
	const { headers } = splitHeaders(lines);
	return lines.slice(headers).map((_, index) => headers + index);
}

/** How many leading lines are the response headers, and the body lines after them. */
function splitHeaders(lines: string[]): { headers: number; body: string[] } {
	if (!STATUS_LINE.test((lines[0] ?? "").trim())) return { headers: 0, body: lines };
	const blank = lines.findIndex((line) => !line.trim());
	return blank === -1 ? { headers: lines.length, body: [] } : { headers: blank + 1, body: lines.slice(blank + 1) };
}

/** A JSON string, a literal, or a number; a string followed by `:` is a key. */
const JSON_TOKEN = /("(?:[^"\\]|\\.)*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;

/** The body lines painted as JSON, or undefined when the body is not JSON. */
function jsonBody(lines: string[], theme: KindTheme, base: string): string[] | undefined {
	const text = lines.join("\n").trim();
	if (!text) return undefined;
	try {
		JSON.parse(text);
	} catch {
		return undefined;
	}
	return lines.map((line) => paintJson(line, theme, base));
}

function paintJson(line: string, theme: KindTheme, base: string): string {
	let out = "";
	let at = 0;
	for (const match of line.matchAll(JSON_TOKEN)) {
		const start = match.index ?? 0;
		out += paint(theme, base, line.slice(at, start));
		if (match[1] !== undefined) {
			// A string followed by `:` is a key, and every other string is a value.
			out += theme.fg(match[2] === undefined ? "syntaxString" : "syntaxType", match[1]) + paint(theme, base, match[2] ?? "");
		} else if (match[3] !== undefined) out += theme.fg("syntaxKeyword", match[3]);
		else out += theme.fg("syntaxNumber", match[4]);
		at = start + match[0].length;
	}
	return out + paint(theme, base, line.slice(at));
}

// ---------------------------------------------------------------------------------------------
// Wait

/** `5`, `2.5`, `30s`, `1m`, `2h`: the duration `sleep` accepts. */
const SLEEP_DURATION = /^(\d+(?:\.\d+)?)([smh]?)$/;
const DURATION_MS: Record<string, number> = { "": 1000, s: 1000, m: 60_000, h: 3_600_000 };

/** `sleep 30`: a cell that counts down instead of filling with output. */
function waitKind(heads: CommandWords[], filters: string[], theme: KindTheme): CommandKind | undefined {
	if (heads.length !== 1 || filters.length || heads[0].name !== "sleep" || heads[0].args.length !== 1) return undefined;
	const match = SLEEP_DURATION.exec(heads[0].args[0]);
	if (!match) return undefined;
	const waitMs = Math.round(Number(match[1]) * DURATION_MS[match[2]]);
	return { glyph: "wait", title: "Wait", detail: theme.fg("muted", durationText(waitMs)), waitMs };
}

/** `30s`, `1.5s`, `2m`: the whole unit the duration is a multiple of. */
function durationText(ms: number): string {
	if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
	if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000}m`;
	return `${ms / 1000}s`;
}

// ---------------------------------------------------------------------------------------------
// List

const LISTING = new Set(["ls", "find"]);
/** Filters that cut, reorder or page a listing's rows, so the command is still a listing. */
const LISTING_FILTERS = new Set(["head", "tail", "sort", "uniq", "cat", "less", "more", "tee"]);
/** Entry rows a collapsed listing keeps: the cell draws five output rows for a command that succeeded. */
const LIST_ROWS = 5;
/** `total 48`, the sum row `ls -l` leads with. */
const LIST_TOTAL = /^total\s+\d+$/;
/** A `.` or `..` row: the whole line of a plain listing, or the name that ends a long one. */
const DOT_ENTRY = /(?:^|\s)\.\.?\/?$/;
/** `find` actions that run a program or remove files, so the command is no plain listing. */
const FIND_ACTIONS = new Set(["-exec", "-execdir", "-ok", "-okdir", "-delete"]);

/** `ls` and `find`: one path per line, directories apart. */
function listKind(heads: CommandWords[], filters: string[], theme: KindTheme): CommandKind | undefined {
	if (heads.length !== 1 || !LISTING.has(heads[0].name)) return undefined;
	if (!filters.every((filter) => LISTING_FILTERS.has(filter))) return undefined;
	const { name, args } = heads[0];
	// A bare `ls` names no path, so the header would add nothing to the plain Bash cell.
	if (!args.length) return undefined;
	if (name === "find" && args.some((arg) => FIND_ACTIONS.has(arg))) return undefined;
	const paths = name === "find" ? findRoots(args) : args.filter((arg) => !arg.startsWith("-"));
	// A pipe's entry count and kept rows belong to the program it feeds.
	const own = !changesLines(filters);
	const long = name === "ls" && listsLong(args);
	return {
		glyph: "ls",
		title: "List",
		detail: paths.length ? theme.fg("mdLink", paths.join(" ")) : undefined,
		summary: own ? (output) => countEntries(output, name, long) : undefined,
		focus: own ? (lines) => listRows(lines, name) : undefined,
		// `total`, `.` and `..` are not entries, so the collapsed view drops them without a gap marker.
		noise: own ? (line) => !isEntryLine(line, name) : undefined,
		styleOutput: (lines, th, base) => lines.map((line) => paint(th, isDirectory(line) ? "mdLink" : base, line)),
	};
}

/** Whether an `ls` prints a mode with every entry, from `-l` or `--format=long`. */
function listsLong(args: string[]): boolean {
	return args.some((arg) => /^-[A-Za-z]*l/.test(arg) || arg === "--format=long" || arg === "--format=verbose");
}

/** `find`'s start paths: the words before its first `-predicate`. */
function findRoots(args: string[]): string[] {
	const roots: string[] = [];
	for (const arg of args) {
		if (arg.startsWith("-")) {
			if (roots.length) break;
			continue;
		}
		roots.push(arg);
	}
	return roots;
}

/** `24 entries`, and `24 entries · 3 dirs · 21 files` when the listing shows each mode. */
function countEntries(output: string, name: string, long: boolean): string | undefined {
	const entries = output.split("\n").filter((line) => isEntryLine(line, name));
	if (!entries.length) return undefined;
	const total = counted(entries.length, "entry", "entries");
	if (!long) return total;
	const dirs = entries.filter(isDirectory).length;
	return `${total} · ${counted(dirs, "dir")} · ${counted(entries.length - dirs, "file")}`;
}

/** The rows a listing keeps from its start, where `ls` shows neither its total nor its `.` and `..`. */
function listRows(lines: string[], name: string): number[] {
	const rows: number[] = [];
	for (const [index, line] of lines.entries()) {
		if (!isEntryLine(line, name)) continue;
		if (rows.length === LIST_ROWS) break;
		rows.push(index);
	}
	return rows;
}

/** Whether a line names a listed entry rather than a blank, `total` or `.`/`..` row. */
function isEntryLine(line: string, name: string): boolean {
	if (!line.trim()) return false;
	if (name !== "ls") return true;
	const text = line.trimEnd();
	return !LIST_TOTAL.test(text.trim()) && !DOT_ENTRY.test(text);
}

/** A trailing `/` or a `d` mode opens a directory. */
function isDirectory(line: string): boolean {
	return /^d[rwxsStT-]{9}/.test(line) || line.trimEnd().endsWith("/");
}
