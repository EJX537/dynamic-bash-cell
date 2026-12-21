/**
 * Builds and tests: `cargo build`, `tsc`, `npm run check`, `cargo test`, `pytest`, `node --test`.
 *
 *    Build  cargo clippy    3 errors · 1 warning   2.1s
 *    Test   cargo test      44 passed · 2 failed   0.4s
 *
 * A build counts its diagnostics on the header and draws one entry per diagnostic: the first three
 * errors open, each with the whole compiler block under it. A test draws one entry per failing test,
 * its assertion lines under the name, the first three open. A run where everything passed shows no
 * body at all. No hook here sees the exit code, so a clean build is claimed only when nothing in
 * the output reads as a failure.
 *
 * A filter that rewrites the lines, such as `tail` or `jq`, moves the counts and the entries away
 * from the command's own output. Such a command keeps only its title, detail and colours.
 */

import type { CommandWords } from "../risk.ts";
import { type CommandKind, type Detector, type KindTheme, type OutlineEntry, skipOptions, unique } from "./types.ts";

export const DETECTORS: Detector[] = [
	(heads, filters, theme) => buildKind(heads, filters, theme),
	(heads, filters, theme) => testKind(heads, filters, theme),
];

/** What a diagnostic line is: a compiler error or warning. */
type Diagnostic = "error" | "warning";

/** Filters that change nothing but how the lines reach the reader, so a kind still reads them. */
const PASSES_OUTPUT = new Set(["cat", "less", "more", "tee"]);
/** Entries an outline may start open: the verdict rows, and only a screenful of them. */
const MAX_OPEN = 3;
/** Characters of a diagnostic's message that a head row keeps, so its location still fits. */
const HEAD_MESSAGE = 40;

/** The cargo subcommands that compile code, so a watch mode or a test run is not one of them. */
const CARGO_BUILDS = new Set(["build", "check", "clippy"]);
/** The `npm run` scripts that compile code. */
const BUILD_SCRIPTS = new Set(["build", "check"]);

/** Options that consume the next word and may sit before the subcommand. */
const VALUE_OPTIONS: Record<string, Set<string>> = {
	cargo: new Set(["-C", "--config", "-Z", "--color", "--manifest-path"]),
	npm: new Set(["--prefix", "-w", "--workspace", "--registry"]),
	pnpm: new Set(["-C", "--dir", "--filter", "-F"]),
	npx: new Set(["-p", "--package", "-c", "--call", "--prefix", "-w", "--workspace", "--registry", "--userconfig", "--cache", "--loglevel"]),
	uv: new Set(["--directory", "--project", "-p", "--python", "--with", "--extra", "--group", "--index", "--index-url"]),
	go: new Set(["-C", "-o", "--mod"]),
};
const NO_VALUES = new Set<string>();

/** Options a target may sit behind, per runner. */
const PYTEST_VALUES = new Set(["-k", "-m", "-p", "-c", "-o", "-n", "-W", "-r", "--maxfail", "--rootdir", "--durations", "--durations-min", "--tb", "--junit-xml", "--cov", "--cov-report"]);
const VITEST_VALUES = new Set(["-c", "--config", "--root", "--dir", "-t", "--reporter", "--project", "--pool", "--browser"]);
const GO_TEST_VALUES = new Set(["-run", "-bench", "-count", "-p", "-timeout", "-tags", "-ldflags", "-gcflags", "-covermode", "-coverprofile", "-exec", "-vet", "-o"]);

/** Flags that print a runner's help or version instead of building or testing. */
const SELF_OUTPUT_FLAGS = new Set(["--help", "-h", "-V", "--version"]);

/** True when the command only prints the runner's own help or version. */
const printsSelf = (command: CommandWords) => command.args.some((a) => SELF_OUTPUT_FLAGS.has(a));

/** Watch modes never finish, so the cell would count up for the whole session. */
const watches = (command: CommandWords) => command.args.includes("--watch") || (command.name === "tsc" && command.args.includes("-w"));

