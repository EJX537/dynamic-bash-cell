/**
 * The bash cell's layout, as plain lines. No pi state: `index.ts` gathers the inputs.
 *
 *    Bash  in agent/extensions                 ⚠ risky · 0.9s
 *   $ git add -A &&
 *     git push --force origin main
 *   │ [main 4c1e2f9] fix: retry once on 401
 *
 * `ssh`, `git`/`gh` and `rg`/`grep` commands get their own icon, title and output colours
 * (`kinds/`). A kind may also name the lines worth keeping, draw the output as an outline of
 * sub-entries, count down a wait, or paint the command with pi's highlighter.
 *
 * The command is what the user checks, so it is shown in full up to `COMMAND_ROWS` and coloured
 * by word role (`ROLE_STYLE`): bold programs, subcommands, flags, keywords, variables. Risk hits
 * override every other colour. Status, exit code and time share the header row. The output sits in a
 * faint gutter. The rail and background come from pi's shell, which tints by result.
 *
 * Collapsed rows never wrap: a long line is cut to the width with `…`. An outline's entry opens on
 * a click, and the reader's clicks live in pi's render state. A command the host could not run (exit
 * 126 or 127) never reached the kind's program, so that kind's hooks are dropped for the default view.
 */

import { highlightCode } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, type TuiMouseEvent, type TuiMouseEventResult, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import { type FoldList, neo } from "neo-pi";
import type { FoldItem, FrameTone, KeyHints } from "neo-pi";
import { splitCd } from "./cd.ts";
import { chainOfCached, chainView } from "./chain-view.ts";
import { type CommandKind, commandKind, type OutlineEntry } from "./kinds/index.ts";
import { type Analysis, analyze, commandsOf, type Level, type RiskConfig, type Role, type Span } from "./risk.ts";

/** Rows a collapsed command takes, its `⋮` marker included: the first `COMMAND_ROWS - 1` against it. */
export const COMMAND_ROWS = 8;
const OUTPUT_ROWS = 5;
const OUTPUT_ROWS_FAILED = 10;
/** Rows one outline entry's body draws before its `⋮` marker. */
const OUTLINE_BODY_ROWS = 30;
/** Entries an outline draws before its `⋮` marker. */
const OUTLINE_MAX_ENTRIES = 8;
/** The blank row the frame draws above the content, which every click's row counts. */
export const FRAME_TOP_ROWS = 1;
const INDENT = "";
const PROMPT = "$ ";
const CONTINUATION = "  ";
const GUTTER = "│ ";

/** The theme methods the cell uses, so tests can pass a plain stand-in. */
export interface CellTheme {
	fg(color: string, text: string): string;
	bg(color: string, text: string): string;
	bold(text: string): string;
}

/** Names the kind of a command, given its text and the theme. The cell's own is `commandKind`. */
export type KindSource = (command: string, theme: CellTheme) => CommandKind | undefined;

export type CellState =
	| { kind: "running"; elapsedMs?: number }
	| { kind: "ok"; durationMs?: number }
	| { kind: "error"; exitCode?: number; durationMs?: number }
	| { kind: "timeout"; seconds?: number; durationMs?: number }
	| { kind: "aborted"; durationMs?: number }
	| { kind: "background"; job: string };

export interface CellInput {
	theme: CellTheme;
	width: number;
	command: string;
	/** The kind to draw, when the caller already knows it. Defaults to the kind `commandKind` finds. */
	kind?: CommandKind;
	/** The lookup that names the kind when `kind` is absent. Defaults to `commandKind`. */
	kindOf?: KindSource;
	/** The outline keys the reader clicked, flipped away from the kind's default. Defaults to a set the cell drops. */
	toggled?: Set<string>;
	state: CellState;
	/** Output as the model sees it, without pi's trailing status line. */
	output: string;
	config: RiskConfig;
	expanded?: boolean;
	/** The spinner frame, or a live-glyph slot, shown while running. */
	spinner: string;
	/** The elapsed time while running, or a live-glyph slot. Defaults to `state.elapsedMs`. */
	elapsed?: string;
	/** Extra rows under the output, such as pi's truncation warning. */
	notes?: string[];
	/** The host's keybindings, so the marker rows name the key that expands this cell. */
	hints?: KeyHints;
}

/** Every cell prints a duration the same way; re-exported here because callers import it from this module. */
export function formatDuration(ms: number): string {
	return neo.ui.formatDuration(ms);
}

