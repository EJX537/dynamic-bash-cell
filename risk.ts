/**
 * Risky-command detection for display. It flags a command; it never blocks one.
 *
 * A small shell lexer splits the command into simple commands, the way the shell would run
 * them: on `&&`, `||`, `;`, `|`, `&` and newlines, and inside `$(…)`, backticks, `bash -c`,
 * `eval` and `find -exec`. Quoted text and heredoc bodies are data, never commands. Wrappers
 * such as `sudo`, `env` and `xargs` are stripped, so `sudo rm -rf x` is judged as `rm -rf x`.
 * The rules themselves live in `risk.json`.
 */

export type Level = "red" | "amber";

/** One rule from `risk.json`. Every condition it states must hold for it to match. */
export interface Rule {
	level: Level;
	why: string;
	/** The program, by basename. A trailing `*` matches a prefix (`mkfs*`). */
	command: string | string[];
	/** Words that must follow in this order, such as `["reset"]` for `git reset`. */
	sub?: string[];
	/**
	 * Flags that must all be present. Each entry lists alternatives split by `|`: one letter
	 * matches inside any short cluster (`-rf`, `-r -f`), a longer name matches `--name`.
	 */
	flags?: string[];
	/** At least one word must match: exact, a `prefix=`, or a `/regex/flags`. */
	args?: string[];
	/** No word may match any of these, with the same forms as `args`. */
	unless?: string[];
	/** The command must read a pipe from one of these programs. */
	pipeFrom?: string[];
	/** No match when every operand (each word not starting with `-`) starts with one of these, such as `/tmp/`. */
	ignorePaths?: string[];
}

export interface RedirectRule {
	level: Level;
	why: string;
	/** Targets that start with one of these are never flagged. */
	ignore: string[];
}

export interface RiskConfig {
	rules: Rule[];
	/**
	 * `>` onto a file. `>>`, fd duplication such as `2>&1`, ignored targets, and a heredoc written to a
	 * file (`cat > f <<EOF`, which creates a file the way the write tool does) do not count.
	 */
	redirect?: RedirectRule;
}

/** A character range of the command, `[start, end)`. */
export interface Span {
	start: number;
	end: number;
}

export interface Hit extends Span {
	level: Level;
	why: string;
}

export interface Analysis {
	/** The worst level any rule matched, or undefined when none did. */
	level?: Level;
	/** Ranges to colour, in order. Text inside a nested script maps to its whole quoted word. */
	hits: Hit[];
	/** Quoted text at the top level, for syntax colouring. */
	quotes: Span[];
	/** Command separators, for syntax colouring. Only top-level ones (`nested: false`) are line-break points. */
	operators: Array<Span & { nested: boolean }>;
	/** What each word does, for syntax colouring: program, subcommand, flag, and so on. */
	syntax: Array<Span & { role: Role }>;
}

/** A word's part in its command, as the cell colours it. */
export type Role = "command" | "subcommand" | "keyword" | "flag" | "number" | "variable" | "comment" | "redirect";

type TokenKind = "word" | "op" | "redirect";

interface Token extends Span {
	kind: TokenKind;
	/** A word with its quotes and escapes removed; an operator or redirect as written. */
	text: string;
	/** Scripts found inside the word, `$(…)` and backticks, with where each starts in the source. */
	subs: Array<{ script: string; start: number }>;
	/** A redirect's target word. */
	target?: Token;
	/** A heredoc redirect's body, without its closing delimiter line. */
	body?: string;
}

interface Lexed {
	tokens: Token[];
	quotes: Span[];
	comments: Span[];
}

