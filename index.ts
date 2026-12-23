/**
 * dynamic-bash-cell: draws the `bash` tool cell, and runs the shell code blocks the transcript shows.
 *
 * A renderer resolver supplies `renderCall`/`renderResult` for `bash` whichever extension
 * implements the tool, so it composes with `nohang` and any tool override. The layout lives in
 * `cell.ts` and the risk flag in `risk.ts`, with its rules in `risk.json`.
 *
 * Collapsed, the cell shows the command (up to 8 rows), status, exit code and time on the
 * header, then the kind's outline or the last output lines; a click opens one outline entry.
 * Expanded (`ctrl+o` or a click), it shows everything.
 *
 * `run.ts` adds the `run` action to a shell code block through `neo-pi`'s `registerCellAction`, and draws what it
 * prints as a finished cell of the same layout. The cell menu runs it, and so does the `cell.run`
 * command, which this extension registers through neo-pi's api when it is there. No key is bound.
 */

import type { ExtensionAPI, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { type Component, Text, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

import { neo } from "neo-pi";
import type { KeyHints } from "neo-pi";
import { HeightBeat } from "./beat.ts";
import { type CellRender, type CellState, type KindSource, renderCell } from "./cell.ts";
import { commandKind } from "./kinds/index.ts";
import type { RiskConfig } from "./risk.ts";
import { loadRiskConfig } from "./risk-config.ts";
import { installRun } from "./run.ts";

interface RenderContextLike {
	toolCallId: string;
	state: Record<string, unknown>;
	executionStarted: boolean;
	isPartial: boolean;
	isError: boolean;
	expanded: boolean;
	durationMs?: number;
	invalidate(): void;
	/** pi's keybinding helpers, which the marker rows name the expand key from. */
	keyText?: KeyHints["keyText"];
	keyHint?: KeyHints["keyHint"];
}

interface ResultLike {
	content: Array<{ type: string; text?: string }>;
	details?: { truncation?: { truncated?: boolean; truncatedBy?: string; outputLines?: number; totalLines?: number }; fullOutputPath?: string; fullOutputError?: string };
}

interface CellData {
	startedAt?: number;
	command: string;
	result?: ResultLike;
	isPartial: boolean;
	isError: boolean;
	durationMs?: number;
	hints?: KeyHints;
}

/** nohang rewrites the command before it runs. A cell built from the rewritten args shows the original. */
export function originalCommand(command: string): string {
	const m = /^if \[ -x '[^']*' \] && \[ -f '[^']*nohang-run\.mjs' \]; then exec .* -- ('(?:[^']|'\\'')*'); else eval /s.exec(command);
	return m ? m[1].slice(1, -1).replace(/'\\''/g, "'") : command;
}

/** pi appends one status line to a failed command's output. Returns the output without it, and what it said. */
export function splitStatus(text: string): { output: string; state?: CellState } {
	const m = /(?:^|\n\n)(Command exited with code (\d+)|Command timed out after (\d+) seconds[^\n]*|Command aborted|Command terminated without an exit code)$/.exec(text);
	if (!m) return { output: text };
	const output = text.slice(0, m.index);
	if (m[2] !== undefined) return { output, state: { kind: "error", exitCode: Number(m[2]) } };
	if (m[3] !== undefined) return { output, state: { kind: "timeout", seconds: Number(m[3]) } };
	if (m[1] === "Command aborted") return { output, state: { kind: "aborted" } };
	return { output, state: { kind: "error" } };
}

/** pi appends a `[Showing lines …]` footer when it truncated the output; the cell shows it as a note instead. */
function stripTruncationFooter(text: string, details: ResultLike["details"]): string {
	const marker = details?.fullOutputPath ?? details?.fullOutputError;
	if (!marker) return text;
	const at = text.lastIndexOf("\n\n[");
	return at !== -1 && text.slice(at).includes(marker) ? text.slice(0, at) : text;
}

const BACKGROUND = /moved to the background as nohang job (\S+) \(pid/;

function cellState(data: CellData, status: CellState | undefined, output: string): CellState {
	const job = BACKGROUND.exec(output)?.[1];
	if (job) return { kind: "background", job };
	if (data.isPartial || !data.result) return { kind: "running" };
	if (status) return { ...status, durationMs: data.durationMs } as CellState;
	if (data.isError) return { kind: "error", durationMs: data.durationMs };
	return { kind: "ok", durationMs: data.durationMs };
}

class BashCell implements Component {
	data: CellData = { command: "", isPartial: true, isError: false };
	expanded = false;
	/** The lines of the last draw, and the fold list a click on an outline entry goes back to. */
	private cache?: { width: number } & CellRender;
	/** The drawn-height governor; one per cell. */
	private readonly beat: HeightBeat;
	/** Set when the reader changed the view, so the next render applies at once. */
	private readerChange = false;
	/** The width of the last render, so a width change resets the governor. */
	private lastWidth?: number;

	constructor(
		private readonly id: string,
		private readonly theme: Theme,
		private readonly config: RiskConfig,
		private readonly kindOf: KindSource,
		/** The outline entries the reader clicked, kept in pi's render state so a rebuild keeps them. */
		private readonly toggled: Set<string>,
		private readonly onLiveChange: () => void,
	) {
		this.beat = new HeightBeat(onLiveChange);
	}

	update(data: CellData, expanded: boolean): void {
		if (expanded !== this.expanded) this.readerChange = true;
		this.data = data;
		this.expanded = expanded;
		this.cache = undefined;
		if (data.result && !data.isPartial) {
			neo.live.dropLive(`${this.id}:spin`);
			neo.live.dropLive(`${this.id}:time`);
		}
	}

	invalidate(): void {
		this.cache = undefined;
	}

	render(width: number): string[] {
		if (this.cache?.width === width) return this.cache.lines;
		if (this.lastWidth !== undefined && this.lastWidth !== width) this.beat.reset();
		this.lastWidth = width;
		const { data, theme } = this;
		const raw = data.result?.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n") ?? "";
		const { output, state: status } = splitStatus(stripTruncationFooter(raw.replace(/\r/g, ""), data.result?.details));
		const state = cellState(data, status, output);
		const running = state.kind === "running";
		const startedAt = data.startedAt;
		const cell = renderCell({
			theme,
			width,
			command: originalCommand(data.command),
			kindOf: this.kindOf,
			toggled: this.toggled,
			state,
			output: state.kind === "background" ? (output.split("Output so far:\n")[1] ?? "") : output,
			config: this.config,
			expanded: this.expanded,
			spinner: running ? neo.live.live(`${this.id}:spin`, neo.live.spinner(this.onLiveChange)) : "",
			elapsed: running && startedAt !== undefined ? neo.live.live(`${this.id}:time`, neo.live.elapsed(startedAt, this.onLiveChange)) : "",
			notes: notes(data.result?.details),
			hints: data.hints,
		});
		const now = Date.now();
		const immediate = this.readerChange;
		this.readerChange = false;
		const lines = immediate ? this.beat.applyNow(cell.lines, now) : this.beat.render(cell.lines, now, cell.blank);
		if (!running && !this.beat.pending) this.beat.dispose();
		this.cache = { width, ...cell, lines };
		return lines;
	}

	/** A click on an outline head flips its entry; a click anywhere else stays pi's to handle. */
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		return this.toggleAt(event.y) ? { handled: true } : undefined;
	}

	/** The rows of the outline entry on `row`, its head and its open body. */
	itemAt(row: number) {
		return this.cache?.fold?.itemAt(row);
	}

	/** Open or close the outline entry on `row` of the cell; a key and a click both come here. */
	toggleAt(row: number): boolean {
		if (!this.cache?.fold?.toggleAt(row)) return false;
		this.cache = undefined;
		this.readerChange = true;
		return true;
	}
}

function notes(details: ResultLike["details"]): string[] {
	if (!details) return [];
	const parts: string[] = [];
	if (details.fullOutputPath) parts.push(`Full output: ${details.fullOutputPath}`);
	else if (details.fullOutputError) parts.push(`Could not save the full output: ${details.fullOutputError}`);
	const t = details.truncation;
	if (t?.truncated && t.truncatedBy === "lines") parts.push(`model saw ${t.outputLines} of ${t.totalLines} lines`);
	return parts.length ? [parts.join(" · ")] : [];
}

/** Where a cell keeps the outline entries the reader clicked, inside pi's render state. */
const OUTLINE_TOGGLED_STATE_KEY = "__piBashCellOutlineToggled";

/**
 * The outline keys the reader clicked, read from the render state the caller owns. The set is
 * created on first read, so a click on an entry survives every rebuild pi makes of the cell.
 */
function outlineToggled(state: Record<string, unknown>): Set<string> {
	const stored = state[OUTLINE_TOGGLED_STATE_KEY];
	if (stored instanceof Set) return stored as Set<string>;
	const created = new Set<string>();
	state[OUTLINE_TOGGLED_STATE_KEY] = created;
	return created;
}

/**
 * pi composes a cell from a call component and a result component. The call component draws
 * the whole cell, so the command, status and output stay in one layout. The result component
 * draws nothing and only feeds the call component the result.
 */
function cellOf(context: RenderContextLike, theme: Theme, config: RiskConfig, kindOf: KindSource): BashCell {
	const existing = context.state.cell as BashCell | undefined;
	if (existing) return existing;
	const cell = new BashCell(context.toolCallId, theme, config, kindOf, outlineToggled(context.state), () => context.invalidate());
	context.state.cell = cell;
	return cell;
}

const EMPTY = new Text("", 0, 0);

/** `kindOf` names each command's kind; a test passes a fake one to draw an outline of its own. */
export function createBashRenderers(config: RiskConfig, kindOf: KindSource = commandKind): ToolRenderers {
	return {
		// The cell draws its own rail and background, so pi's default box would double them.
		renderShell: "self",
		renderCall(args, theme, context) {
			const ctx = context as unknown as RenderContextLike;
			const cell = cellOf(ctx, theme as Theme, config, kindOf);
			const state = ctx.state as { startedAt?: number; result?: ResultLike };
			if (ctx.executionStarted && state.startedAt === undefined) state.startedAt = Date.now();
			const command = typeof (args as { command?: unknown })?.command === "string" ? (args as { command: string }).command : "";
			cell.update({ ...cell.data, command, startedAt: state.startedAt, isPartial: ctx.isPartial || !state.result, isError: ctx.isError, durationMs: ctx.durationMs, hints: { keyText: ctx.keyText, keyHint: ctx.keyHint } }, ctx.expanded);
			return cell;
		},
		renderResult(result, options, theme, context) {
			const ctx = context as unknown as RenderContextLike;
			const cell = cellOf(ctx, theme as Theme, config, kindOf);
			const state = ctx.state as { startedAt?: number; result?: ResultLike };
			state.result = result as unknown as ResultLike;
			cell.update(
				{ ...cell.data, result: state.result, startedAt: state.startedAt, isPartial: options.isPartial, isError: ctx.isError, durationMs: ctx.durationMs, hints: { keyText: ctx.keyText, keyHint: ctx.keyHint } },
				options.expanded,
			);
			return EMPTY;
		},
	};
}

export default function bashCell(pi: ExtensionAPI): void {
	const renderers = createBashRenderers(loadRiskConfig());
	pi.registerToolRenderer((toolName, next) => (toolName === "bash" ? { ...next(), ...renderers } : next()));
	installRun(pi);
}
