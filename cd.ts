/**
 * A leading `cd dir && …`, `cd dir; …` or `cd dir` on a line of its own, which the cell shows as `in dir` rather than as a command.
 * The bash cell, the ssh kind and the inline-shell kind all split it the same way.
 */

/** `cd`, a directory (quoted, or with `\ ` escapes), then `&&`, `;` or a newline. */
const LEADING_CD = /^\s*cd[ \t]+("[^"]+"|'[^']+'|(?:\\.|[^\s;&|\\])+)[ \t]*(?:&&|;|\n)\s*/;

/** The directory of a leading `cd`, and the command after it; `rest` is the whole command when there is none. */
export function splitCd(command: string): { cwd?: string; rest: string } {
	const m = LEADING_CD.exec(command);
	// A `cd` with nothing after it is the whole command, not a label.
	if (!m || m[0].length === command.length) return { rest: command };
	const word = m[1];
	const cwd = /^["']/.test(word) ? word.slice(1, -1) : word.replace(/\\(.)/g, "$1");
	return { cwd, rest: command.slice(m[0].length) };
}