function buildKind(heads: CommandWords[], filters: string[], theme: KindTheme): CommandKind | undefined {
	const details: string[] = [];
	for (const head of heads) {
		const detail = buildDetail(head);
		if (!detail) return undefined;
		details.push(detail);
	}
	const kind: CommandKind = { glyph: "build", title: "Build", detail: theme.fg("muted", unique(details).join(" · ")), styleOutput: styleBuild };
	// The colours hold line by line under any filter; the counts and the entries read the command's
	// own lines, so a filter that rewrites them takes those hooks away.
	if (!filters.every((f) => PASSES_OUTPUT.has(f))) return kind;
	return { ...kind, summary: buildSummary, outline: buildOutline };
}

/** `cargo clippy` for a command that builds, so the header names the subcommand, or undefined. */
function buildDetail(command: CommandWords): string | undefined {
	if (printsSelf(command) || watches(command)) return undefined;
	const { name } = command;
	const { rest } = skipOptions(command.args, VALUE_OPTIONS[name] ?? NO_VALUES);
	switch (name) {
		case "cargo":
			return rest[0] && CARGO_BUILDS.has(rest[0]) ? `cargo ${rest[0]}` : undefined;
		case "tsc":
			return "tsc";
		case "npx":
			return rest[0] === "tsc" ? "npx tsc" : undefined;
		case "npm":
		case "pnpm": {
			// `npm run build` and `pnpm build` run the same script.
			const script = rest[0] === "run" ? rest[1] : name === "pnpm" ? rest[0] : undefined;
			if (!script || !BUILD_SCRIPTS.has(script)) return undefined;
			return [name, rest[0] === "run" ? "run" : "", script].filter(Boolean).join(" ");
		}
	}
	return undefined;
}

/** rustc's own totals, which repeat a count its diagnostics above already carry. */
const RUSTC_TOTAL = /^(?:error: (?:could not compile|aborting due)|warning: .*generated \d+ warnings?|warning: \d+ warnings? emitted)/;
/** rustc's diagnostics: `error[E0308]: …` and `warning: …`. */
const RUSTC_DIAGNOSTIC = /^(error|warning)(?:\[([^\]]*)\])?: (.*)$/;
/** tsc's diagnostics, which name the position first: `src/a.ts(3,7): error TS2322: …`. */
const TSC_DIAGNOSTIC = /^(.*?)\((\d+),(\d+)\): ((?:error|warning) TS\d+:.*)$/;
/** tsc without a position, such as a config error: `error TS5055: …`, and the tail of one with it. */
const TSC_CODE = /^(error|warning) (TS\d+): (.*)$/;
/** Where rustc says the diagnostic is: ` --> src/main.rs:2:5`. */
const RUSTC_LOCATION = /^(\s*--> )([^:\s]+):(\d+):(\d+)$/;
/** Plain build output that still means the build failed, such as a missing tool. */
const BUILD_FAILURE = /\b(?:error|errors|failed|failure|fatal|cannot)\b/i;

/** A diagnostic as its head row names it. */
interface DiagnosticRow {
	level: Diagnostic;
	/** `E0308` for rustc and `TS2322` for tsc: the code the head row shows in brackets. */
	code?: string;
	/** The file and position the compiler points at, which rustc writes on the row under the code. */
	where?: { path: string; row: string; col: string };
	message: string;
}

