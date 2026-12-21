/**
 * What a command kind is: the contract the bash cell draws against, the theme a kind paints with,
 * and the helpers every detector shares.
 *
 * A kind replaces the plain Bash cell's title, glyph, output colours and header text. Every hook
 * is optional, so a kind says only what it knows.
 */

import type { CommandWords } from "../risk.ts";

/** The theme methods a kind paints with, so tests can pass a plain stand-in. */
export interface KindTheme {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

export interface CommandKind {
	/** The `tool-glyph` key for the header icon. */
	glyph: string;
	title: string;
	/** Painted text after the title, such as the host or the subcommands. */
	detail?: string;
	/** A directory the command runs in, from `git -C` or a remote `cd dir &&`. */
	cwd?: string;
	/** For ssh: the remote script, shown on the `$` row instead of the whole command. */
	script?: string;
	/** Colours output lines that are already split, in order. */
	styleOutput?(lines: string[], theme: KindTheme, base: string): string[];
	/** Header text for a finished command with output, such as `12 matches · 3 files`. Also called for a failure, where its text sits before `✘ exit N`. */
	summary?(output: string): string | undefined;
	/** An exit code that means "nothing to report" rather than a failure. The cell shows the state as success with `label` on the header. */
	emptyExit?: { code: number; label: string };
	/** The output lines the collapsed cell keeps: indices into the split output, in order, with a dim `⋮ N lines` row where lines are skipped. An empty array shows no output, and `undefined` keeps the default tail view. `ctrl+o` shows everything. */
	focus?(lines: string[]): number[] | undefined;
	/** Lines the collapsed view drops silently, with no skip marker and no count, such as `ls`'s `total` row and `.`/`..`. */
	noise?(line: string): boolean;
	/** The output's sub-entries for the collapsed view. Undefined keeps the default view. */
	outline?(lines: string[], theme: KindTheme): OutlineEntry[] | undefined;
	/** The language pi's `highlightCode` paints the `$` rows with, instead of the bash painter. The risk analyzer still judges the whole command. */
	scriptLanguage?: string;
	/** Milliseconds the command is expected to take, so the running header shows the time left. */
	waitMs?: number;
}

/** One sub-entry of a kind's outline: a head row that opens to the output lines it names. */
export interface OutlineEntry {
	/** Identity of the entry in the cell's open set; unique within the outline. */
	key: string;
	/** The row the entry shows closed, styled by the kind and cut to the width by the cell. */
	head: string;
	/** Indices into the split output lines that the entry opens to, in order. */
	body: number[];
	/** Open until the reader clicks it. A click closes it, and it stays closed. */
	open?: boolean;
}

/** The kind of a command that runs elsewhere, such as an ssh remote script. */
export type KindLookup = (command: string) => CommandKind | undefined;

/**
 * Recognises one kind. `heads` are the command's head commands, and every one of them has the same
 * name; `filters` are the programs those heads pipe into. `detect` looks up the kind of a command
 * run elsewhere. Returns `undefined` when the command is not this kind.
 */
export type Detector = (heads: CommandWords[], filters: string[], theme: KindTheme, detect: KindLookup) => CommandKind | undefined;

/** Splits leading options from the rest. Options in `takesValue` consume the next word unless written `--opt=value`. */
export function skipOptions(args: string[], takesValue: Set<string>): { options: Map<string, string | true>; rest: string[] } {
	const options = new Map<string, string | true>();
	let i = 0;
	while (i < args.length && args[i].startsWith("-") && args[i] !== "-") {
		const word = args[i++];
		if (word === "--") break;
		const eq = word.indexOf("=");
		if (word.startsWith("--") && eq !== -1) options.set(word.slice(0, eq), word.slice(eq + 1));
		else if (takesValue.has(word)) options.set(word, args[i++] ?? "");
		else options.set(word, true);
	}
	return { options, rest: args.slice(i) };
}

/** `words` without repeats, in first-seen order. */
export const unique = (words: string[]) => [...new Set(words)];
