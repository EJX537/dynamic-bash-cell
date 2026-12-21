/**
 * A chain: a plain Bash command of two or more real steps, such as
 * `sed -n 1,40p a.ts; echo ===; rg -n foo src | head`. A step is a pipeline between top-level `;`,
 * `&&`, `||` or newlines. `echo`, `printf`, `sleep`, `true` and `:` steps are asides, not steps.
 *
 * Each step gets the kind its own command has, so the cell can name it. The output carries no step
 * boundaries in general. One case gives them: an agent's banners. When a literal `echo` or `printf`
 * sits in every gap between steps, and each of its lines appears once in the output, in order, the
 * output splits there and each step owns its slice.
 *
 * The chain only reads the command and the output. It changes neither.
 */

import { commandKind } from "./kinds/index.ts";
import type { CommandKind, KindTheme } from "./kinds/types.ts";
import { type CommandWords, commandsOf } from "./risk.ts";

/** Commands that label or pace the output between steps. */
const ASIDES = new Set(["echo", "printf", "sleep", "true", ":"]);
/** Asides whose printed line can mark a step boundary in the output. */
const BANNERS = new Set(["echo", "printf"]);
/** `echo` flags that change nothing about the line a banner prints. */
const ECHO_FLAGS = /^-[neE]+$/;

export interface ChainStep {
	/** The step's source text as written, without its operators. A heredoc's body is not included. */
	command: string;
	/** The step's own kind, or undefined for a plain command. */
	kind?: CommandKind;
}

interface ParsedStep {
	parts: CommandWords[];
	/** The step's source text, a compound command's keywords included. */
	text: string;
	aside: boolean;
	/** The line this aside prints, when it is a literal banner. */
	banner?: string;
}

/**
 * The chain a plain Bash command is, or undefined when it has fewer than two real steps or does
 * not parse. `command` has its leading `cd dir &&` removed.
 */
export function chainOf(command: string, theme: KindTheme): ChainParse | undefined {
	let parsed: ParsedStep[];
	try {
		parsed = parseSteps(command);
	} catch {
		return undefined;
	}
	const real = parsed.filter((s) => !s.aside);
	if (real.length < 2) return undefined;
	const steps = real.map((s) => ({ command: s.text, kind: compound(s) ? undefined : kindOf(stepSource(s.parts), theme) }));
	return new ChainParse(steps, bannerGaps(parsed));
}

/** A chain's steps, and the banners its output may split at. */
export class ChainParse {
	constructor(
		readonly steps: ChainStep[],
		/** The literal banner in each gap between real steps, or undefined when any gap has none. */
		private readonly gaps: string[] | undefined,
	) {}

	/**
	 * The output cut at the banners: one slice of lines per step. Undefined unless each banner
	 * is a whole output line, appearing exactly once, in order. A running command's output may hold
	 * only the first banners so far: `partial` allows that, and the slices stop at the last step reached.
	 */
	split(lines: string[], partial = false): string[][] | undefined {
		const gaps = this.gaps;
		if (!gaps) return undefined;
		const cuts: number[] = [];
		let from = 0;
		for (const banner of gaps) {
			const at = lines.indexOf(banner, from);
			if (at === -1) {
				if (partial) break;
				return undefined;
			}
			// Exactly once: a second copy means the banner text is also ordinary output.
			if (lines.indexOf(banner, at + 1) !== -1) return undefined;
			cuts.push(at);
			from = at + 1;
		}
		const slices: string[][] = [];
		let start = 0;
		for (const cut of cuts) {
			slices.push(lines.slice(start, cut));
			start = cut + 1;
		}
		slices.push(lines.slice(start));
		return slices;
	}

	/** The banner line before step `index`, for `index` ≥ 1, when the chain has banners. */
	banner(index: number): string | undefined {
		return this.gaps?.[index - 1];
	}
}

/**
 * The steps of `command`, with each aside and the banner it prints. A step ends at a top-level
 * operator other than a pipe. A compound command (`for … done`, `if … fi`, `{ … }`, `( … )`, a
 * function) is one step, its inner commands included.
 */
function parseSteps(command: string): ParsedStep[] {
	const steps: ParsedStep[] = [];
	let parts: CommandWords[] = [];
	const push = () => {
		const head = parts[0];
		const aside = parts.length === 1 && head.depth === 0 && ASIDES.has(head.name);
		const text = command.slice(head.start, parts[parts.length - 1].end).trim();
		steps.push({ parts, text, aside, banner: aside && BANNERS.has(head.name) ? bannerOf(head) : undefined });
		parts = [];
	};
	for (const c of commandsOf(command)) {
		parts.push(c);
		if (c.depth > 0 || c.next === "|" || c.next === "|&") continue;
		push();
	}
	if (parts.length) push();
	return steps;
}

/** A step that is more than one pipeline: a loop, a condition, a group or a function. */
const compound = (step: ParsedStep) => step.parts.some((c) => c.depth > 0) || /^(?:(?:for|while|until|if|case|select)\b|[{(])/.test(step.text);

/** The line a literal `echo` or `printf` prints, or undefined when it expands anything. */
function bannerOf(command: CommandWords): string | undefined {
	if (command.written.some((w) => /[$`]/.test(w))) return undefined;
	let args = command.args;
	if (command.name === "echo") {
		while (args.length && ECHO_FLAGS.test(args[0])) args = args.slice(1);
	} else if (args.some((a) => a.includes("%")) || args.length !== 1) return undefined;
	const text = args.join(" ").replace(/\\n$/, "");
	// An escape sequence prints something else than the text says.
	if (/\\/.test(text)) return undefined;
	return text.trim() ? text : undefined;
}

/** The banner between each pair of real steps, or undefined unless every gap holds exactly one. */
function bannerGaps(steps: ParsedStep[]): string[] | undefined {
	const gaps: string[] = [];
	let seen = false;
	let between: ParsedStep[] = [];
	for (const step of steps) {
		if (step.aside) {
			if (seen) between.push(step);
			continue;
		}
		if (seen) {
			const banners = between.filter((s) => s.banner !== undefined);
			if (banners.length !== 1) return undefined;
			gaps.push(banners[0].banner as string);
		}
		seen = true;
		between = [];
	}
	return gaps.length ? gaps : undefined;
}

/** A pipeline step as the kind detector reads it, with its heredoc body. */
function stepSource(parts: CommandWords[]): string {
	const words = (c: CommandWords) => [c.name, ...c.written].join(" ");
	return parts.map((c) => (c.heredoc !== undefined ? `${words(c)} <<'EOF'\n${c.heredoc}\nEOF` : words(c))).join(" | ");
}

function kindOf(source: string, theme: KindTheme): CommandKind | undefined {
	try {
		return commandKind(source, theme);
	} catch {
		return undefined;
	}
}
