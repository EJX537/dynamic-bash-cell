/**
 * The `run` action on shell code blocks, offered through `neo-pi`'s `registerCellAction` to any cell that shows one:
 * the code runs in the user's login shell, spawned from pi's own process. pi's sandbox wraps only
 * the bash tool, so this runs unsandboxed, like a command typed in a new terminal. pi's own
 * `PI_*` variables are left out of its environment.
 *
 * The output lands in the chat as a `code-run` entry when the command exits, drawn as a finished
 * bash cell (this extension's own layout). Entries stay out of the model's context. There is no
 * terminal, so a command that reads input sees none.
 *
 * A fence runs when its tag is a shell. `fences.ts` decides what it runs: a prompt transcript's
 * commands, and for an untagged fence only a script of commands the login shell can run. Its PATH
 * check uses the login shell's own `PATH`, read once per session.
 *
 * The cell menu offers the action: `registerCellAction` adds it to the `code` kind through
 * `neo-pi`, so every cell that shows a fence gets it, whoever draws the block. neo-pi makes
 * it a command (`cell.run`) and a key (`r` in the session), so dynamic-bash-cell registers both through
 * neo-pi's api.
 */

import { spawn } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { truncateTail } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { neo } from "neo-pi";
import type { CellAction, Command, KeyHints, PiHost } from "neo-pi";
import { type CellState, type KindSource, renderCellLines } from "./cell.ts";
import { commandKind } from "./kinds/index.ts";
import type { RiskConfig } from "./risk.ts";
import { loadRiskConfig } from "./risk-config.ts";
import { fenceCommands, loginSearchPath, shellFor, useSearchPath } from "./fences.ts";

const ENTRY = "code-run";
const COMMAND = "cell.run";
/** neo-pi's transcript context, where its cell cursor lives. */
const SESSION = "session";

export { shellFor };

/** The fields of a `code` cell the run action reads: the block neo-pi-code-cell draws. */
interface CodeCell {
	code: string;
	lang: string;
}

export interface RunResult {
	command: string;
	shell: string;
	exitCode: number | null;
	signal: string | null;
	ms: number;
	output: string;
	truncated: boolean;
}

/** pi's environment without pi's own variables. */
export function runEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("PI_")));
}

/** Run `code` in a login `shell` in `cwd`, stdout and stderr interleaved. */
export function runShell(code: string, shell: string, cwd: string, signal?: AbortSignal): Promise<RunResult> {
	const started = Date.now();
	return new Promise((resolve) => {
		const child = spawn(shell, ["-l", "-c", code], { cwd, env: runEnv(), stdio: ["ignore", "pipe", "pipe"], signal });
		const chunks: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
		const done = (exitCode: number | null, killed: string | null, extra = "") => {
			const tail = truncateTail(Buffer.concat(chunks).toString("utf-8") + extra);
			resolve({ command: code, shell, exitCode, signal: killed, ms: Date.now() - started, output: tail.content, truncated: tail.truncated });
		};
		child.on("error", (error) => done(null, null, `${error.message}\n`));
		child.on("close", (exitCode, killed) => done(exitCode, killed));
	});
}

/**
 * Wire the action to the chat: results become `code-run` entries, `session_shutdown` stops what
 * still runs. The action lives for one session: it is released on shutdown, while it is still this
 * registration's, and registered again at the next `session_start`.
 */
export function installRun(pi: ExtensionAPI): void {
	let cwd = process.cwd();
	let stop = new AbortController();
	let release: (() => void) | undefined;

	/** The action a `code` cell offers, or none when its fence does not run. */
	const action = (cell: Component) => {
		const { code, lang } = cell as unknown as CodeCell;
		const shell = shellFor(lang);
		if (!shell) return undefined;
		const commands = fenceCommands(code, lang);
		if (!commands) return undefined;
		return {
			label: "run",
			run: async () => {
				void runShell(commands, shell, cwd, stop.signal).then((result) => pi.appendEntry<RunResult>(ENTRY, result));
				return "Running…";
			},
		};
	};

	const publish = () => {
		release ??= neo.cells.registerCellAction("code", "run", action);
	};

	pi.registerEntryRenderer<RunResult>(ENTRY, (entry, { expanded, keyText, keyHint }, th) =>
		entry.data ? renderRun(entry.data, expanded, th, { keyText, keyHint }) : undefined,
	);
	publishCommand();
	publish();

	pi.on("session_start", (_event, ctx) => {
		cwd = ctx.cwd;
		publish();
		// A login profile often adds to PATH (Homebrew, mise), so tools only it finds still count.
		void loginSearchPath(process.env.SHELL ?? "/bin/sh", runEnv()).then((path) => path && useSearchPath(path));
	});
	pi.on("session_shutdown", () => {
		release?.();
		release = undefined;
		stop.abort();
		stop = new AbortController();
	});
}