const OPERATORS = ["&&", "||", "|&", ";;", "|", ";", "&", "(", ")"];
const KEYWORDS = new Set(["!", "{", "}", "if", "then", "else", "elif", "fi", "do", "done", "while", "until", "time"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const MAX_DEPTH = 8;

function lex(src: string): Lexed {
	const tokens: Token[] = [];
	const quotes: Span[] = [];
	const comments: Span[] = [];
	const heredocs: Array<{ delimiter: string; strip: boolean; redirect: Token }> = [];
	let word: Token | undefined;
	let pendingRedirect: Token | undefined;
	let i = 0;

	const startWord = () => (word ??= { kind: "word", text: "", subs: [], start: i, end: i });
	const endWord = () => {
		if (!word) return;
		word.end = i;
		if (pendingRedirect) {
			pendingRedirect.target = word;
			pendingRedirect.end = word.end;
			if (pendingRedirect.text.startsWith("<<") && !pendingRedirect.text.startsWith("<<<")) {
				heredocs.push({ delimiter: word.text, strip: pendingRedirect.text === "<<-", redirect: pendingRedirect });
			}
			pendingRedirect = undefined;
		} else tokens.push(word);
		word = undefined;
	};
	const push = (kind: TokenKind, text: string) => {
		endWord();
		const token: Token = { kind, text, subs: [], start: i, end: i + text.length };
		if (kind === "redirect") pendingRedirect = token;
		tokens.push(token);
		i += text.length;
	};
	// From an opening `(` at `open`, the index just past its matching `)`, skipping quotes.
	const closeParen = (open: number) => {
		let depth = 0;
		for (let j = open; j < src.length; j++) {
			const c = src[j];
			if (c === "\\") j++;
			else if (c === "'") j = Math.max(j, src.indexOf("'", j + 1));
			else if (c === "(") depth++;
			else if (c === ")" && --depth === 0) return j + 1;
		}
		return src.length;
	};
	const skipHeredocs = () => {
		for (const { delimiter, strip, redirect } of heredocs.splice(0)) {
			const body: string[] = [];
			while (i < src.length) {
				const eol = src.indexOf("\n", i);
				const line = src.slice(i, eol === -1 ? src.length : eol);
				i = eol === -1 ? src.length : eol + 1;
				if ((strip ? line.trim() : line) === delimiter) break;
				body.push(strip ? line.replace(/^\t+/, "") : line);
			}
			redirect.body = body.join("\n");
		}
	};

	while (i < src.length) {
		const c = src[i];
		if (c === "\\" && src[i + 1] === "\n") {
			i += 2;
		} else if (c === "\n") {
			push("op", "\n");
			skipHeredocs();
		} else if (c === " " || c === "\t") {
			endWord();
			i++;
		} else if (c === "#" && !word) {
			const eol = src.indexOf("\n", i);
			const end = eol === -1 ? src.length : eol;
			comments.push({ start: i, end });
			i = end;
		} else if (c === "'") {
			startWord();
			const close = src.indexOf("'", i + 1);
			const end = close === -1 ? src.length : close;
			word!.text += src.slice(i + 1, end);
			quotes.push({ start: i, end: end + 1 });
			i = end + 1;
		} else if (c === '"') {
			startWord();
			const open = i++;
			while (i < src.length && src[i] !== '"') {
				if (src[i] === "\\" && i + 1 < src.length) {
					word!.text += src[i + 1];
					i += 2;
				} else if (src[i] === "$" && src[i + 1] === "(" && src[i + 2] !== "(") {
					const end = closeParen(i + 1);
					word!.subs.push({ script: src.slice(i + 2, end - 1), start: i + 2 });
					word!.text += src.slice(i, end);
					i = end;
				} else if (src[i] === "`") {
					const close = src.indexOf("`", i + 1);
					const end = close === -1 ? src.length : close;
					word!.subs.push({ script: src.slice(i + 1, end), start: i + 1 });
					i = end + 1;
				} else word!.text += src[i++];
			}
			i++;
			quotes.push({ start: open, end: Math.min(i, src.length) });
		} else if (c === "`") {
			startWord();
			const close = src.indexOf("`", i + 1);
			const end = close === -1 ? src.length : close;
			word!.subs.push({ script: src.slice(i + 1, end), start: i + 1 });
			word!.text += src.slice(i, end + 1);
			i = end + 1;
		} else if (c === "$" && src[i + 1] === "(") {
			startWord();
			const end = closeParen(i + 1);
			if (src[i + 2] !== "(") word!.subs.push({ script: src.slice(i + 2, end - 1), start: i + 2 });
			word!.text += src.slice(i, end);
			i = end;
		} else if (c === "\\") {
			startWord();
			word!.text += src[i + 1] ?? "";
			i += 2;
		} else {
			const redirect = /^(\d*)(<<<|<<-|<<|>>|>&|>\||&>>|&>|<&|<>|<|>)/.exec(src.slice(i));
			const fdOnly = !word || /^\d+$/.test(word.text);
			if (redirect && fdOnly && (redirect[1] === "" || !word)) {
				if (word) {
					i = word.start;
					word = undefined;
				}
				push("redirect", redirect[0]);
				// `2>&1` and `<&3`: the target is a file descriptor, not a word to look up.
				if (redirect[2].endsWith("&") && /^[\d-]/.test(src[i] ?? "")) {
					const fd = /^[\d-]+/.exec(src.slice(i))![0];
					pendingRedirect!.target = { kind: "word", text: `&${fd}`, subs: [], start: i, end: i + fd.length };
					pendingRedirect!.end = i + fd.length;
					pendingRedirect = undefined;
					i += fd.length;
				}
				continue;
			}
			const op = OPERATORS.find((o) => src.startsWith(o, i));
			if (op && !(op === "(" && word)) push("op", op);
			else {
				startWord();
				word!.text += c;
				i++;
			}
		}
	}
	endWord();
	return { tokens, quotes, comments };
}

interface SimpleCommand {
	words: Token[];
	redirects: Token[];
	pipedFrom?: string;
	/** The operator that ends the command, if any. */
	next?: string;
	/** Compound commands (`if`, `for`, `{ }`, `( )`, a function body) still open after this command. */
	depth: number;
	/** Where the command starts in the source, its opening keyword or `(` included. */
	start: number;
	/** Where it ends, a closing keyword or `)` included when it closes a compound command. */
	end: number;
}

/** Keywords that open a compound command at a command's start, and those that close one. */
const OPENERS = new Set(["if", "while", "until", "{", "for", "case", "select"]);
const CLOSERS = new Set(["fi", "done", "}", "esac"]);

function split(tokens: Token[]): SimpleCommand[] {
	const commands: SimpleCommand[] = [];
	// The compound commands open at this point, innermost last. Inside `case`, `)` ends a pattern.
	const open: string[] = [];
	let current: { words: Token[]; redirects: Token[]; pipedFrom?: string; start?: number } = { words: [], redirects: [] };
	let pipedFrom: string | undefined;
	let closed = false;
	const flush = (op?: Token, depth = open.length) => {
		const parts = [...current.words, ...current.redirects];
		if (parts.length) {
			const start = Math.min(current.start ?? Number.POSITIVE_INFINITY, ...parts.map((t) => t.start));
			commands.push({ words: current.words, redirects: current.redirects, pipedFrom: current.pipedFrom, next: op?.text, depth, start, end: Math.max(...parts.map((t) => t.end)) });
		} else if (closed && op && commands.length) {
			// `done | sort`: the operator after a closing keyword ends the compound command.
			commands[commands.length - 1].next = op.text;
		}
		closed = false;
		const name = current.words.length ? basename(stripWrappers(current.words)[0]?.text ?? "") : undefined;
		pipedFrom = op?.text === "|" || op?.text === "|&" ? name : undefined;
		current = { words: [], redirects: [], pipedFrom };
	};
	/** A closing keyword or `)`: the last command now ends there, at the outer depth. */
	const close = (token: Token) => {
		open.pop();
		const last = commands[commands.length - 1];
		if (last) {
			last.depth = open.length;
			last.end = token.end;
		}
		closed = true;
	};
	for (const [i, token] of tokens.entries()) {
		const atStart = !current.words.length;
		if (token.kind === "op" && token.text === "(" && open.at(-1) !== "case") {
			// `name()`: a function definition, whose body is the compound command after it.
			if (!atStart && tokens[i + 1]?.kind === "op" && tokens[i + 1].text === ")") {
				flush(token, open.length + 1);
				continue;
			}
			flush(token);
			open.push("(");
			current.start = token.start;
		} else if (token.kind === "op" && token.text === ")" && open.at(-1) !== "case") {
			// The `)` of `name ()` closes nothing.
			if (tokens[i - 1]?.kind === "op" && tokens[i - 1].text === "(") continue;
			// `name()` lexes as the word `name(`: a function definition, like `name ()`.
			if (current.words.length === 1 && !current.redirects.length && /^[\w.-]+\($/.test(current.words[0].text)) {
				flush(undefined, open.length + 1);
				commands[commands.length - 1].end = token.end;
				continue;
			}
			if (current.words.length || current.redirects.length) {
				open.pop();
				flush();
				commands[commands.length - 1].end = token.end;
				closed = true;
			} else close(token);
		} else if (token.kind === "op") flush(token);
		else if (token.kind === "redirect") current.redirects.push(token);
		else if (atStart && CLOSERS.has(token.text)) close(token);
		else if (atStart && OPENERS.has(token.text)) {
			open.push(token.text);
			current.start ??= token.start;
			// `for`, `case` and `select` stay words, so their own line reads as a command.
			if (!KEYWORDS.has(token.text)) current.words.push(token);
		} else if (atStart && KEYWORDS.has(token.text)) {
			current.start ??= token.start;
		} else current.words.push(token);
	}
	flush();
	return commands;
}

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const isAssignment = (text: string) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(text);

/** Options of each wrapper that consume the next word. */
const WRAPPERS: Record<string, Set<string>> = {
	sudo: new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U"]),
	doas: new Set(["-u", "-C"]),
	env: new Set(["-u", "-C", "-S"]),
	nohup: new Set(),
	nice: new Set(["-n"]),
	timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
	command: new Set(),
	exec: new Set(["-a"]),
	builtin: new Set(),
	stdbuf: new Set(["-i", "-o", "-e"]),
	caffeinate: new Set(["-t", "-w"]),
	xargs: new Set(["-n", "-P", "-L", "-I", "-d", "-E", "-s", "-a"]),
	time: new Set(["-f", "-o"]),
};

/** The words left once leading assignments and wrappers are removed. Wrapper names stay visible to rules through `wrappersOf`. */
function stripWrappers(words: Token[]): Token[] {
	let i = 0;
	while (i < words.length) {
		const text = words[i].text;
		if (isAssignment(text)) {
			i++;
			continue;
		}
		const takesValue = WRAPPERS[basename(text)];
		if (!takesValue) break;
		const name = basename(text);
		i++;
		while (i < words.length && words[i].text.startsWith("-") && words[i].text !== "--") {
			i += takesValue.has(words[i].text) ? 2 : 1;
		}
		if (words[i]?.text === "--") i++;
		if (name === "env") while (i < words.length && isAssignment(words[i].text)) i++;
		// `timeout 30 cmd`: the duration is positional.
		if (name === "timeout" && i < words.length) i++;
	}
	return words.slice(i);
}

function wrappersOf(words: Token[]): Token[] {
	const rest = stripWrappers(words);
	return words.slice(0, words.length - rest.length).filter((w) => WRAPPERS[basename(w.text)]);
}

function matchesWord(pattern: string, text: string): boolean {
	const regex = /^\/(.*)\/([a-z]*)$/s.exec(pattern);
	if (regex) return new RegExp(regex[1], regex[2]).test(text);
	if (pattern.endsWith("=")) return text.startsWith(pattern);
	return text === pattern;
}

function matchesCommand(rule: Rule, name: string): boolean {
	const names = Array.isArray(rule.command) ? rule.command : [rule.command];
	return names.some((n) => (n.endsWith("*") ? name.startsWith(n.slice(0, -1)) : name === n));
}

function flagWords(alternatives: string, args: Token[]): Token[] {
	const found: Token[] = [];
	for (const alt of alternatives.split("|")) {
		for (const arg of args) {
			const t = arg.text;
			if (alt.length === 1 ? /^-[A-Za-z]+$/.test(t) && t.includes(alt) : t === `--${alt}` || t.startsWith(`--${alt}=`)) {
				found.push(arg);
			}
		}
	}
	return found;
}

/** The words that satisfy `rule` for this command, or undefined when it does not match. */
function matchRule(rule: Rule, name: Token, args: Token[], pipedFrom: string | undefined, cwd: string | undefined): Token[] | undefined {
	if (!matchesCommand(rule, basename(name.text))) return undefined;
	if (rule.pipeFrom && !(pipedFrom && rule.pipeFrom.includes(pipedFrom))) return undefined;
	if (rule.unless?.some((p) => args.some((a) => matchesWord(p, a.text)))) return undefined;
	if (rule.ignorePaths) {
		// A relative operand lives under the directory an earlier `cd` in the script moved to.
		const resolve = (path: string) => (cwd && !/^[/$~]/.test(path) ? `${cwd.replace(/\/?$/, "/")}${path}` : path);
		const operands = args.filter((a) => !a.text.startsWith("-")).map((a) => resolve(a.text));
		const inside = (path: string) => !path.split("/").includes("..") && rule.ignorePaths!.some((p) => path.startsWith(p));
		if (operands.length && operands.every(inside)) return undefined;
	}
	const marked: Token[] = [name];
	if (rule.sub) {
		let from = 0;
		for (const want of rule.sub) {
			const at = args.findIndex((a, k) => k >= from && a.text === want);
			if (at === -1) return undefined;
			marked.push(args[at]);
			from = at + 1;
		}
	}
	for (const entry of rule.flags ?? []) {
		const found = flagWords(entry, args);
		if (!found.length) return undefined;
		marked.push(...found);
	}
	if (rule.args) {
		const found = args.filter((a) => rule.args!.some((p) => matchesWord(p, a.text)));
		if (!found.length) return undefined;
		marked.push(...found);
	}
	return marked;
}

/** ssh options that take a value, so the host is the first word after them. */
const SSH_VALUE_OPTIONS = new Set(["-b", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J", "-L", "-l", "-m", "-O", "-o", "-p", "-Q", "-R", "-S", "-W", "-w"]);

interface Nested {
	script: string;
	/** The word the script came from. A hit maps onto it when the script has no exact offset. */
	from: Token;
	/** Where the script starts in the source, when it is one quoted word whose text maps 1:1. */
	start?: number;
}

/** The start of a word's body when the word is exactly one quoted string without escapes. */
function quotedBody(src: string, word: Token): number | undefined {
	const raw = src.slice(word.start, word.end);
	const q = raw[0];
	if ((q !== "'" && q !== '"') || raw.length < 2 || !raw.endsWith(q)) return undefined;
	return raw.slice(1, -1) === word.text ? word.start + 1 : undefined;
}

/** Scripts a command runs indirectly: `bash -c`, `eval`, `ssh host '…'` and `find -exec`. */
function nestedScripts(words: Token[], src: string): Nested[] {
	const nested: Nested[] = [];
	const name = basename(words[0]?.text ?? "");
	const args = words.slice(1);
	const whole = (parts: Token[]): Nested => ({
		script: parts.map((a) => a.text).join(" "),
		from: parts[0],
		start: parts.length === 1 ? quotedBody(src, parts[0]) : undefined,
	});
	if (SHELLS.has(name)) {
		const c = args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a.text));
		if (c !== -1 && args[c + 1]) nested.push(whole([args[c + 1]]));
	}
	if (name === "eval" && args.length) nested.push(whole(args));
	if (name === "ssh") {
		let k = 0;
		while (k < args.length && args[k].text.startsWith("-")) k += SSH_VALUE_OPTIONS.has(args[k].text) ? 2 : 1;
		const remote = args.slice(k + 1);
		if (remote.length) nested.push(whole(remote));
	}
	if (name === "find") {
		for (let k = 0; k < args.length; k++) {
			if (args[k].text !== "-exec" && args[k].text !== "-execdir" && args[k].text !== "-ok") continue;
			const end = args.findIndex((a, j) => j > k && (a.text === ";" || a.text === "+"));
			const body = args.slice(k + 1, end === -1 ? undefined : end);
			if (body.length) nested.push({ script: body.map((a) => a.text).join(" "), from: body[0] });
		}
	}
	return nested;
}

/** Programs whose first operand names a subcommand (`git status`, `npm run`). */
const SUBCOMMANDS = new Set([
	"git", "gh", "npm", "pnpm", "yarn", "bun", "deno", "npx", "cargo", "rustup", "go", "docker", "podman", "kubectl", "helm",
	"brew", "apt", "apt-get", "dnf", "pacman", "nix", "pip", "pip3", "uv", "poetry", "systemctl", "journalctl", "launchctl",
	"rex", "tmux", "terraform", "make", "just", "gcloud", "aws", "az", "pi",
]);
/** Options before the subcommand that take the next word as their value (`git -C dir status`). */
const PRE_SUBCOMMAND_VALUES: Record<string, Set<string>> = {
	git: new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]),
	gh: new Set(["-R", "--repo"]),
	docker: new Set(["-H", "--host", "--context", "-c", "--config", "-l", "--log-level"]),
	kubectl: new Set(["-n", "--namespace", "--context", "--kubeconfig", "-s", "--server"]),
	npm: new Set(["--prefix", "-w", "--workspace"]),
	pnpm: new Set(["-C", "--dir", "--filter", "-F"]),
	yarn: new Set(["--cwd"]),
	cargo: new Set(["-C", "--config", "-Z"]),
	make: new Set(["-C", "-f", "-j"]),
	just: new Set(["-f", "--justfile", "-d", "--working-directory"]),
	tmux: new Set(["-L", "-S", "-f"]),
	rex: new Set(["-b", "-s", "-w", "-S", "-C", "--block", "--session", "--window", "--server", "--client"]),
	systemctl: new Set(["-H", "--host", "-M"]),
};

/** Shell words that open or close a construct, coloured as keywords where a command would start. */
const SYNTAX_KEYWORDS = new Set([...KEYWORDS, "for", "in", "case", "esac", "select", "function", "return", "export", "local", "readonly"]);
/** `$NAME`, `${…}` and the special parameters. */
const VARIABLE = /\$(?:\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*|[0-9@#?$!*-])/g;

/** The roles of one script's words, in the script's own offsets. */
function syntaxOf(src: string, lexed: Lexed): Array<Span & { role: Role }> {
	const out: Array<Span & { role: Role }> = [];
	const add = (start: number, end: number, role: Role) => end > start && out.push({ start, end, role });
	for (const c of lexed.comments) add(c.start, c.end, "comment");
	for (const t of lexed.tokens) if (t.kind === "redirect") add(t.start, t.target && !t.target.text.startsWith("&") ? t.target.start : t.end, "redirect");
	// Variables inside single quotes are literal text.
	const literal = lexed.quotes.filter((q) => src[q.start] === "'");
	for (const m of src.matchAll(VARIABLE)) {
		const at = m.index!;
		if (!literal.some((q) => at > q.start && at < q.end) && !lexed.comments.some((c) => at >= c.start && at < c.end)) add(at, at + m[0].length, "variable");
	}
	let atStart = true;
	for (const t of lexed.tokens) {
		if (t.kind === "op") atStart = true;
		else if (t.kind === "word" && atStart && SYNTAX_KEYWORDS.has(t.text)) add(t.start, t.end, "keyword");
		else if (t.kind === "word") atStart = false;
	}
	for (const command of split(lexed.tokens)) {
		const words = command.words;
		const rest = stripWrappers(words);
		const lead = words.slice(0, words.length - rest.length);
		for (const w of lead) {
			if (isAssignment(w.text)) add(w.start, w.start + w.text.indexOf("="), "variable");
			else if (WRAPPERS[basename(w.text)]) add(w.start, w.end, "keyword");
			else if (w.text.startsWith("-")) add(w.start, w.end, "flag");
		}
		const [name, ...args] = rest;
		if (!name) continue;
		if (SYNTAX_KEYWORDS.has(name.text) && name.text !== "export" && name.text !== "local" && name.text !== "readonly") continue;
		add(name.start, name.end, SYNTAX_KEYWORDS.has(name.text) ? "keyword" : "command");
		let sub = SUBCOMMANDS.has(basename(name.text));
		const values = PRE_SUBCOMMAND_VALUES[basename(name.text)];
		let skip = false;
		for (const a of args) {
			const raw = src.slice(a.start, a.end);
			if (skip) {
				skip = false;
				continue;
			}
			if (/^--?[A-Za-z0-9]/.test(raw)) {
				if (sub && values?.has(raw)) skip = true;
				const eq = raw.indexOf("=");
				add(a.start, eq === -1 ? a.end : a.start + eq, "flag");
			} else if (sub) {
				add(a.start, a.end, "subcommand");
				sub = false;
			} else if (/^-?\d+(\.\d+)?[smhdkKMG%]?$/.test(raw)) add(a.start, a.end, "number");
		}
	}
	return out;
}

interface Out {
	syntax: Array<Span & { role: Role }>;
	hits: Hit[];
	quotes: Span[];
	operators: Array<Span & { nested: boolean }>;
	/** Quoted words read as scripts. Their quotes are not coloured as strings, so the code inside is. */
	scripts: Span[];
}

/** Where a script's spans land in the top-level command: shifted by `base`, or all onto `whole`. */
type Placement = { base: number } | { whole: Span };

function analyzeScript(src: string, config: RiskConfig, depth: number, out: Out, at: Placement): void {
	const lexed = lex(src);
	const place = (span: Span): Span => ("base" in at ? { start: span.start + at.base, end: span.end + at.base } : at.whole);
	const hit = (span: Span, level: Level, why: string) => out.hits.push({ ...place(span), level, why });
	if ("base" in at) {
		for (const q of lexed.quotes) out.quotes.push(place(q));
		for (const t of lexed.tokens) if (t.kind === "op" && t.text !== "\n") out.operators.push({ ...place(t), nested: depth > 0 });
		for (const r of syntaxOf(src, lexed)) out.syntax.push({ ...place(r), role: r.role });
	}
	if (depth > MAX_DEPTH) return;
	const nestedInto = (script: string, from: Token, start: number | undefined) => {
		const child: Placement = "base" in at && start !== undefined ? { base: at.base + start } : { whole: place(from) };
		if ("base" in child && quotedBody(src, from) === start) out.scripts.push(place(from));
		analyzeScript(script, config, depth + 1, out, child);
	};

	for (const token of lexed.tokens) for (const sub of token.subs) nestedInto(sub.script, token, sub.start);
	for (const token of lexed.tokens) if (token.target) for (const sub of token.target.subs) nestedInto(sub.script, token, sub.start);

	let cwd: string | undefined;
	for (const command of split(lexed.tokens)) {
		const words = stripWrappers(command.words);
		if (words[0]?.text === "cd") {
			const target = words[1]?.text;
			cwd = target && target.startsWith("/") ? target : undefined;
			continue;
		}
		const candidates: Token[][] = [];
		// A wrapper is judged with what it runs as its arguments (`xargs rm`, `sudo …`), and the
		// wrapped program is judged on its own as well.
		for (const wrapper of wrappersOf(command.words)) candidates.push([wrapper, ...words]);
		if (words.length) candidates.push(words);
		for (const [name, ...args] of candidates) {
			for (const rule of config.rules) {
				const marked = matchRule(rule, name, args, command.pipedFrom, cwd);
				if (marked) for (const w of marked) hit(w, rule.level, rule.why);
			}
		}
		for (const { script, from, start } of nestedScripts(words, src)) nestedInto(script, from, start);

		const redirect = config.redirect;
		if (!redirect) continue;
		if (command.redirects.some((r) => r.text.startsWith("<<") && !r.text.startsWith("<<<"))) continue;
		for (const r of command.redirects) {
			const target = r.target?.text ?? "";
			if (!/^\d*(>|>\||&>)$/.test(r.text) || target.startsWith("&")) continue;
			if (redirect.ignore.some((prefix) => target.startsWith(prefix))) continue;
			hit(r, redirect.level, redirect.why);
		}
	}
}

/** One top-level simple command: the program's basename and its arguments, wrappers removed. */
export interface CommandWords {
	name: string;
	args: string[];
	/** Each argument as written in the source, quotes and escapes kept: `"the"` where `args` has `the`. */
	written: string[];
	/** The operator that ends it (`&&`, `|`, `\n`, …), if any. */
	next?: string;
	/** The body of its heredoc (`<<TAG`), which the shell feeds it as stdin. */
	heredoc?: string;
	/** Compound commands (`if`, `for`, `{ }`, `( )`, a function body) still open after this command. */
	depth: number;
	/** Its source range, an opening keyword or `(` and a closing keyword or `)` included. */
	start: number;
	end: number;
}

/** The top-level simple commands of `src` in order. Scripts inside `$(…)` or quotes are not split out. */
export function commandsOf(src: string): CommandWords[] {
	const out: CommandWords[] = [];
	for (const command of split(lex(src).tokens)) {
		const words = stripWrappers(command.words);
		if (!words.length) continue;
		const heredoc = command.redirects.find((r) => r.body !== undefined)?.body;
		const args = words.slice(1);
		out.push({ name: basename(words[0].text), args: args.map((w) => w.text), written: args.map((w) => src.slice(w.start, w.end)), next: command.next, depth: command.depth, start: command.start, end: command.end, ...(heredoc === undefined ? {} : { heredoc }) });
	}
	return out;
}

/** Flags the risky parts of `command` by the rules in `config`. */
export function analyze(command: string, config: RiskConfig): Analysis {
	const out: Out = { syntax: [], hits: [], quotes: [], operators: [], scripts: [] };
	analyzeScript(command, config, 0, out, { base: 0 });
	const isScript = (q: Span) => out.scripts.some((s) => s.start === q.start && s.end === q.end);
	// A script's own quote marks are drawn dim, like operators, so its code reads as code.
	for (const s of out.scripts) out.operators.push({ start: s.start, end: s.start + 1, nested: true }, { start: s.end - 1, end: s.end, nested: true });
	const hits = out.hits.sort((a, b) => a.start - b.start || b.end - a.end);
	const level = hits.some((h) => h.level === "red") ? "red" : hits.length ? "amber" : undefined;
	return { level, hits, quotes: out.quotes.filter((q) => !isScript(q)), operators: out.operators.sort((a, b) => a.start - b.start), syntax: out.syntax };
}