/** A leading `cd dir &&` or `cd dir;`, split off so the header can show it as a label. */
export { splitCd };

const LEVEL_COLOR: Record<Level, string> = { red: "error", amber: "warning" };

/** The theme colour per word role. Programs are bold so the eye finds each command in a chain. */
const ROLE_STYLE: Record<Role, (theme: CellTheme, text: string) => string> = {
	command: (th, t) => th.bold(th.fg("syntaxFunction", t)),
	subcommand: (th, t) => th.fg("syntaxFunction", t),
	keyword: (th, t) => th.fg("syntaxKeyword", t),
	flag: (th, t) => th.fg("syntaxOperator", t),
	number: (th, t) => th.fg("syntaxNumber", t),
	variable: (th, t) => th.fg("syntaxNumber", t),
	comment: (th, t) => th.fg("syntaxComment", t),
	redirect: (th, t) => th.fg("dim", t),
};

/** Colours one source line from the analysis. `offset` is where the line starts in the command. */
function paint(theme: CellTheme, line: string, offset: number, a: Analysis): string {
	type Mark = Span & { style: (t: string) => string };
	const end = offset + line.length;
	// Only spans that touch this row, so a long script does not rescan every span per row.
	const near = <T extends Span>(spans: T[]) => spans.filter((x) => x.start < end && x.end > offset);
	a = { ...a, hits: near(a.hits), quotes: near(a.quotes), operators: near(a.operators), syntax: near(a.syntax) };
	const marks: Mark[] = [];
	for (const h of a.hits) marks.push({ ...h, style: (t) => theme.bold(theme.fg(LEVEL_COLOR[h.level], t)) });
	const role = (r: Role) => a.syntax.filter((x) => x.role === r).map((x) => ({ ...x, style: (t: string) => ROLE_STYLE[r](theme, t) }));
	// Comments and variables sit above strings, so `"$HOME/x"` shows its variable. Word roles sit
	// below them, so a quoted argument stays a string.
	marks.push(...role("comment"), ...role("variable"));
	for (const q of a.quotes) marks.push({ ...q, style: (t) => theme.fg("syntaxString", t) });
	for (const o of a.operators) marks.push({ ...o, style: (t) => theme.fg("dim", t) });
	for (const r of ["redirect", "keyword", "command", "subcommand", "flag", "number"] as const) marks.push(...role(r));
	// Earlier marks win: hits first, so a risky quoted script stays red rather than string-green.
	// Painting in reverse lets each earlier mark overwrite later ones, in one pass over the marks.
	const owner: Array<Mark | undefined> = new Array(line.length);
	for (let k = marks.length - 1; k >= 0; k--) {
		const m = marks[k];
		const from = Math.max(m.start, offset);
		const to = Math.min(m.end, end);
		for (let i = from; i < to; i++) owner[i - offset] = m;
	}
	let out = "";
	let at = 0;
	while (at < line.length) {
		const m = owner[at];
		let next = at + 1;
		while (next < line.length && owner[next] === m) next++;
		const text = line.slice(at, next);
		out += m ? m.style(text) : theme.fg("text", text);
		at = next;
	}
	return out;
}

/** Splits the command for display: on newlines, and after each `&&`/`||` when the chain does not fit one row. */
function commandRows(command: string, a: Analysis, budget: number): Array<{ text: string; offset: number }> {
	const rows: Array<{ text: string; offset: number }> = [];
	let offset = 0;
	for (const line of command.split("\n")) {
		const breaks = visibleWidth(line) > budget
			? a.operators.filter((o) => !o.nested && o.start >= offset && o.end <= offset + line.length && (command.slice(o.start, o.end) === "&&" || command.slice(o.start, o.end) === "||"))
			: [];
		let from = 0;
		for (const op of breaks) {
			const cut = op.end - offset;
			rows.push({ text: line.slice(from, cut), offset: offset + from });
			from = cut;
			while (line[from] === " ") from++;
		}
		rows.push({ text: line.slice(from), offset: offset + from });
		offset += line.length + 1;
	}
	return rows;
}

/** Whole seconds, floored at zero: the unit a countdown is shown in. */
const countdown = (ms: number) => `${Math.max(0, Math.ceil(ms / 1000))}s`;

/**
 * The time text on a running header. A kind with `waitMs` counts down instead of up, but only when
 * the cell holds the clock. An elapsed live-glyph slot carries no time here, so the header names the
 * total after it instead.
 */