/** The diagnostic on a row, with the position rustc puts on the row under it. */
function diagnosticRow(lines: string[], at: number): DiagnosticRow | undefined {
	const line = lines[at];
	const tsc = TSC_DIAGNOSTIC.exec(line);
	if (tsc) {
		const code = TSC_CODE.exec(tsc[4]);
		return code ? { level: code[1] as Diagnostic, code: code[2], where: { path: tsc[1], row: tsc[2], col: tsc[3] }, message: code[3] } : undefined;
	}
	const bare = TSC_CODE.exec(line);
	if (bare) return { level: bare[1] as Diagnostic, code: bare[2], message: bare[3] };
	if (RUSTC_TOTAL.test(line)) return undefined;
	const rustc = RUSTC_DIAGNOSTIC.exec(line);
	if (!rustc) return undefined;
	const location = RUSTC_LOCATION.exec(lines[at + 1] ?? "");
	return {
		level: rustc[1] as Diagnostic,
		code: rustc[2],
		where: location ? { path: location[2], row: location[3], col: location[4] } : undefined,
		message: rustc[3],
	};
}

/** The colour a build row's diagnostic takes, or undefined when the row is no diagnostic. */
const diagnosticLevel = (line: string): Diagnostic | undefined => diagnosticRow([line], 0)?.level;

/** `1 error`, `3 errors`: the counts the header reads out. */
const counted = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function buildSummary(output: string): string | undefined {
	let errors = 0;
	let warnings = 0;
	for (const line of output.split("\n")) {
		const level = diagnosticLevel(line);
		if (level === "error") errors++;
		else if (level === "warning") warnings++;
	}
	const counts = [errors ? counted(errors, "error") : "", warnings ? counted(warnings, "warning") : ""].filter(Boolean);
	if (counts.length) return counts.join(" · ");
	// An unparsable failure reports nothing rather than claiming the build was clean.
	return BUILD_FAILURE.test(output) ? undefined : "clean";
}

/**
 * One entry per diagnostic: errors open, up to `MAX_OPEN` of them, the whole compiler block under
 * each. A build with nothing to report shows no body, and one that failed for a reason no
 * diagnostic names keeps the default tail view.
 */
function buildOutline(lines: string[], theme: KindTheme): OutlineEntry[] | undefined {
	const entries: OutlineEntry[] = [];
	let open = 0;
	for (const [at, line] of lines.entries()) {
		const diagnostic = diagnosticRow(lines, at);
		if (!diagnostic) continue;
		const startsOpen = diagnostic.level === "error" && open < MAX_OPEN;
		if (startsOpen) open++;
		entries.push({ key: `${at}`, head: diagnosticHead(diagnostic, theme), body: blockBody(lines, at), open: startsOpen });
	}
	if (entries.length) return entries;
	return BUILD_FAILURE.test(lines.join("\n")) ? undefined : [];
}

/** The rows a diagnostic's block covers: its own row up to the blank row that ends it. */
function blockBody(lines: string[], at: number): number[] {
	const body = [at];
	for (let i = at + 1; i < lines.length; i++) {
		const line = lines[i];
		if (!line.trim() || diagnosticLevel(line) || RUSTC_TOTAL.test(line)) break;
		body.push(i);
	}
	return body;
}

/** The row a diagnostic shows closed: its severity, code, where it points and the start of its message. */
function diagnosticHead(diagnostic: DiagnosticRow, theme: KindTheme): string {
	const where =
		diagnostic.where === undefined
			? ""
			: theme.fg("mdLink", diagnostic.where.path) + theme.fg("dim", ":") + theme.fg("syntaxNumber", diagnostic.where.row) + theme.fg("dim", ":") + theme.fg("syntaxNumber", diagnostic.where.col);
	const message = diagnostic.message.length > HEAD_MESSAGE ? `${diagnostic.message.slice(0, HEAD_MESSAGE)}…` : diagnostic.message;
	const severity = theme.fg(diagnostic.level, diagnostic.level) + (diagnostic.code === undefined ? "" : theme.fg("dim", `[${diagnostic.code}]`));
	return [severity, where, message].filter(Boolean).join(" ");
}

