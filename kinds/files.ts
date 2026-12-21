/**
 * File reads and inline scripts: `cat`, `head`, `tail`, `sed -n`, and code given on the command line
 * to an interpreter: `python3 -c`, `node -e`, `ruby -e`, `deno eval`, `psql -c`, `sqlite3 db 'sql'`.
 *
 *    Read  src/app.ts :10-80          3ms     the file's syntax colours, no `$` rows
 *    Python                         0.2s     the script body on the `$` rows
 *   $ print(len(rows))
 *
 * A read names its file in the header, so the `$` rows would only repeat it, and its output is
 * painted in the file's language. Collapsed, it keeps the head of the file rather than its tail: a
 * file starts at line one. A script shows only its body, and a failed run is one entry, open, whose
 * head is the exception line, with the traceback or the stack under it.
 *
 * The body comes from `-c`/`-e`, or from a heredoc (`python3 <<'PY'`) fed to an interpreter that
 * reads its program from stdin.
 */

import { getLanguageFromPath, highlightCode } from "@earendil-works/pi-coding-agent";

import type { CommandWords } from "../risk.ts";
import { type CommandKind, type Detector, type KindTheme, type OutlineEntry, skipOptions, unique } from "./types.ts";

/** Filters that pass a file's own text through, only fewer or reordered lines. */
const LINE_FILTERS = new Set(["head", "tail", "sort", "uniq", "cat", "less", "more", "tee"]);
/** Filters that change nothing but how the text reaches the reader, so a kind still reads its lines. */
const PASSES_TEXT = new Set(["cat", "less", "more", "tee"]);
/** Lines a read keeps collapsed, so a long file still starts at its first line. */
const READ_LINES = 8;

export const DETECTORS: Detector[] = [
	(heads, filters, theme) => readKind(heads, filters, theme),
	(heads, filters) => scriptKind(heads, filters),
];

/** A file a command prints, with the lines it prints when the command states them. */
interface ReadTarget {
	path: string;
	/** `:10`, `:10-80` or `:5-`, from a sed range or a head count. */
	range?: string;
}

/** Files a chained read names in its header before the rest are counted: `a.ts :1-40 · b.ts · +2`. */
const CHAIN_NAMED = 3;

function readKind(heads: CommandWords[], filters: string[], theme: KindTheme): CommandKind | undefined {
	if (heads.length !== 1) return readsKind(heads, filters, theme);
	const command = heads[0];
	// A heredoc replaces the file with its body, so the command is not a read.
	if (command.heredoc !== undefined) return undefined;
	const target = readTarget(command);
	if (!target) return undefined;
	const language = languageOf(target.path);
	return {
		glyph: "read",
		title: "Read",
		detail: theme.fg("mdLink", target.path) + (target.range ? theme.fg("dim", ` ${target.range}`) : ""),
		styleOutput: language && filters.every((f) => LINE_FILTERS.has(f)) ? (output, th, base) => paint(output, language, th, base) : undefined,
		focus: filters.every((f) => PASSES_TEXT.has(f)) ? readFocus : undefined,
	};
}

/**
 * Several reads in a row, such as `sed -n 1,40p a.ts; sed -n 90,120p b.ts`. The header names the
 * files, and their lines are painted when every file shares one language. The parts run together
 * with no marker between them, so the cell keeps the default tail rather than one file's head.
 */
function readsKind(heads: CommandWords[], filters: string[], theme: KindTheme): CommandKind | undefined {
	const targets: ReadTarget[] = [];
	for (const command of heads) {
		const target = command.heredoc === undefined ? readTarget(command) : undefined;
		if (!target) return undefined;
		targets.push(target);
	}
	const named = targets.slice(0, CHAIN_NAMED).map((t) => theme.fg("mdLink", t.path) + (t.range ? theme.fg("dim", ` ${t.range}`) : ""));
	const more = targets.length - named.length;
	const languages = unique(targets.map((t) => languageOf(t.path) ?? ""));
	const language = languages.length === 1 && languages[0] && filters.every((f) => LINE_FILTERS.has(f)) ? languages[0] : undefined;
	return {
		glyph: "read",
		title: "Read",
		detail: named.join(theme.fg("dim", " · ")) + (more > 0 ? theme.fg("dim", ` · +${more}`) : ""),
		styleOutput: language ? (output, th, base) => paint(output, language, th, base) : undefined,
	};
}

