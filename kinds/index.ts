/**
 * Command kinds the bash cell draws in their own way, and the order the detectors run in.
 *
 *    SSH  pi4:/srv                     1.2s      the remote script on the `$` row
 *    Git  add · commit · push          0.9s      diff, status and log output coloured
 *    Search  "TODO" in src   12 matches · 3 files  paths and matches coloured
 *
 * A kind applies when the whole command is that program: one command (ssh), or a chain of them
 * joined by `&&`/`;` (git, gh), each optionally piped into filters such as `head` or `wc`
 * (git, gh, search). Anything else stays a plain Bash cell. A wrong kind is worse than none, so
 * one unusual word is enough to fall back.
 *
 * Each group of kinds lives in its own file and exports its detectors. The first detector that
 * answers wins, so a group listed earlier takes a shape a later group would also accept. Adding a
 * kind means adding it to its group, never editing this file.
 */

import { commandsOf, type CommandWords } from "../risk.ts";
import { DETECTORS as CHECKS } from "./checks.ts";
import { DETECTORS as FILES } from "./files.ts";
import { DETECTORS as GIT } from "./git.ts";
import { DETECTORS as OPS } from "./ops.ts";
import { DETECTORS as SEARCH } from "./search.ts";
import { DETECTORS as SHELLS } from "./shells.ts";
import { DETECTORS as SSH } from "./ssh.ts";
import type { CommandKind, Detector, KindTheme } from "./types.ts";

/** Programs that only filter or page another command's output. */
const FILTERS = new Set(["head", "tail", "wc", "sort", "uniq", "cut", "tr", "column", "less", "more", "cat", "jq", "grep", "rg", "sed", "awk", "nl", "fold", "tee"]);

/**
 * Commands an agent puts between the real ones to label or pace the output: `echo ---`,
 * `echo "rc=$?"`, `sleep 5`. They are left out when finding the kind, and a kind found around them
 * loses the hooks that read the output, since the labels are mixed into it.
 */
const ASIDES = new Set(["echo", "printf", "sleep", "true", ":"]);
/** The hooks that read the output's lines as the program printed them. */
const READS_OUTPUT = ["summary", "emptyExit", "focus", "outline"] as const;

/** Programs a chain may mix and still be one kind: `rg` and `grep` are both a search. */
const FAMILIES: Record<string, string> = { grep: "rg", egrep: "rg", fgrep: "rg" };
const familyOf = (name: string) => FAMILIES[name] ?? name;

/** Every group of detectors, in the order they are tried. */
const DETECTORS: Detector[] = [...SSH, ...SHELLS, ...GIT, ...SEARCH, ...FILES, ...CHECKS, ...OPS];

/** The command's kind, or undefined for a plain Bash cell. `command` has its leading `cd dir &&` removed. */
export function commandKind(command: string, theme: KindTheme): CommandKind | undefined {
	const commands = commandsOf(command);
	const heads: CommandWords[] = [];
	const filters: string[] = [];
	for (const [i, c] of commands.entries()) {
		const prev = commands[i - 1];
		if (prev && (prev.next === "|" || prev.next === "|&")) {
			if (!FILTERS.has(c.name)) return undefined;
			filters.push(c.name);
		} else {
			if (prev && prev.next !== "&&" && prev.next !== ";" && prev.next !== "\n") return undefined;
			heads.push(c);
		}
	}
	// An aside with a pipe after it, such as `echo x | jq`, feeds a program, so it is no aside.
	const asides = heads.filter((h) => ASIDES.has(h.name) && h.next !== "|" && h.next !== "|&");
	const real = asides.length > 0 && asides.length < heads.length ? heads.filter((h) => !asides.includes(h)) : heads;
	if (!real.length) return undefined;
	const family = familyOf(real[0].name);
	if (!real.every((h) => familyOf(h.name) === family)) return undefined;
	const detect = (rest: string) => commandKind(rest, theme);
	for (const detector of DETECTORS) {
		const kind = detector(real, filters, theme, detect);
		if (!kind) continue;
		if (real === heads) return kind;
		const trimmed: CommandKind = { ...kind };
		for (const hook of READS_OUTPUT) delete trimmed[hook];
		// The `$` rows show the whole command, asides included, and a wait counts down only when the
		// whole command is the wait.
		delete trimmed.script;
		delete trimmed.scriptLanguage;
		delete trimmed.waitMs;
		return trimmed;
	}
	return undefined;
}

export type { CommandKind, Detector, KindLookup, KindTheme, OutlineEntry } from "./types.ts";