/** Publish `cell.run` and its `r` key through neo-pi's api. */
function publishCommand(): void {
	const command: Command<PiHost> = { description: "Run the code block", run: (host) => runCursorCell(host) };
	neo.keys.registerCommand(COMMAND, command);
	neo.keys.setLayer({
		source: "dynamic-bash-cell",
		priority: neo.keys.EXTENSION_PRIORITY,
		bindings: { "session:normal": { r: COMMAND } },
	});
}

/** The run action of the cell under neo-pi's cursor; undefined when there is no cursor, or no such action. */
function actionOf(host: PiHost): CellAction | undefined {
	if (host.modes.path(SESSION).length === 0) return undefined;
	const cell = host.modes.target(SESSION);
	return cell ? neo.cells.cellTypeOf(cell)?.actions(cell).find((action) => action.id === "run") : undefined;
}

/** Run the cell under the cursor, flashing what the action returns; a failure goes to the notice line. */
async function runCursorCell(host: PiHost): Promise<void> {
	const action = actionOf(host);
	if (!action) {
		host.pi.ui.notify("No run action for this cell", "info");
		return;
	}
	try {
		const message = await action.run();
		host.tui.flash(message);
	} catch (error) {
		host.pi.ui.notify(error instanceof Error ? error.message : String(error), "error");
	}
}

/** Tab stops in drawn output, as a terminal sets them. */
const TAB = 8;

/**
 * `output` as plain text a cell can draw: escape sequences and control bytes removed, a carriage
 * return keeping only what was printed after it (a progress bar's last frame), tabs expanded.
 * Raw, these would clear the cell's background or move the terminal's cursor mid-row.
 */
export function drawableOutput(output: string): string {
	return stripVTControlCharacters(output)
		.split("\n")
		.map((line) => expandTabs((line.replace(/\r+$/, "").split("\r").at(-1) ?? "").replace(CONTROLS, "")))
		.join("\n");
}

const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f]/g;

function expandTabs(line: string): string {
	if (!line.includes("\t")) return line;
	let out = "";
	for (const ch of line) out += ch === "\t" ? " ".repeat(TAB - (out.length % TAB)) : ch;
	return out;
}

function runState(result: RunResult): CellState {
	if (result.signal) return { kind: "aborted", durationMs: result.ms };
	if (result.exitCode === 0) return { kind: "ok", durationMs: result.ms };
	return { kind: "error", exitCode: result.exitCode ?? undefined, durationMs: result.ms };
}

/** A command without a kind of its own is titled `Run`, so it reads apart from the model's Bash cells. */
const runKind: KindSource = (command, theme) => commandKind(command, theme) ?? { glyph: "bash", title: "Run" };

let riskConfig: RiskConfig | undefined;

/** The entry as a finished bash cell: the same frame, header, command rows and output tail. */
export function renderRun(result: RunResult, expanded: boolean, theme: Theme, hints?: KeyHints): Component {
	const output = drawableOutput(result.output);
	const notes = result.truncated ? ["earlier output dropped"] : [];
	let cache: { width: number; lines: string[] } | undefined;
	return {
		render(width) {
			if (cache?.width === width) return cache.lines;
			riskConfig ??= loadRiskConfig();
			const lines = renderCellLines({
				theme,
				width,
				command: result.command.trim(),
				kindOf: runKind,
				state: runState(result),
				output,
				config: riskConfig,
				expanded,
				spinner: "",
				notes,
				hints,
			});
			cache = { width, lines };
			return lines;
		},
		invalidate() {
			cache = undefined;
		},
	};
}