/** The head of the file, so the collapsed cell starts at line one. A short file shows in full. */
function readFocus(lines: string[]): number[] | undefined {
	return lines.length > READ_LINES ? [...lines.keys()].slice(0, READ_LINES) : undefined;
}

function readTarget(command: CommandWords): ReadTarget | undefined {
	switch (command.name) {
		case "cat":
			return singleFile(command.args);
		case "sed":
			return sedRange(command.args);
		case "head":
		case "tail":
			return headOrTail(command.name, command.args);
		default:
			return undefined;
	}
}

/** One operand and no options, so nothing but that file is printed. */
function singleFile(args: string[]): ReadTarget | undefined {
	return args.length === 1 && !args[0].startsWith("-") ? { path: args[0] } : undefined;
}

/** `sed -n`, then a print range and one file. Any other script may rewrite or delete text. */
function sedRange(args: string[]): ReadTarget | undefined {
	const { options, rest } = skipOptions(args, new Set());
	if (!options.has("-n") || rest.length !== 2) return undefined;
	const m = /^(\d+)(?:,(\d+|\+\d+))?p$/.exec(rest[0]);
	if (!m || rest[1].startsWith("-")) return undefined;
	const from = Number(m[1]);
	if (m[2] === undefined) return { path: rest[1], range: lines(from) };
	const to = m[2].startsWith("+") ? from + Number(m[2].slice(1)) : Number(m[2]);
	return { path: rest[1], range: lines(from, to) };
}

/** `head -n 20 f`, `head -20 f`, `tail -n +5 f`: a line count then one file. */
function headOrTail(name: string, args: string[]): ReadTarget | undefined {
	const counted = args[0] === "-n";
	if (args.length !== (counted ? 3 : 2)) return undefined;
	const word = args[counted ? 1 : 0];
	const path = args[counted ? 2 : 1];
	const count = counted ? word : word.slice(word.startsWith("-n") ? 2 : 1);
	if (!/^\+?\d+$/.test(count) || path.startsWith("-")) return undefined;
	const n = Number(count.replace("+", ""));
	if (n < 1) return undefined;
	const open = count.startsWith("+");
	// A `+N` count means "from line N" for tail and "everything but the last lines" for head.
	if (name === "tail") return { path, range: open ? lines(n, "-") : undefined };
	return { path, range: open ? undefined : lines(1, n) };
}

/** `:10`, `:10-80` or `:5-` for the lines a command prints. */
function lines(from: number, to?: number | "-"): string {
	if (to === "-") return `:${from}-`;
	return to === undefined || to === from ? `:${from}` : `:${from}-${to}`;
}

/** The file's language, or undefined when its extension names none. */
function languageOf(path: string): string | undefined {
	try {
		return getLanguageFromPath(path);
	} catch {
		return undefined;
	}
}

/** The output painted in the file's language, or in the cell's base colour when pi cannot paint it. */
function paint(text: string[], language: string, theme: KindTheme, base: string): string[] {
	// The whole text at once, so a block comment or a long string carries across its lines.
	try {
		const painted = highlightCode(text.join("\n"), language);
		if (painted.length === text.length) return painted;
	} catch {
		// pi's highlighter has no grammar for every language it names; the plain colour still reads.
	}
	return text.map((line) => theme.fg(base, line));
}

/** An inline script: its body, and the language pi's highlighter paints it with. */
interface InlineScript {
	title: string;
	/** The `tool-glyph` key for the header icon: the language's own, or the program's. */
	glyph: string;
	language: string;
	code: string;
	/** How a failed run names its error, for the one open entry. Undefined keeps the default tail. */
	failure?: Failure;
}

type Failure = "traceback" | "error-line";

/**
 * A program that runs code given on its command line. `eval` flags take the code as their value;
 * `stdin` matches the flags that leave the program reading its code from a heredoc, and no
 * `stdin` means a heredoc is never its code.
 */
