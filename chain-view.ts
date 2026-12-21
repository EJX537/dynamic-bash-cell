/**
 * The chain's drawing for a plain Bash cell: a stage of growing rows while the command runs, and
 * foldable step rows once it has finished. `cell.ts` calls `chainView` from `contentLines` when
 * the command has no kind of its own and `chainOf` finds two or more real steps.
 *
 * A running cell never styles the whole output: each frame styles only the lines the stage shows,
 * plus a few above them for a highlighter's context. A finished cell caches its styled slices, so
 * a width change or a click does not re-run an expensive kind.
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { neo } from "neo-pi";
import type { FoldItem } from "neo-pi";
import { chainOf, type ChainParse, type ChainStep } from "./chain.ts";
import type { CommandKind } from "./kinds/types.ts";
import { FRAME_TOP_ROWS, OutlineFold, type CellState, type CellTheme } from "./cell.ts";

/** Rows the running stage draws at most, from the output's tail. */
const STAGE_ROWS = 5;
/** Output lines one open step draws before its `⋮ N more lines` marker. */
const STEP_BODY_ROWS = 6;
/** Step rows the finished cell draws before its `+ N steps` marker. */
const MAX_STEP_ROWS = 6;
/** Lines above the shown ones a running cell passes for a highlighter's context. */
const CONTEXT_LINES = 8;
/** The indent under a step, matching `FoldList`'s caret width. */
const STEP_INDENT = "  ";

const titleOf = (step: ChainStep) => step.kind?.title ?? "Bash";
const glyphOf = (step: ChainStep) => step.kind?.glyph ?? "bash";

/** `text` with its line breaks turned into spaces, so a script that spans lines stays one row. */
const oneRow = (text: string) => text.replace(/\s*\n\s*/g, " ");

/**
 * A step's `kind.detail`, or its command muted when the kind names no detail. A row holds one
 * line: a newline in a row breaks the frame, and the cells it draws after it lose their paint.
 */
const detailOf = (step: ChainStep, theme: CellTheme) => oneRow(step.kind?.detail || theme.fg("muted", step.command));

/** `N lines`, or `no output` when there are none. */
const linesLabel = (count: number) => `${count} ${count === 1 ? "line" : "lines"}`;

/** `left` with `right` flush to the edge, `left` cut first, like the header. */
function justify(left: string, right: string, width: number): string {
	const gap = width - visibleWidth(left) - visibleWidth(right);
	if (gap >= 1) return left + " ".repeat(gap) + right;
	return truncateToWidth(left, Math.max(0, width - visibleWidth(right) - 1), "…") + " " + right;
}

const cutToWidth = (line: string, width: number) => truncateToWidth(line, width, "…");

/** `slice` styled by the step's kind, or each line in the base colour. */
function styleSlice(slice: string[], kind: CommandKind | undefined, theme: CellTheme, color: string): string[] {
	return kind?.styleOutput ? kind.styleOutput(slice, theme, color) : slice.map((line) => theme.fg(color, line));
}

/** One row naming every step: done ticks, the active glyph, pending dots. */
function progressRow(steps: readonly ChainStep[], active: number, theme: CellTheme, width: number): string {
	const chips = steps.map((step, i) => {
		if (i < active) return `${theme.fg("success", "✓")} ${theme.fg("muted", titleOf(step))}`;
		if (i === active) return `${neo.ui.toolGlyph(glyphOf(step), theme)}${theme.bold(titleOf(step))}`;
		return theme.fg("dim", `· ${titleOf(step)}`);
	});
	return truncateToWidth(STEP_INDENT + chips.join(theme.fg("dim", STEP_INDENT)), width, "…");
}

/** A step row's right text: its kind's summary, a line count, or `no output`. */
function stepRight(step: ChainStep, slice: string[]): string {
	const out = slice.join("\n");
	const summary = out.trim() ? step.kind?.summary?.(out) : undefined;
	if (summary !== undefined) return summary;
	return slice.length ? linesLabel(slice.length) : "no output";
}

/** The rows one open step draws: its slice cut to the width, capped with a `⋮ N more lines` row. */
function stepBody(styled: string[], width: number, theme: CellTheme): string[] {
	const rows = styled.map((line) => cutToWidth(line, width));
	if (rows.length <= STEP_BODY_ROWS) return rows;
	return [...rows.slice(0, STEP_BODY_ROWS), theme.fg("dim", neo.ui.moreCount(rows.length - STEP_BODY_ROWS))];
}

/**
 * One `chainOf` result per theme and command, so a frame never re-parses the command. Each step's
 * kind paints its detail with the theme, so a theme switch needs a parse of its own.
 */
const parseCaches = new WeakMap<CellTheme, Map<string, ChainParse | undefined>>();
const PARSE_CACHE_MAX = 64;

/** `chainOf`, cached per theme and command. */
export function chainOfCached(command: string, theme: CellTheme): ChainParse | undefined {
	let parseCache = parseCaches.get(theme);
	if (!parseCache) {
		parseCache = new Map();
		parseCaches.set(theme, parseCache);
	}
	if (parseCache.has(command)) return parseCache.get(command);
	const result = chainOf(command, theme);
	if (parseCache.size >= PARSE_CACHE_MAX) {
		const oldest = parseCache.keys().next().value;
		if (oldest !== undefined) parseCache.delete(oldest);
	}
	parseCache.set(command, result);
	return result;
}