function runningClock(input: CellInput, kind: CommandKind | undefined): string {
	const { state } = input;
	const elapsed = input.elapsed ?? (state.kind === "running" && state.elapsedMs !== undefined ? neo.ui.formatDuration(state.elapsedMs) : "");
	const wait = kind?.waitMs;
	if (wait === undefined) return elapsed;
	if (input.elapsed !== undefined) return `${elapsed} of ${countdown(wait)}`;
	const spent = state.kind === "running" ? (state.elapsedMs ?? 0) : 0;
	return `${countdown(wait - spent)} left`;
}

function header(input: CellInput, cwd: string | undefined, risk: Level | undefined, kind: CommandKind | undefined, summary: string | undefined, stepCount?: number): string {
	const { theme, state, width } = input;
	const live = state.kind === "running";
	const name = kind?.title ?? "Bash";
	const title = live || state.kind === "error" ? theme.bold(theme.fg("toolTitle", name)) : theme.fg("toolTitle", name);
	let left = `${neo.ui.toolGlyph(kind?.glyph ?? "bash", theme)}${title}`;
	if (kind?.detail) left += `  ${kind.detail}`;
	if (stepCount !== undefined) left += ` ${theme.fg("dim", `· ${stepCount} steps`)}`;
	if (cwd) left += `  ${theme.fg("dim", `in ${cwd}`)}`;
	const time = (ms?: number) => (ms === undefined ? "" : theme.fg("dim", ` · ${neo.ui.formatDuration(ms)}`));
	const riskTag = risk ? theme.fg(LEVEL_COLOR[risk], "⚠ risky") : "";
	let right: string;
	switch (state.kind) {
		case "running":
			right = `${riskTag ? `${riskTag} ` : ""}${theme.fg("accent", input.spinner)} ${theme.fg("dim", runningClock(input, kind))}`;
			break;
		case "error":
			// A failure may still have a summary, such as what a build or a test run reported.
			right = `${summary ? `${theme.fg("muted", summary)} ` : ""}${theme.fg("error", `✘ exit ${state.exitCode ?? "?"}`)}${time(state.durationMs)}`;
			break;
		case "timeout":
			right = `${theme.fg("warning", `⚠ timed out${state.seconds ? ` after ${state.seconds}s` : ""}`)}`;
			break;
		case "aborted":
			right = `${theme.fg("warning", "⏹ aborted")}${time(state.durationMs)}`;
			break;
		case "background":
			right = `${theme.fg("customMessageLabel", `◌ job ${state.job}`)}${theme.fg("dim", " · background")}`;
			break;
		case "ok":
			if (riskTag || summary) right = `${riskTag}${riskTag && summary ? " " : ""}${summary ? theme.fg("muted", summary) : ""}${time(state.durationMs)}`;
			else right = theme.fg("dim", state.durationMs === undefined ? "" : neo.ui.formatDuration(state.durationMs));
			break;
	}
	const gap = width - visibleWidth(left) - visibleWidth(right);
	if (gap >= 1) return left + " ".repeat(gap) + right;
	return truncateToWidth(left, Math.max(0, width - visibleWidth(right) - 1)) + " " + right;
}

/** The frame's tone for a state: the cell's rail shows how the command ended. */
function tone(state: CellState, risk: Level | undefined): FrameTone {
	switch (state.kind) {
		case "running":
			return neo.ui.TONES.running;
		case "error":
			return neo.ui.TONES.error;
		case "timeout":
		case "aborted":
			return neo.ui.TONES.stopped;
		case "background":
			return neo.ui.TONES.background;
		case "ok":
			return risk ? { ...neo.ui.TONES.ok, rail: LEVEL_COLOR[risk] } : neo.ui.TONES.ok;
	}
}

/** A cell's lines, and the outline's fold list when it drew one, so a caller can send a click back to it. */
export interface CellRender {
	/** The cell's lines, each exactly `width` columns, in the shared tool frame. */
	lines: string[];
	/** The frame's blank row, so the height governor can pad a shorter render and end a cut one. */
	blank: string;
	fold?: OutlineFold;
}

/** Exit codes a shell reports for a command it never ran: no permission to run it, or no such command. */
const UNRUNNABLE = new Set([126, 127]);