interface Interpreter {
	title: string;
	glyph: string;
	language: string;
	eval: Set<string>;
	stdin?: RegExp;
	failure?: Failure;
	/** Positional words name data, such as a database, never a script file, so they may come before the code. */
	dataOperands?: true;
	/** Repeated `eval` flags run as one script, one line each. Elsewhere only one of them runs, so the cell gives up. */
	joins?: true;
}

const PYTHON: Interpreter = { title: "Python", glyph: "python", language: "python", eval: new Set(["-c"]), stdin: /^-(?:[BEIOqsSuv]+|)$/, failure: "traceback" };
const NODE: Interpreter = {
	title: "Node",
	glyph: "node",
	language: "javascript",
	eval: new Set(["-e", "--eval"]),
	stdin: /^(?:-|--(?:input-type=(?:module|commonjs)|experimental-[\w-]+|no-warnings|enable-source-maps))$/,
	failure: "error-line",
};

/** Interpreters by program name. A versioned name such as `python3.12` is looked up without its version. */
const INTERPRETERS: Record<string, Interpreter> = {
	python: PYTHON,
	python3: PYTHON,
	pypy3: PYTHON,
	node: NODE,
	bun: { title: "Bun", glyph: "bun", language: "typescript", eval: new Set(["-e", "--eval"]), failure: "error-line" },
	ruby: { title: "Ruby", glyph: "ruby", language: "ruby", eval: new Set(["-e"]), stdin: /^-$/, joins: true },
	perl: { title: "Perl", glyph: "perl", language: "perl", eval: new Set(["-e", "-E"]), stdin: /^-$/ },
	php: { title: "PHP", glyph: "php", language: "php", eval: new Set(["-r"]) },
	lua: { title: "Lua", glyph: "lua", language: "lua", eval: new Set(["-e"]), stdin: /^-$/ },
	osascript: { title: "AppleScript", glyph: "applescript", language: "applescript", eval: new Set(["-e"]), stdin: /^-$/, joins: true },
	psql: { title: "SQL", glyph: "postgres", language: "sql", eval: new Set(["-c", "--command"]), dataOperands: true },
	mysql: { title: "SQL", glyph: "mysql", language: "sql", eval: new Set(["-e", "--execute"]), dataOperands: true },
};

function scriptKind(heads: CommandWords[], filters: string[]): CommandKind | undefined {
	if (heads.length !== 1) return undefined;
	const script = inlineScript(heads[0]);
	if (!script) return undefined;
	const failure = script.failure;
	return {
		glyph: script.glyph,
		title: script.title,
		script: script.code,
		scriptLanguage: script.language,
		// A pipe that rewrites the lines moves the output out of the script's hands, so only a filter
		// that passes them on unchanged keeps the failed run's entry.
		outline: failure && filters.every((f) => PASSES_TEXT.has(f)) ? (lines) => failureOutline(lines, failure) : undefined,
	};
}

function inlineScript(command: CommandWords): InlineScript | undefined {
	const { name, args, heredoc } = command;
	if (name === "uv") {
		const [run, program, ...rest] = args;
		const interpreter = run === "run" ? interpreterOf(program ?? "") : undefined;
		return interpreter === PYTHON ? evalScript(PYTHON, rest, heredoc) : undefined;
	}
	if (name === "deno") return denoScript(args);
	if (name === "sqlite3") return sqliteScript(args, heredoc);
	const interpreter = interpreterOf(name);
	return interpreter ? evalScript(interpreter, args, heredoc) : undefined;
}

/** `python3.12`, `pypy3.10` and `lua5.4` are their unversioned programs; a version names no other language. */
function interpreterOf(name: string): Interpreter | undefined {
	return INTERPRETERS[name] ?? INTERPRETERS[name.replace(/(?:\.\d+)+$/, "")] ?? INTERPRETERS[name.replace(/[\d.]+$/, "")];
}

/** The code an `eval` flag at `args[i]` carries: the next word, or the value of `--flag=code`. */
function evalValue(interpreter: Interpreter, args: string[], i: number): { code: string; next: number } | undefined {
	const word = args[i];
	if (word === undefined) return undefined;
	if (interpreter.eval.has(word)) return args[i + 1] ? { code: args[i + 1], next: i + 2 } : undefined;
	const eq = word.indexOf("=");
	return word.startsWith("--") && eq !== -1 && interpreter.eval.has(word.slice(0, eq)) && eq + 1 < word.length ? { code: word.slice(eq + 1), next: i + 1 } : undefined;
}