/** Errors red, warnings yellow, and positions coloured like a search match. */
function styleBuild(lines: string[], theme: KindTheme, base: string): string[] {
	return lines.map((line) => {
		const tsc = TSC_DIAGNOSTIC.exec(line);
		if (tsc) {
			const [, path, row, col, text] = tsc;
			return theme.fg("mdLink", path) + position(theme, row, col) + theme.fg("dim", ": ") + theme.fg(text.startsWith("error") ? "error" : "warning", text);
		}
		const level = diagnosticLevel(line);
		if (level) return theme.fg(level, line);
		const location = RUSTC_LOCATION.exec(line);
		if (location) {
			const [, arrow, path, row, col] = location;
			return theme.fg("dim", arrow) + theme.fg("mdLink", path) + theme.fg("dim", ":") + theme.fg("syntaxNumber", row) + theme.fg("dim", ":") + theme.fg("syntaxNumber", col);
		}
		return theme.fg(base, line);
	});
}

/** `(12,5)` for a tsc position, painted like a search match. */
const position = (theme: KindTheme, row: string, col: string) =>
	theme.fg("dim", "(") + theme.fg("syntaxNumber", row) + theme.fg("dim", ",") + theme.fg("syntaxNumber", col) + theme.fg("dim", ")");

function testKind(heads: CommandWords[], filters: string[], theme: KindTheme): CommandKind | undefined {
	const details: string[] = [];
	for (const head of heads) {
		const detail = testDetail(head);
		if (!detail) return undefined;
		details.push(detail);
	}
	const kind: CommandKind = { glyph: "test", title: "Test", detail: theme.fg("muted", unique(details).join(" · ")), styleOutput: styleTest };
	// The colours hold line by line under any filter; the counts and the entries read the command's
	// own lines, so a filter that rewrites them takes those hooks away.
	if (!filters.every((f) => PASSES_OUTPUT.has(f))) return kind;
	return { ...kind, summary: testSummary, outline: testOutline };
}

/** `pytest tests/` for a command that tests, so the header names the runner and its target. */
function testDetail(command: CommandWords): string | undefined {
	if (printsSelf(command) || watches(command)) return undefined;
	const { name } = command;
	const { rest } = skipOptions(command.args, VALUE_OPTIONS[name] ?? NO_VALUES);
	switch (name) {
		case "cargo":
			if (rest[0] === "test") return "cargo test";
			return rest[0] === "nextest" && rest[1] === "run" ? "cargo nextest run" : undefined;
		case "npm":
		case "pnpm": {
			// `npm test` and `pnpm test` are aliases of `run test`; a named script needs `run`.
			const script = rest[0] === "run" ? rest[1] : rest[0] === "test" ? "test" : name === "pnpm" ? rest[0] : undefined;
			if (!script || !/^test(?::[\w:-]+)?$/.test(script)) return undefined;
			return [name, rest[0] === "run" ? "run" : "", script].filter(Boolean).join(" ");
		}
		case "pytest":
			return withTarget("pytest", rest, PYTEST_VALUES);
		case "python":
		case "python3":
		case "py": {
			const at = command.args.indexOf("-m");
			return at !== -1 && command.args[at + 1] === "pytest" ? withTarget(`${name} -m pytest`, command.args.slice(at + 2), PYTEST_VALUES) : undefined;
		}
		case "uv":
			return rest[0] === "run" && rest[1] === "pytest" ? withTarget("uv run pytest", rest.slice(2), PYTEST_VALUES) : undefined;
		case "vitest":
			return withTarget("vitest", rest, VITEST_VALUES);
		case "npx":
			return rest[0] === "vitest" ? withTarget("npx vitest", rest.slice(1), VITEST_VALUES) : undefined;
		case "go":
			return rest[0] === "test" ? withTarget("go test", rest.slice(1), GO_TEST_VALUES) : undefined;
		case "node": {
			if (command.args.includes("--test")) return "node --test";
			const file = rest[0];
			return file && /^tests\/[\w.-]+\.(?:mjs|cjs|js|ts)$/.test(file) ? `node ${file}` : undefined;
		}
	}
	return undefined;
}

