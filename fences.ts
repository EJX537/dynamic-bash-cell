/**
 * What a fence runs, and in which shell. A tagged shell fence runs all its code, except that a prompt
 * transcript runs only its commands: the lines after a `$ `, `% ` or `❯ ` prompt, with the prompt and
 * any `> ` continuation marks removed. An untagged fence runs only as a script of commands.
 *
 * The decision is a hybrid of checks, each cheap and each catching what the others miss:
 *
 *   text     the top-level commands come from the bash lexer in `risk.ts`, so heredoc bodies and
 *            quoted lines are never read as commands. An unquoted English stop word (`the`, `is`)
 *            as an argument marks prose: `make sure the server is running` names a real program.
 *   PATH     each command must be a builtin, a function the fence defines, or an executable on the
 *            `PATH` of the login shell that will run it. Names match case-exactly, so `Find the bug`
 *            does not resolve to `find` on a case-insensitive file system.
 *   parser   the shell that will run the code parses it with `-n` and must accept it, so TypeScript,
 *            placeholders such as `<repo-url>` and half-pasted snippets never get a run action.
 *            An untagged fence must also parse as bash, the dialect agents write it in.
 *
 * A transcript tag with no prompt this module knows is judged like an untagged fence, so its output
 * lines never run as commands. Any other fence is a transcript only when it opens with a prompt.
 */

import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";

import { commandsOf } from "./risk.ts";

/** Languages whose fences show a prompt transcript wherever its prompts are. */
const TRANSCRIPTS = new Set(["console", "shell-session", "terminal"]);

/**
 * Fence languages that run, and the shell for each; the tags without a shell use the login shell.
 * The empty key is an untagged fence.
 */
const SHELLS: Record<string, string | undefined> = {
	"": undefined,
	sh: undefined,
	shell: undefined,
	"shell-session": undefined,
	console: undefined,
	terminal: undefined,
	zsh: "zsh",
	bash: "bash",
	fish: "fish",
};

/** Shell builtins and keywords a command may be named. The lexer drops `if`, `then` and the like itself. */
const BUILTINS = new Set([
	".", ":", "[", "[[", "alias", "bg", "bind", "break", "builtin", "case", "cd", "command", "compgen", "complete",
	"continue", "coproc", "declare", "dirs", "disown", "echo", "enable", "esac", "eval", "exec", "exit", "export",
	"false", "fc", "fg", "for", "function", "getopts", "hash", "help", "history", "jobs", "kill", "let", "local",
	"logout", "mapfile", "popd", "printf", "pushd", "pwd", "read", "readarray", "readonly", "return", "select", "set",
	"shift", "shopt", "source", "suspend", "test", "times", "trap", "true", "type", "typeset", "ulimit", "umask",
	"unalias", "unset", "wait",
]);

/**
 * English words that are almost never a bare argument to a command, but fill every sentence. `a`, `in`
 * and `on` are left out: `[ "$x" = a ]`, `for f in` and `tmux set -g mouse on` use them.
 */
const STOP_WORDS = new Set(["the", "an", "is", "are", "was", "were", "be", "to", "into", "and", "it", "its", "your", "you", "this", "that", "from", "with", "should", "will", "can", "sure", "please"]);

/** The host part of a prompt: `user@host:~/dir` or `[user@host dir]`. */
const PROMPT_HOST = String.raw`(?:\[[^\]\n]*\]|[\w.-]+@[\w.-]+(?::[^\s$%#]*)?)`;
/**
 * A prompt at the start of a transcript line, after an optional `(venv) `: `$ `, `% ` or `❯ `, which
 * a starship-style `~/dir ❯ ` may lead, or a host part and then `$`, `%` or root's `#`. A bare `# `
 * is a comment, never a prompt.
 */
const PROMPT = new RegExp(String.raw`^(?:\([\w.-]+\)\s+)?(?:${PROMPT_HOST}\s?[$%#]|(?:[~/][\w./-]*\s+)?[$%❯]) +(?=\S)`);

/** Answers whether `word` names an executable file: a path when it holds `/`, else a file on `PATH`. */
export type ExecutableLookup = (word: string) => boolean;
/** Answers whether `shell` parses `code` without running it. */
export type SyntaxCheck = (code: string, shell: string) => boolean;