/**
 * The kind's hooks the cell may use. A command the host could not run never reached the program the
 * kind describes, so its `summary`, `emptyExit`, `focus` and `outline` are dropped and its output
 * is drawn in the default view. Its `script` and `scriptLanguage` go too, so the `$` rows show the
 * whole command, which names the program the host could not run.
 */
function trustedKind(kind: CommandKind | undefined, state: CellState): CommandKind | undefined {
	if (!kind || state.kind !== "error" || !UNRUNNABLE.has(state.exitCode ?? -1)) return kind;
	const trusted: CommandKind = { ...kind };
	delete trusted.summary;
	delete trusted.emptyExit;
	delete trusted.focus;
	delete trusted.outline;
	delete trusted.script;
	delete trusted.scriptLanguage;
	return trusted;
}

/**
 * A collapsed outline, drawn as one `FoldList`. The reader's clicks land in `flipped`, the keys
 * away from the kind's default, so an entry the kind opens stays closed after the reader closes it.
 * The list starts at row `top` of the cell, so a click's row is shifted before the list reads it.
 */
export class OutlineFold {
	private readonly list: FoldList;
	/** The keys the list draws open. Its clicks add and remove them, and the change is read back. */
	private readonly open: Set<string>;

	constructor(
		readonly top: number,
		items: readonly FoldItem[],
		/** Keys open until the reader clicks them, before the reader's own flips. */
		defaults: Iterable<string>,
		private readonly flipped: Set<string>,
		theme: CellTheme,
	) {
		const openByDefault = new Set(defaults);
		this.open = new Set(items.filter((item) => openByDefault.has(item.key) !== flipped.has(item.key)).map((item) => item.key));
		this.list = new neo.ui.FoldList(items, this.open, theme);
	}

	render(width: number): readonly string[] {
		return this.list.render(width);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		return this.toggleAt(event.y) ? { handled: true } : undefined;
	}

	/** The rows of the entry on `row` of the cell, its head and its open body. */
	itemAt(row: number): ReturnType<FoldList["itemAt"]> {
		const item = this.list.itemAt(row - this.top);
		return item && { top: item.top + this.top, height: item.height };
	}

	/** Open or close the entry on `row` of the cell; a click and a key both come here. */
	toggleAt(row: number): boolean {
		const before = new Set(this.open);
		if (!this.list.toggleAt(row - this.top)) return false;
		// The list flipped one key of the set it holds; keep that flip against the kind's default.
		const flipped = [...this.open].find((key) => !before.has(key)) ?? [...before].find((key) => !this.open.has(key));
		if (flipped !== undefined && !this.flipped.delete(flipped)) this.flipped.add(flipped);
		return true;
	}
}

/** The cell's lines alone, for a caller that handles no clicks. */
export function renderCellLines(input: CellInput): string[] {
	return renderCell(input).lines;
}

/** The cell's lines, drawn at `input.width` inside the shared tool frame. */
export function renderCell(input: CellInput): CellRender {
	const { cwd, rest } = splitCd(input.command);
	const found = input.kind ?? (input.kindOf ?? commandKind)(rest, input.theme);
	const kind = trustedKind(found, input.state);
	// ssh shows only the remote script. The whole command is still judged, so its level stands.
	const shown = kind?.script ?? rest;
	const analysis = analyze(shown, input.config);
	const level = kind?.script === undefined ? analysis.level : analyze(rest, input.config).level;
	let state = input.state;
	let summary: string | undefined;
	if ((state.kind === "ok" || state.kind === "error") && input.output.trim()) summary = kind?.summary?.(input.output);
	// A kind names the exit code that means "nothing to report", such as a search with no matches.
	if (kind?.emptyExit && state.kind === "error" && state.exitCode === kind.emptyExit.code) {
		state = { kind: "ok", durationMs: state.durationMs };
		summary = kind.emptyExit.label;
	}
	const content = contentLines({ ...input, state, width: neo.ui.frameInner(input.width) }, kind?.cwd ?? cwd, shown, { ...analysis, level }, kind, summary);
	const frameTone = tone(state, level);
	return {
		lines: neo.ui.frameLines(content.lines, input.width, input.theme, frameTone, { top: true, bottom: true }),
		blank: neo.ui.frameLines([""], input.width, input.theme, frameTone)[0],
		fold: content.fold,
	};
}

/** `⋮ 12 lines`: the output rows a focused view skipped between the ones it keeps. */
const skippedLines = (count: number) => `⋮ ${count} ${count === 1 ? "line" : "lines"}`;

