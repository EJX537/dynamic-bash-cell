/**
 * `ssh`: one command, no pipes. The header names the host, and the `$` rows show the remote
 * script, which is the part worth reading.
 *
 *    SSH  pi4:/srv    0.9s
 *   $ make install
 *
 * When the remote script is itself a known kind, that kind draws the cell and the header keeps the
 * host as `on <host>`. `ssh pve 'rg -n foo /etc'` is a Search cell on pve.
 */

import { splitCd } from "../cd.ts";
import type { CommandWords } from "../risk.ts";
import { type CommandKind, type Detector, type KindLookup, type KindTheme, skipOptions } from "./types.ts";

const SSH_VALUE_OPTIONS = new Set(["-b", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J", "-L", "-l", "-m", "-O", "-o", "-p", "-Q", "-R", "-S", "-W", "-w"]);

export const DETECTORS: Detector[] = [(heads, filters, theme, detect) => {
	if (heads.length !== 1 || filters.length || heads[0].name !== "ssh") return undefined;
	return sshKind(heads[0], theme, detect);
}];

function sshKind(command: CommandWords, theme: KindTheme, detect: KindLookup): CommandKind | undefined {
	const { options, rest } = skipOptions(command.args, SSH_VALUE_OPTIONS);
	const target = rest[0];
	if (!target) return undefined;
	const login = options.get("-l");
	const host = typeof login === "string" && !target.includes("@") ? `${login}@${target}` : target;
	const port = options.get("-p");
	const remote = rest.slice(1).join(" ");
	const { cwd, rest: script } = splitCd(remote);
	const where = theme.fg("mdLink", host) + (typeof port === "string" ? theme.fg("dim", ` -p ${port}`) : "") + (cwd ? theme.fg("dim", `:${cwd}`) : "");
	// The remote script's own kind draws the cell. Its hooks come along, so a search with no
	// matches still reads as success, and a script kind still paints its own output.
	const nested = script ? detect(script) : undefined;
	if (nested) return { ...nested, detail: `on ${where}`, script };
	return { glyph: "ssh", title: "SSH", detail: where, script: remote ? script : undefined };
}