/** `pytest tests/`: the runner and the first target after its options. */
function withTarget(detail: string, words: string[], takesValue: Set<string>): string {
	const target = firstOperand(words, takesValue);
	return target ? `${detail} ${target}` : detail;
}

/** The first word that is not an option or an option's value. */
function firstOperand(words: string[], takesValue: Set<string>): string | undefined {
	for (let i = 0; i < words.length; i++) {
		if (takesValue.has(words[i])) i++;
		else if (!words[i].startsWith("-")) return words[i];
	}
	return undefined;
}

/** The counts one summary row reports, or undefined when the row is not one. */
function summaryCounts(line: string): { passed: number; failed: number } | undefined {
	const cargo = /^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed;/.exec(line);
	if (cargo) return { passed: Number(cargo[1]), failed: Number(cargo[2]) };
	// node:test prints `pass 4` and `fail 1` on rows of their own: after `# ` with the TAP reporter,
	// after `ℹ ` with the default spec reporter.
	const node = /^(?:#|ℹ) (pass|fail) (\d+)$/.exec(line);
	if (node) return { passed: node[1] === "pass" ? Number(node[2]) : 0, failed: node[1] === "fail" ? Number(node[2]) : 0 };
	const vitest = /^\s*Tests\s+\d/.exec(line);
	if (vitest) return { passed: countIn(line, "passed"), failed: countIn(line, "failed") };
	const go = /^(ok|FAIL)\s+[\w./@:-]+\s+(?:[\d.]+m?s|\(cached\))/.exec(line);
	if (go) return go[1] === "ok" ? { passed: 1, failed: 0 } : { passed: 0, failed: 1 };
	// This repository's own tests print `dynamic-bash-cell: 117 passed, 0 failed`.
	const repo = /^\S+: (\d+) passed, (\d+) failed$/.exec(line);
	if (repo) return { passed: Number(repo[1]), failed: Number(repo[2]) };
	// pytest's last row: `===== 44 passed, 2 failed in 1.53s =====`, or `44 passed in 0.51s` with -q.
	if (/ in [\d.]+s(?: =+)?$/.test(line) && /(?:^|[=, ])\d+ (?:passed|failed)\b/.test(line)) return { passed: countIn(line, "passed"), failed: countIn(line, "failed") };
	return undefined;
}

/** The number before `word` on a row, or 0 when the row does not report it. */
const countIn = (line: string, word: string) => Number(new RegExp(`(\\d+) ${word}`).exec(line)?.[1] ?? 0);

function testSummary(output: string): string | undefined {
	let passed = 0;
	let failed = 0;
	for (const line of output.split("\n")) {
		const counts = summaryCounts(line);
		if (!counts) continue;
		passed += counts.passed;
		failed += counts.failed;
	}
	if (!passed && !failed) return undefined;
	return failed ? `${passed} passed · ${failed} failed` : `${passed} passed`;
}

/** Rows that name a failing test, and the name each one carries in group 1. */
const FAILING_NAMES = [
	/^test (.+?) \.\.\. FAILED$/, // cargo, per test
	/^---- (.+?) stdout ----$/, // cargo, the section that holds its message
	/^FAILED (\S+)/, // pytest's summary row, and this repository's runner
	/^_{3,} (.+?) _{3,}$/, // pytest, the section that holds the assertion
	/^\s*× (.+?)(?: \([\d.]+m?s\))?$/, // vitest
	/^not ok \d+ - (.+)$/, // node:test, TAP reporter
	/^\s*✖ (?!failing tests:)(.+?)(?: \([\d.]+m?s\))?$/, // node:test, spec reporter
	/^--- FAIL: (\S+)/, // go test
];

/** The name of the failing test a row carries, or undefined when the row names none. */
function failingName(line: string): string | undefined {
	for (const pattern of FAILING_NAMES) {
		const named = pattern.exec(line);
		if (named) return named[1];
	}
	return undefined;
}

/** Rows that carry a failing test's own message, which join the entry its name row opened. */
const MESSAGE_ROWS = [
	/^thread '.+' panicked/, // cargo
	/^assertion /,
	/^\s+(?:left|right): /,
	/^>\s/, // pytest, the row that failed
	/^\s*E\s+\S/, // pytest
	/^\s*→ /, // vitest
	/^\s+\S+_test\.go:\d+: /, // go test
	/^\s+\w*Error(?: \[\w+\])?: /, // node:test and the stack under it
	/^\s+at \S/, // a stack frame
	/^\s+FAIL /, // this repository's runner
	/^\s+(?:error|expected|actual|operator):/,
];

const isMessageRow = (line: string) => MESSAGE_ROWS.some((pattern) => pattern.test(line));

/** A row that reads as a failure without naming a test: a runner's own mark, heading or message. */
const FAILURE_MARK = /\b(?:FAIL|FAILED|not ok)\b|✖|×|failures:/;
const readsAsFailure = (line: string) => FAILURE_MARK.test(line) || isMessageRow(line);

/** The name two rows share for one test: pytest's `path::name` and cargo's `module::name` end in it. */
function failingKey(name: string): string {
	const last = name.lastIndexOf("::");
	return last === -1 ? name : name.slice(last + 2);
}

/**
 * One entry per failing test: its name on the head row and its assertion and message rows under it,
 * with up to `MAX_OPEN` of them open. A passing run shows no body, and a failed one that names no
 * test keeps the default tail view.
 */
function testOutline(lines: string[]): OutlineEntry[] | undefined {
	const entries: OutlineEntry[] = [];
	const byKey = new Map<string, OutlineEntry>();
	let current: OutlineEntry | undefined;
	for (const [at, line] of lines.entries()) {
		const name = failingName(line);
		if (name !== undefined) {
			const key = failingKey(name);
			const known = byKey.get(key);
			if (known) current = known;
			else {
				current = { key, head: name, body: [], open: entries.length < MAX_OPEN };
				byKey.set(key, current);
				entries.push(current);
			}
			continue;
		}
		if (current && isMessageRow(line)) current.body.push(at);
	}
	if (entries.length) return entries;
	return lines.some(readsAsFailure) ? undefined : [];
}

/** Rows that name a test, split as prefix, name and suffix so the name reads in plain text. */
const TEST_NAMES = [
	/^(test )(.+?)( \.\.\. \w+)$/,
	/^(---- )(.+?)( stdout ----)$/,
	/^(not ok \d+ - )(.+)$/,
	/^(\s*✖ )(.+?)( \([\d.]+m?s\))?$/,
	/^(FAILED )(\S+)(.*)$/,
	/^(\s*× )(.+)$/,
];

/** The words that say how a run went. */
const OUTCOME_WORDS = /\b(?:not ok|ok|passed|FAIL|FAILED|failed)\b/g;

function styleTest(lines: string[], theme: KindTheme, base: string): string[] {
	return lines.map((line) => {
		for (const pattern of TEST_NAMES) {
			const named = pattern.exec(line);
			if (named) return markWords(named[1], theme, base) + theme.fg("text", named[2]) + markWords(named[3] ?? "", theme, base);
		}
		return markWords(line, theme, base);
	});
}

/** Colours the outcome words green or red and leaves the rest of the row in `base`. */
function markWords(line: string, theme: KindTheme, base: string): string {
	let out = "";
	let at = 0;
	for (const match of line.matchAll(OUTCOME_WORDS)) {
		out += painted(theme, base, line.slice(at, match.index)) + theme.fg(/^(?:ok|passed)$/.test(match[0]) ? "success" : "error", match[0]);
		at = match.index + match[0].length;
	}
	return out + painted(theme, base, line.slice(at));
}

const painted = (theme: KindTheme, color: string, text: string) => (text ? theme.fg(color, text) : "");