/** A collapsed row: one output line, cut to the width rather than wrapped. */
const cutToWidth = (line: string, width: number) => truncateToWidth(line, width, "…");

/** Rows a focused view draws at most, its skip markers included, so a careless focus cannot flood the cell. */
const FOCUS_MAX_ROWS = 16;

/**
 * The rows of a kind's `focus`: exactly the lines it names, in its order, with a dim row wherever
 * it skipped some, before, between or after them. The kind chose those lines, so the cell does not
 * tail them.
 */
function focusRows(raw: string[], styled: string[], width: number, theme: CellTheme, focus: number[], noise: ((line: string) => boolean) | undefined): string[] {
	const rows: string[] = [];
	// Noise lines are dropped without a trace, so they never count towards a skip marker.
	const counted = (from: number, to: number) => (noise ? raw.slice(from, to).filter((line) => !noise(line)).length : to - from);
	let at = 0;
	for (const index of focus) {
		if (index < 0 || index >= raw.length) continue;
		const skipped = counted(at, index);
		if (skipped > 0) rows.push(theme.fg("dim", skippedLines(skipped)));
		rows.push(cutToWidth(styled[index], width));
		at = index + 1;
	}
	const rest = at > 0 ? counted(at, raw.length) : 0;
	if (rest > 0) rows.push(theme.fg("dim", neo.ui.moreCount(rest)));
	if (rows.length <= FOCUS_MAX_ROWS) return rows;
	return [...rows.slice(0, FOCUS_MAX_ROWS - 1), theme.fg("dim", `⋮ ${rows.length - FOCUS_MAX_ROWS + 1} more rows`)];
}

/** The lines an outline entry opens to, cut to the width: at most `OUTLINE_BODY_ROWS` and a marker. */
function outlineBody(entry: OutlineEntry, styled: string[], width: number, theme: CellTheme): string[] {
	const rows = entry.body.filter((index) => index >= 0 && index < styled.length).map((index) => cutToWidth(styled[index], width));
	if (rows.length <= OUTLINE_BODY_ROWS) return rows;
	return [...rows.slice(0, OUTLINE_BODY_ROWS), theme.fg("dim", neo.ui.moreCount(rows.length - OUTLINE_BODY_ROWS))];
}

/**
 * The collapsed outline: one foldable row per sub-entry, the first `OUTLINE_MAX_ENTRIES` of them.
 * `row` is the content row the first of them lands on, above the frame's own padding row.
 */
function outlineFold(entries: readonly OutlineEntry[], styled: string[], row: number, width: number, theme: CellTheme, toggled: Set<string> | undefined): OutlineFold {
	const shown = entries.slice(0, OUTLINE_MAX_ENTRIES);
	const items: FoldItem[] = shown.map((entry) => ({
		key: entry.key,
		head: (w) => truncateToWidth(entry.head, w, "…"),
		body: (w) => outlineBody(entry, styled, w, theme),
	}));
	const defaults = shown.filter((entry) => entry.open === true).map((entry) => entry.key);
	return new OutlineFold(FRAME_TOP_ROWS + row, items, defaults, toggled ?? new Set(), theme);
}

