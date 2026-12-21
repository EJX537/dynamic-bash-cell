/**
 * `rg` and `grep`: one searcher, optionally piped into line filters such as `head` or `wc`.
 *
 *    Search  "TODO" in src   12 matches · 3 files   0.4s
 *
 * Paths and matches are coloured, and the header counts what the search found. A search that finds
 * nothing exits 1, which is success with `no matches` rather than a failure. Collapsed, a search with
 * structure is one entry per file: the path and its match count, opening to that file's lines.
 *
 * A pipe moves the exit code and the count to the last program. A filter that pages (`less`, `cat`)
 * leaves the lines alone; any other filter drops the summary and the outline, and only the title,
 * the detail and the colours stay.
 *
 * A chain of searches (`rg a src; grep -n b f | head`) is one Search cell naming every pattern, with
 * the lines coloured but nothing counted.
 */

import type { CommandWords } from "../risk.ts";
import { type CommandKind, type Detector, type KindTheme, type OutlineEntry, skipOptions, unique } from "./types.ts";

/** Filters that page output without changing its lines, so the search's own lines still count. */
const PAGERS = new Set(["cat", "less", "more"]);
const SEARCHERS = new Set(["rg", "grep", "egrep", "fgrep"]);
/** Lines of output at or under which the cell shows the search's lines directly, with no outline. */
const SHORT_OUTPUT = 5;
/** Files found at or under which the first file opens, so the reader sees its lines at once. */
const OPEN_FILES = 3;

export const DETECTORS: Detector[] = [(heads, filters, theme) => {
	if (!SEARCHERS.has(heads[0].name)) return undefined;
	return heads.length === 1 ? searchKind(heads[0], theme, filters) : chainKind(heads, theme);
}];

/**
 * Several searches in a row, such as `rg -n a src; rg -n b lib | head`. The header names each
 * pattern, and the lines are coloured. Each search's exit code and lines run together, so nothing
 * is counted or outlined, and the matches stay uncoloured: no one pattern covers them all.
 */
function chainKind(heads: CommandWords[], theme: KindTheme): CommandKind {
	const patterns = unique(heads.map((h) => searchTerms(h).pattern).filter((p) => p !== undefined));
	const detail = patterns.map((p) => theme.fg("syntaxString", `"${p}"`)).join(theme.fg("dim", " · "));
	return {
		glyph: "search",
		title: "Search",
		detail: detail || undefined,
		styleOutput: (lines, th, base) => lines.map((l) => styleMatch(l, th, base, undefined)),
	};
}

/** The pattern and paths a search names, and the options it was given. */
function searchTerms(command: CommandWords): { pattern?: string; paths: string[]; options: Map<string, string | true> } {
	const { options, rest } = skipOptions(command.args, command.name === "rg" ? RG_VALUE_OPTIONS : GREP_VALUE_OPTIONS);
	const explicit = options.get("-e") ?? options.get("--regexp");
	return typeof explicit === "string" ? { pattern: explicit, paths: rest, options } : { pattern: rest[0], paths: rest.slice(1), options };
}

const RG_VALUE_OPTIONS = new Set(["-e", "--regexp", "-f", "--file", "-g", "--glob", "--iglob", "-t", "--type", "-T", "--type-not", "-A", "-B", "-C", "--after-context", "--before-context", "--context", "-m", "--max-count", "-M", "--max-columns", "-j", "--threads", "-r", "--replace", "-d", "--max-depth", "-E", "--encoding", "--type-add", "--sort", "--sortr", "--engine", "--color", "--colors", "--max-filesize", "--path-separator", "--field-match-separator", "--field-context-separator", "--pre", "--pre-glob", "--ignore-file"]);
const GREP_VALUE_OPTIONS = new Set(["-e", "--regexp", "-f", "--file", "-A", "-B", "-C", "--after-context", "--before-context", "--context", "-m", "--max-count", "-d", "--directories", "-D", "--devices", "--include", "--exclude", "--exclude-dir", "--exclude-from", "--label", "--color", "--colour", "--binary-files"]);

/** `filters` are the programs the search pipes into. Its exit code and match count are theirs then. */
function searchKind(command: CommandWords, theme: KindTheme, filters: string[]): CommandKind {
	const rg = command.name === "rg";
	const { pattern, paths, options } = searchTerms(command);
	const flag = (...names: string[]) => names.some((n) => options.has(n) || [...options.keys()].some((k) => /^-[A-Za-z]+$/.test(k) && n.length === 2 && k.includes(n[1])));
	const listsFiles = flag("-l", "--files-with-matches", "--files");
	const json = flag("--json");
	const counts = flag("-c", "--count");
	const quiet = flag("-q", "--quiet");
	let detail = pattern !== undefined ? theme.fg("syntaxString", `"${pattern}"`) : "";
	if (paths.length) detail += theme.fg("dim", ` in ${paths.join(" ")}`);
	const matcher = pattern ? compile(pattern, flag("-F", "--fixed-strings"), flag("-i", "--ignore-case") || (rg && flag("-S", "--smart-case") && pattern === pattern.toLowerCase())) : undefined;
	// A filter that rewrites the lines owns the exit code, the count and the structure, so only the
	// title, the detail and the colours stay.
	const changed = filters.some((f) => !PAGERS.has(f));
	const silent = quiet || counts || json || changed;
	return {
		glyph: "search",
		title: "Search",
		detail: detail || undefined,
		emptyExit: changed ? undefined : { code: 1, label: "no matches" },
		styleOutput: json ? undefined : (lines, th, base) => lines.map((l) => styleMatch(l, th, base, matcher)),
		summary: silent ? undefined : (output) => searchSummary(output, listsFiles),
		outline: silent ? undefined : (lines, th) => searchOutline(lines, th, listsFiles),
	};
}