/**
 * The code after the first `eval` flag, when only flags come before it; a positional word there
 * runs a file instead. With no `eval` flag, a heredoc is the code when the program reads stdin.
 * More `eval` flags after the first (`osascript -e a -e b`) each add one line, where the program
 * joins them; where it runs only one of them, the cell cannot say which and gives up.
 */
function evalScript(interpreter: Interpreter, args: string[], heredoc: string | undefined): InlineScript | undefined {
	const { title, glyph, language, failure } = interpreter;
	const at = args.findIndex((_, i) => evalValue(interpreter, args, i) !== undefined);
	if (at === -1) {
		const stdin = interpreter.stdin;
		if (args.some((a) => interpreter.eval.has(a.split("=", 1)[0]))) return undefined;
		return heredoc !== undefined && stdin && args.every((a) => stdin.test(a)) ? { title, glyph, language, code: heredoc, failure } : undefined;
	}
	if (!interpreter.dataOperands && args.slice(0, at).some((a) => !a.startsWith("-"))) return undefined;
	const lines: string[] = [];
	for (let i = at, value = evalValue(interpreter, args, i); value; value = evalValue(interpreter, args, i)) {
		lines.push(value.code);
		i = value.next;
	}
	if (lines.length > 1 && !interpreter.joins) return undefined;
	return { title, glyph, language, code: lines.join("\n"), failure };
}

/** `deno eval 'code'`, with only flags between `eval` and the code. */
function denoScript(args: string[]): InlineScript | undefined {
	if (args[0] !== "eval") return undefined;
	const code = args.slice(1).find((a) => !a.startsWith("-"));
	if (!code || args.at(-1) !== code) return undefined;
	return { title: "Deno", glyph: "deno", language: "typescript", code, failure: "error-line" };
}

/** sqlite3 options that take the next word as their value. */
const SQLITE_VALUE_OPTIONS = new Set(["-cmd", "-separator", "-newline", "-nullvalue", "-init", "-vfs", "-maxsize", "-mmap", "-pagecache", "-lookaside", "-heap"]);

/** `sqlite3 -header db.sqlite 'select …'`, or a heredoc fed to `sqlite3 db.sqlite`. */
function sqliteScript(args: string[], heredoc: string | undefined): InlineScript | undefined {
	const { options, rest: operands } = skipOptions(args, SQLITE_VALUE_OPTIONS);
	// `-cmd` runs SQL of its own before the operand's, so the operand is not the whole script.
	if (options.has("-cmd") || operands.some((a) => a.startsWith("-"))) return undefined;
	if (operands.length === 2) return { title: "SQL", glyph: "sqlite", language: "sql", code: operands[1] };
	if (operands.length === 1 && heredoc !== undefined) return { title: "SQL", glyph: "sqlite", language: "sql", code: heredoc };
	return undefined;
}

const TRACEBACK = /^Traceback \(most recent call last\):/;
const NODE_ERROR = /^\w*Error\b/;

/**
 * A failed run's one entry, open: the exception line on its head row and the traceback or the stack
 * under it. Output that names no failure keeps the cell's default tail view instead.
 */
function failureOutline(lines: string[], failure: Failure): OutlineEntry[] | undefined {
	const traceback = failure === "traceback";
	const at = traceback ? lines.findLastIndex((l) => TRACEBACK.test(l)) : lines.findIndex((l) => NODE_ERROR.test(l));
	if (at === -1) return undefined;
	// Python names what it raised on the last row of the traceback that carries no indent.
	const head = traceback ? pythonException(lines, at) : at;
	return [{ key: "failure", head: lines[head], body: [...lines.keys()].slice(at), open: true }];
}

/** The row that names what Python raised: the last row of the traceback with no indent. */
function pythonException(lines: string[], from: number): number {
	for (let i = lines.length - 1; i >= from; i--) {
		if (lines[i].trim() && !/^\s/.test(lines[i])) return i;
	}
	return from;
}