/** The run of marker characters an agent's section label starts with. */
const SECTION_MARK = /^[-=#]{3,}/;

/**
 * The lines a plain Bash command prints as section markers, taken from its own `echo` and `printf`
 * commands: `echo '--- status'`. Two markers or more make sections; fewer leaves the output alone.
 */
function sectionMarkers(command: string): Set<string> | undefined {
	const markers = new Set<string>();
	for (const c of commandsOf(command)) {
		if (c.name !== "echo" && c.name !== "printf") continue;
		// A printf format carries the newline it prints; the marker line does not.
		const text = c.args.join(" ").replace(/\\n$/, "");
		if (SECTION_MARK.test(text)) markers.add(text);
	}
	return markers.size >= 2 ? markers : undefined;
}

/** `--- status` drawn as the section label `── status`. */
function sectionLabel(line: string): string {
	const text = line.replace(SECTION_MARK, "").trimStart();
	return text ? `── ${text}` : "──";
}

function contentLines(input: CellInput, cwd: string | undefined, rest: string, analysis: Analysis, kind: CommandKind | undefined, summary: string | undefined): { lines: string[]; fold?: OutlineFold } {
	const { theme, width, expanded = false, state } = input;
	const chain = !kind ? chainOfCached(rest, theme) : undefined;
	const stepCount = chain && !expanded && state.kind !== "background" ? chain.steps.length : undefined;
	const lines = [header(input, cwd, analysis.level, kind, summary, stepCount)];
	let fold: OutlineFold | undefined;

	const prefixWidth = INDENT.length + PROMPT.length;
	const budget = Math.max(8, width - prefixWidth);
	const rows: string[] = [];
	// The `$` rows always show, so every kind still reads as a shell command with its arguments.
	{
		// A kind that knows the command's language paints it with pi's highlighter, so its keywords
		// and strings read as code. Risk hits still colour the header tag.
		const commandLines = kind?.scriptLanguage
			? highlightCode(rest, kind.scriptLanguage)
			: commandRows(rest, analysis, budget).map((row) => paint(theme, row.text, row.offset, analysis));
		for (const [i, line] of commandLines.entries()) {
			for (const [j, part] of wrapTextWithAnsi(line, budget).entries()) {
				const lead = i === 0 && j === 0 ? theme.fg("dim", PROMPT) : CONTINUATION;
				rows.push(INDENT + lead + part);
			}
		}
	}
	if (!expanded && rows.length > COMMAND_ROWS) {
		const kept = COMMAND_ROWS - 1;
		lines.push(...rows.slice(0, kept), INDENT + CONTINUATION + neo.ui.moreLines(theme, rows.length - kept, input.hints));
	} else lines.push(...rows);

	const output = input.output.replace(/\s+$/, "");
	const failed = state.kind === "error" || state.kind === "timeout";
	const color = failed ? "text" : "toolOutput";
	const gutter = INDENT + theme.fg("border", GUTTER);
	const outWidth = Math.max(8, width - INDENT.length - GUTTER.length);
	// Agents print their own section labels; a plain Bash cell draws each marked line as one.
	const sections = kind ? undefined : sectionMarkers(rest);
	const tailStyle = (line: string) => (sections?.has(line) ? theme.fg("dim", sectionLabel(line)) : theme.fg(color, line));
	/** Today's default tail: the last `OUTPUT_ROWS` lines, more on failure, with an earlier-lines marker. */
	const drawTail = (styled: string[], failedState: boolean) => {
		const outRows = styled.map((line) => cutToWidth(line, outWidth));
		const keep = failedState ? OUTPUT_ROWS_FAILED : OUTPUT_ROWS;
		const hidden = outRows.length - keep;
		if (hidden > 0) lines.push(gutter + neo.ui.earlierLines(theme, hidden, input.hints));
		for (const row of outRows.slice(Math.max(0, hidden))) lines.push(gutter + row);
	};
	if (chain && !expanded && state.kind !== "background") {
		const view = chainView({ chain, command: rest, theme, width, state, output, row: lines.length, toggled: input.toggled ?? new Set(), gutter, outWidth, color, tailStyle });
		lines.push(...view.lines);
		fold = view.fold;
		if (view.tail && output) drawTail(output.split("\n").map(tailStyle), failed);
	} else if (output) {
		const raw = output.split("\n");
		const styled = kind?.styleOutput
			? kind.styleOutput(raw, theme, color)
			: raw.map(tailStyle);
		// ctrl+o shows the whole output, wrapped; the outline and the focus are collapsed views.
		const entries = expanded ? undefined : kind?.outline?.(raw, theme);
		if (expanded) {
			for (const row of styled.flatMap((line) => wrapTextWithAnsi(line, outWidth))) lines.push(gutter + row);
		} else if (entries) {
			fold = outlineFold(entries, styled, lines.length, outWidth, theme, input.toggled);
			for (const row of fold.render(outWidth)) lines.push(gutter + row);
			const hiddenEntries = entries.length - OUTLINE_MAX_ENTRIES;
			if (hiddenEntries > 0) lines.push(gutter + theme.fg("dim", `⋮ ${hiddenEntries} more`));
		} else {
			const focus = kind?.focus?.(raw);
			if (focus) {
				for (const row of focusRows(raw, styled, outWidth, theme, focus, kind?.noise)) lines.push(gutter + row);
			} else {
				drawTail(styled, failed);
			}
		}
	}
	if (state.kind === "background") lines.push(INDENT + theme.fg("dim", `output arrives when it finishes · jobs wait ${state.job}`));
	for (const note of input.notes ?? []) lines.push(INDENT + theme.fg("warning", note));
	return { lines: lines.map((l) => truncateToWidth(l, width)), fold };
}