/** Styled slices per theme, finished command and output, so a width change or a click does not re-style them. */
const styledCaches = new WeakMap<CellTheme, Map<string, string[][]>>();
const STYLED_CACHE_MAX = 8;

function styledSlices(key: string, chain: ChainParse, slices: string[][], theme: CellTheme, color: string): string[][] {
	let styledCache = styledCaches.get(theme);
	if (!styledCache) {
		styledCache = new Map();
		styledCaches.set(theme, styledCache);
	}
	const hit = styledCache.get(key);
	if (hit) return hit;
	const styled = slices.map((slice, i) => styleSlice(slice, chain.steps[i]?.kind, theme, color));
	if (styledCache.size >= STYLED_CACHE_MAX) {
		const oldest = styledCache.keys().next().value;
		if (oldest !== undefined) styledCache.delete(oldest);
	}
	styledCache.set(key, styled);
	return styled;
}

export interface ChainViewInput {
	chain: ChainParse;
	/** The whole command, for the styled-slice cache key. */
	command: string;
	theme: CellTheme;
	width: number;
	state: CellState;
	/** Output with trailing whitespace trimmed, or "" while nothing has arrived. */
	output: string;
	/** The content row where the chain's rows begin, after the `$` rows. */
	row: number;
	toggled: Set<string>;
	gutter: string;
	outWidth: number;
	/** The base colour for unstyled output: `text` on failure, else `toolOutput`. */
	color: string;
	/** Today's default tail styling: section labels dim, other lines in `color`. */
	tailStyle: (line: string) => string;
}

export interface ChainViewResult {
	lines: string[];
	fold?: OutlineFold;
	/** Draw today's default tail after these lines: finished, but the output did not split. */
	tail?: boolean;
}

/** The chain's own rows: the running stage, or the finished step rows. */
export function chainView(input: ChainViewInput): ChainViewResult {
	const { chain, command, theme, width, state, output, row, toggled, gutter, outWidth, color, tailStyle } = input;
	const raw = output ? output.split("\n") : [];
	const lines: string[] = [];

	if (state.kind === "running") {
		const slices = chain.split(raw, true);
		if (slices) {
			const active = slices.length - 1;
			const step = chain.steps[active];
			const slice = slices[active] ?? [];
			lines.push(progressRow(chain.steps, active, theme, width));
			const left = STEP_INDENT + neo.ui.toolGlyph(glyphOf(step), theme) + theme.bold(titleOf(step)) + " " + detailOf(step, theme);
			lines.push(justify(left, theme.fg("dim", `${active + 1}/${chain.steps.length}`), width));
			const shown = slice.slice(-(STAGE_ROWS - 1));
			const above = slice.slice(0, Math.max(0, slice.length - (STAGE_ROWS - 1)));
			const styled = styleSlice([...above.slice(-CONTEXT_LINES), ...shown], step.kind, theme, color);
			const shownStyled = styled.slice(-shown.length);
			for (const line of shownStyled) lines.push(gutter + cutToWidth(STEP_INDENT + line, outWidth));
		} else {
			// No banners, so no step can be marked: the stage is the output's own tail under no progress row.
			for (const line of raw.slice(-STAGE_ROWS)) lines.push(gutter + cutToWidth(tailStyle(line), outWidth));
		}
		return { lines };
	}

	const slices = chain.split(raw);
	if (slices) {
		const steps = chain.steps;
		const shown = steps.slice(0, MAX_STEP_ROWS);
		const styled = styledSlices(`${command}\n${color}\n${output}`, chain, slices, theme, color);
		// The one exit code covers the whole chain, so no step but the last can claim it: the last opens.
		const defaults = [`step:${steps.length - 1}`];
		const items: FoldItem[] = shown.map((step, i) => {
			const slice = slices[i] ?? [];
			const banner = chain.banner(i);
			const left = neo.ui.toolGlyph(glyphOf(step), theme) + theme.bold(titleOf(step).padEnd(7)) + " " + detailOf(step, theme) + (banner === undefined ? "" : theme.fg("dim", STEP_INDENT + banner));
			const right = theme.fg("dim", stepRight(step, slice));
			return {
				key: `step:${i}`,
				head: (w: number) => truncateToWidth(justify(left, right, w), w, "…"),
				body: (w: number) => stepBody(styled[i] ?? [], w, theme),
			};
		});
		const fold = new OutlineFold(FRAME_TOP_ROWS + row, items, defaults, toggled, theme);
		for (const line of fold.render(outWidth)) lines.push(gutter + line);
		const hidden = steps.length - shown.length;
		if (hidden > 0) lines.push(gutter + theme.fg("dim", `+ ${hidden} steps`));
		return { lines, fold };
	}

	// Finished without a split: step rows without chevrons, then today's tail below them.
	for (const step of chain.steps.slice(0, MAX_STEP_ROWS)) {
		lines.push(gutter + STEP_INDENT + neo.ui.toolGlyph(glyphOf(step), theme) + theme.bold(titleOf(step).padEnd(7)) + " " + detailOf(step, theme));
	}
	const hidden = chain.steps.length - MAX_STEP_ROWS;
	if (hidden > 0) lines.push(gutter + theme.fg("dim", `+ ${hidden} steps`));
	return { lines, tail: true };
}
