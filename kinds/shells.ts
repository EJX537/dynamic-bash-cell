/**
 * `bash -c 'script'`, `sh -lc 'script'`, `zsh -c 'script'`: a shell given its script inline. The
 * cell is the script's own kind, and its `$` rows show the script without the shell around it.
 *
 *    Git  status · log               0.1s      from `bash -lc 'git status && git log -3'`
 *
 * A script of no known kind stays a plain Bash cell, which already paints the nested script.
 */

import { splitCd } from "../cd.ts";
import type { CommandWords } from "../risk.ts";
import type { Detector } from "./types.ts";

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
/** A flag group that ends in `c`, so the next word is the script: `-c`, `-lc`, `-ec`. */
const SCRIPT_FLAG = /^-[a-z]*c$/;

export const DETECTORS: Detector[] = [(heads, filters, _theme, detect) => {
	// A filter after the shell rewrites the script's output, which the nested kind's hooks would misread.
	if (heads.length !== 1 || filters.length || !SHELLS.has(heads[0].name)) return undefined;
	const inline = inlineScript(heads[0]);
	if (inline === undefined) return undefined;
	const { cwd, rest: script } = splitCd(inline);
	const nested = detect(script);
	if (!nested) return undefined;
	return { ...nested, cwd: nested.cwd ?? cwd, script: nested.script ?? script };
}];

/** The script after the `-c` flag group, when only flags come before it and nothing after it. */
function inlineScript(command: CommandWords): string | undefined {
	const { args } = command;
	const at = args.findIndex((a) => !a.startsWith("-") || SCRIPT_FLAG.test(a));
	if (at === -1 || !SCRIPT_FLAG.test(args[at]) || args.length !== at + 2) return undefined;
	return args[at + 1];
}