/** The probes `fenceCommands` asks, so a test can stand in for the file system and the shells. */
export interface FenceChecks {
	executable: ExecutableLookup;
	parses: SyntaxCheck;
	/** The shell an untagged or `sh` fence runs in. Defaults to `$SHELL`. */
	loginShell: string;
}

/** A fence's language tag, lowercased and without extra words such as `title="x"`. */
export function fenceKey(lang: string): string {
	return lang.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
}

/** The shell for a fence language, or undefined when the language doesn't run. */
export function shellFor(lang: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
	const key = fenceKey(lang);
	if (!(key in SHELLS)) return undefined;
	return SHELLS[key] ?? loginShellOf(env);
}

const loginShellOf = (env: NodeJS.ProcessEnv) => env.SHELL ?? "/bin/sh";

/**
 * The commands a fence runs, or undefined when it holds none worth running. A tagged fence runs all
 * its code, or its transcript's commands; an untagged fence runs only when every check passes.
 */
export function fenceCommands(code: string, lang: string, checks: Partial<FenceChecks> = {}): string | undefined {
	if (code.trim() === "") return undefined;
	const key = fenceKey(lang);
	if (!(key in SHELLS)) return undefined;
	const { executable = sharedLookup(), parses = shellParses, loginShell = loginShellOf(process.env) } = checks;
	const shell = SHELLS[key] ?? loginShell;
	// Only the real probes' answers are kept; a test's stand-ins decide afresh.
	const cacheable = checks.executable === undefined && checks.parses === undefined;
	const cacheKey = `${key}\0${shell}\0${generation}\0${code}`;
	if (cacheable && decided.has(cacheKey)) return remember(cacheKey, decided.get(cacheKey));
	const transcript = TRANSCRIPTS.has(key);
	const commands = transcriptCommands(code, transcript) ?? code;
	let runs: string | undefined;
	if (key !== "" && !(transcript && commands === code)) runs = parses(commands, shell) ? commands : undefined;
	else if (looksLikeCommands(commands, executable)) {
		const shells = shell === "bash" ? ["bash"] : ["bash", shell];
		runs = shells.every((s) => parses(commands, s)) ? commands : undefined;
	}
	return cacheable ? remember(cacheKey, runs) : runs;
}

/**
 * Decisions per tag, shell, search path and code. The menu asks on every right-click and on
 * `.`, and the first answer costs a shell spawn, so each is kept. The least recently used answer goes first.
 */
const decided = new Map<string, string | undefined>();
const DECIDED_MAX = 512;
/** Bumped when the search path changes, so a decision made against the old one is not reused. */
let generation = 0;

function remember(key: string, runs: string | undefined): string | undefined {
	decided.delete(key);
	if (decided.size >= DECIDED_MAX) decided.delete(decided.keys().next().value as string);
	decided.set(key, runs);
	return runs;
}

/**
 * A transcript's commands, or undefined when `code` is not one. A terminal tag may put its prompts
 * anywhere. Any other fence is a transcript only when it opens with a prompt, so a prompt-like line
 * inside a script's heredoc or string stays data.
 */
function transcriptCommands(code: string, anywhere: boolean): string | undefined {
	const lines = code.split("\n");
	if (!anywhere && !PROMPT.test(lines.find((line) => line.trim() !== "") ?? "")) return undefined;
	const commands: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const prompt = PROMPT.exec(lines[i]);
		if (!prompt) continue;
		let command = lines[i].slice(prompt[0].length).trimEnd();
		// A command continued with `\` goes on over the next lines, which a shell prompts with `> `.
		while (command.endsWith("\\") && i + 1 < lines.length) command += "\n" + lines[++i].replace(/^> ?/, "").trimEnd();
		commands.push(command);
	}
	return commands.length > 0 ? commands.join("\n") : undefined;
}