/**
 * The collapsed search as one entry per file: its path and match count, opening to that file's
 * matches and their context. A `-l` file list is one row per path. A short output shows directly,
 * and so does output with no file to group by.
 */
function searchOutline(lines: string[], theme: KindTheme, listsFiles: boolean): OutlineEntry[] | undefined {
	const rows = lines.filter((line) => line.trim() && line !== "--");
	if (rows.length <= SHORT_OUTPUT) return undefined;
	if (listsFiles) return rows.map((path) => ({ key: path, head: theme.fg("mdLink", path), body: [] }));
	const files = new Map<string, { matches: number; body: number[] }>();
	for (const [index, line] of lines.entries()) {
		const at = lineFile(line);
		if (!at) continue;
		const file = files.get(at.path) ?? { matches: 0, body: [] };
		if (at.match) file.matches++;
		file.body.push(index);
		files.set(at.path, file);
	}
	if (!files.size) return undefined;
	const opens = files.size <= OPEN_FILES;
	return [...files].map(([path, file], at) => ({
		key: path,
		head: theme.fg("mdLink", path) + theme.fg("dim", `  ${file.matches}`),
		body: file.body,
		...(at === 0 && opens ? { open: true } : {}),
	}));
}

/** The file a match or context line belongs to, and whether the line is a match rather than context. */
function lineFile(line: string): { path: string; match: boolean } | undefined {
	const m = MATCH_LINE.exec(line);
	if (m) return m[1] ? { path: m[1], match: m[4] === ":" } : undefined;
	const p = PATH_LINE.exec(line);
	return p ? { path: p[1], match: true } : undefined;
}

/** The pattern as a JS regex for highlighting, or undefined when its dialect does not translate. */
function compile(pattern: string, fixed: boolean, ignoreCase: boolean): RegExp | undefined {
	try {
		const source = fixed ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : pattern;
		const re = new RegExp(source, ignoreCase ? "gi" : "g");
		return re.test("") ? undefined : re;
	} catch {
		return undefined;
	}
}

/** `path:12:text`, `path-12-text` (context), `12:text`, or `path:text` where the prefix looks like a path. */
const MATCH_LINE = /^(?:((?:[^:\n]*\/)?[^:\s\n]+?)([:-]))?(\d+)([:-])(.*)$/;
const PATH_LINE = /^((?:\.{0,2}\/)?[\w.@+-]+(?:\/[\w.@+-]+)*\.[\w]+|(?:[\w.@+-]+\/)+[\w.@+-]+):(.*)$/;

function styleMatch(line: string, theme: KindTheme, base: string, matcher: RegExp | undefined): string {
	if (line === "--") return theme.fg("dim", line);
	const highlight = (text: string, color: string) => {
		if (!matcher) return theme.fg(color, text);
		let out = "";
		let at = 0;
		for (const m of text.matchAll(matcher)) {
			if (!m[0]) continue;
			out += theme.fg(color, text.slice(at, m.index)) + theme.bold(theme.fg("syntaxType", m[0]));
			at = m.index + m[0].length;
		}
		return out + theme.fg(color, text.slice(at));
	};
	const m = MATCH_LINE.exec(line);
	if (m) {
		const [, path, sep1, num, sep2, text] = m;
		const context = sep2 === "-";
		return (path ? theme.fg("mdLink", path) + theme.fg("dim", sep1) : "") + theme.fg("syntaxNumber", num) + theme.fg("dim", sep2) + (context ? theme.fg("dim", text) : highlight(text, base));
	}
	const p = PATH_LINE.exec(line);
	if (p) return theme.fg("mdLink", p[1]) + theme.fg("dim", ":") + highlight(p[2], base);
	return highlight(line, base);
}

function searchSummary(output: string, listsFiles: boolean): string | undefined {
	const lines = output.split("\n").filter((l) => l && l !== "--");
	if (!lines.length) return undefined;
	const fileCount = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
	if (listsFiles) return fileCount(lines.length);
	const files = new Set<string>();
	let matches = 0;
	for (const line of lines) {
		const m = MATCH_LINE.exec(line);
		if (m) {
			if (m[4] === "-") continue;
			matches++;
			if (m[1]) files.add(m[1]);
			continue;
		}
		matches++;
		const p = PATH_LINE.exec(line);
		if (p) files.add(p[1]);
	}
	const found = `${matches} ${matches === 1 ? "match" : "matches"}`;
	return files.size > 1 ? `${found} · ${fileCount(files.size)}` : found;
}