/** Whether every top-level command of `code` names something that runs, and none reads as prose. */
function looksLikeCommands(code: string, executable: ExecutableLookup): boolean {
	const commands = commandsOf(code);
	if (commands.length === 0) return false;
	const defined = new Set<string>();
	for (const c of commands) {
		if (c.name.endsWith("(") && c.name.length > 1) defined.add(c.name.slice(0, -1));
		else if (c.name === "function" && c.args[0]) defined.add(c.args[0].replace(/\(\)?$/, ""));
	}
	return commands.every((c) => {
		const runs = BUILTINS.has(c.name) || c.name.endsWith("(") || defined.has(c.name) || executable(c.name);
		// A quoted argument is data the author chose, such as `grep -w "the"`, never a sign of prose.
		const prose = c.args.some((arg, i) => arg === c.written[i] && STOP_WORDS.has(arg.replace(/[.,?!:;]+$/, "").toLowerCase()));
		return runs && !prose;
	});
}

/**
 * An `ExecutableLookup` over `path`, answering each word once. A bare word must match a directory
 * entry exactly, so the case of a name counts even where the file system ignores it.
 */
export function executableLookup(path: string | undefined = process.env.PATH): ExecutableLookup {
	const dirs = (path ?? "").split(delimiter).filter(Boolean);
	const listings = new Map<string, Set<string>>();
	const listing = (dir: string) => {
		let names = listings.get(dir);
		if (!names) {
			try {
				names = new Set(readdirSync(dir));
			} catch {
				names = new Set();
			}
			listings.set(dir, names);
		}
		return names;
	};
	const answers = new Map<string, boolean>();
	return (word) => {
		const known = answers.get(word);
		if (known !== undefined) return known;
		const found = word.includes("/") ? isExecutable(word) : dirs.some((dir) => listing(dir).has(word) && isExecutable(join(dir, word)));
		answers.set(word, found);
		return found;
	};
}

let shared: ExecutableLookup | undefined;
let searchPath: string | undefined;

/** The process-wide lookup, over the login shell's `PATH` once `useSearchPath` has it, else pi's own. */
function sharedLookup(): ExecutableLookup {
	return (shared ??= executableLookup(searchPath ?? process.env.PATH));
}

/** Answer later lookups from `path`: the `PATH` the shell that runs a fence actually has. */
export function useSearchPath(path: string): void {
	if (path === searchPath) return;
	searchPath = path;
	shared = undefined;
	generation++;
}

/** Markers around the printed `PATH`, so a profile that prints a banner cannot corrupt it. */
const PATH_START = "__pi_path_start__";
const PATH_END = "__pi_path_end__";

/**
 * The `PATH` a login `shell` ends up with in `env`, which its profile may extend past pi's own.
 * Resolves undefined when the shell fails or takes longer than `timeoutMs`.
 */
export function loginSearchPath(shell: string, env: NodeJS.ProcessEnv, timeoutMs = 3000): Promise<string | undefined> {
	return new Promise((resolve) => {
		const child = spawn(shell, ["-l", "-c", `printf '%s%s%s' ${PATH_START} "$PATH" ${PATH_END}`], { env, stdio: ["ignore", "pipe", "ignore"], timeout: timeoutMs });
		let out = "";
		child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf-8")));
		child.on("error", () => resolve(undefined));
		child.on("close", (code) => {
			const from = out.lastIndexOf(PATH_START);
			const to = out.indexOf(PATH_END, from);
			resolve(code === 0 && from !== -1 && to > from + PATH_START.length ? out.slice(from + PATH_START.length, to) : undefined);
		});
	});
}

/**
 * Whether `shell -n` accepts `code`. A shell that cannot start, or hangs past the timeout, cannot
 * judge the code, so it is let through: the run itself reports the failure.
 */
function shellParses(code: string, shell: string): boolean {
	// zsh -n exits 1 after a `! cmd` with no error, so the verdict is whether the shell wrote one.
	const result = spawnSync(shell, ["-n", "-c", code], { stdio: ["ignore", "ignore", "pipe"], timeout: 1000, encoding: "utf-8" });
	return result.error !== undefined || result.signal !== null || result.status === 0 || result.stderr.trim() === "";
}

function isExecutable(file: string): boolean {
	try {
		if (!statSync(file).isFile()) return false;
		accessSync(file, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}
