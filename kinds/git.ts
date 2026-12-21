/**
 * `git` and `gh`: a chain of them, each optionally piped into a filter.
 *
 *    Git  add · commit · push          0.9s
 *    GitHub  pr view · api             1.4s
 *
 * Output is coloured by what it looks like, so a chain may mix a diff, a status and a log. Collapsed,
 * the cell is an outline of what the output holds, in output order: a file per diff, a row per
 * commit, a section per status. The outline reads the lines rather than the command, so a chain
 * like `git status --short && git diff` draws both parts.
 *
 * A filter that pages (`less`, `cat`) leaves the lines alone; any other filter drops the summary
 * and the outline, and only the title, the detail and the colours stay.
 */

import type { CommandWords } from "../risk.ts";
import { type CommandKind, type Detector, type KindTheme, type OutlineEntry, skipOptions, unique } from "./types.ts";

const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);
const GH_VALUE_OPTIONS = new Set(["-R", "--repo"]);

/** Filters that page output without changing its lines, so the kind's hooks still read git's output. */
const PAGERS = new Set(["cat", "less", "more"]);
/** Lines of output at or under which the cell shows the output directly, with no outline. */
const SHORT_OUTPUT = 5;

export const DETECTORS: Detector[] = [
	(heads, filters, theme) => (heads[0].name === "git" ? gitKind(heads, theme, filters) : undefined),
	(heads, filters, theme) => (heads[0].name === "gh" ? ghKind(heads, theme) : undefined),
];

function gitKind(heads: CommandWords[], theme: KindTheme, filters: string[]): CommandKind {
	const parsed = heads.map((h) => skipOptions(h.args, GIT_VALUE_OPTIONS));
	const subs = unique(parsed.map((p) => p.rest[0]).filter((s): s is string => !!s));
	const dirs = unique(parsed.map((p) => p.options.get("-C")).filter((d): d is string => typeof d === "string"));
	// A filter that rewrites the lines owns the totals and the structure, so only the title, the
	// detail and the colours stay.
	const changed = filters.some((f) => !PAGERS.has(f));
	return {
		glyph: "git",
		title: "Git",
		detail: subs.length ? theme.fg("muted", subs.join(" · ")) : undefined,
		cwd: dirs.length === 1 ? dirs[0] : undefined,
		styleOutput: (lines, th, base) => styleGit(lines, th, base, subs),
		summary: changed ? undefined : gitSummary,
		outline: changed ? undefined : gitOutline,
	};
}

function ghKind(heads: CommandWords[], theme: KindTheme): CommandKind {
	const subs = unique(heads.map((h) => {
		const words = skipOptions(h.args, GH_VALUE_OPTIONS).rest;
		const [group, action] = words;
		if (!group) return "";
		return action && group !== "api" && /^[a-z][a-z-]*$/.test(action) ? `${group} ${action}` : group;
	}).filter(Boolean));
	return {
		glyph: "gh",
		title: "GitHub",
		detail: subs.length ? theme.fg("muted", subs.join(" · ")) : undefined,
		// `gh pr diff` and `gh api …/commits` print diffs too.
		styleOutput: (lines, th, base) => styleGit(lines, th, base, []),
	};
}

/**
 * Colours git output by what it looks like, so chained and piped commands work too: a unified
 * diff, `status` (short and long), and `log` (oneline and full). Other lines keep `base`.
 */
function styleGit(lines: string[], theme: KindTheme, base: string, subs: string[]): string[] {
	const isDiff = lines.some((l) => l.startsWith("@@ ") || l.startsWith("diff --git "));
	// In a chain each command's output is styled by what it looks like, so status and log may both apply.
	const isStatus = subs.includes("status");
	const isLog = !isStatus && subs.some((s) => s === "log" || s === "reflog" || s === "show");
	let section: string | undefined;
	let inHunk = false;
	return lines.map((line) => {
		if (isDiff) {
			if (line.startsWith("diff --git ")) inHunk = false;
			if (line.startsWith("@@")) {
				inHunk = true;
				return theme.fg("accent", line);
			}
			if (!inHunk && /^(diff --git |index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode)/.test(line)) return theme.bold(theme.fg("muted", line));
			if (inHunk && line.startsWith("+")) return theme.fg("toolDiffAdded", line);
			if (inHunk && line.startsWith("-")) return theme.fg("toolDiffRemoved", line);
			if (inHunk && line.startsWith(" ")) return theme.fg("toolDiffContext", line);
		}
		if (/^commit [0-9a-f]{7,40}\b/.test(line)) {
			inHunk = false;
			return theme.fg("syntaxNumber", line);
		}
		if (isLog && /^(Author|AuthorDate|Commit|CommitDate|Date|Merge):/.test(line)) return theme.fg("dim", line);
		if (isLog && COMMIT_ROW.test(line)) return styleCommitRow(line, theme, base);
		if (isStatus) {
			if (/^Changes to be committed:/.test(line)) section = "success";
			else if (/^(Changes not staged|Untracked files|Unmerged paths)/.test(line)) section = "error";
			if (line.startsWith("\t") && section) return theme.fg(section, line);
			const short = /^([ MTADRCU?!])([ MTADRCU?!]) (.*)$/.exec(line);
			if (short) {
				const [, index, tree, path] = short;
				if (index === "?" || index === "!") return theme.fg("muted", `${index}${tree} ${path}`);
				return theme.fg("success", index) + theme.fg("error", tree) + " " + theme.fg(base, path);
			}
			if (/^(On branch|HEAD detached|Your branch|## )/.test(line)) return theme.fg("muted", line);
		}
		return theme.fg(base, line);
	});
}

/** A `--short` status row: the two code columns and the path. */
const SHORT_ROW = /^([ MTADRCU?!])([ MTADRCU?!]) /;
/** One commit row: the graph, the hash, its refs and the subject, as `--oneline` prints it. */
const COMMIT_ROW = /^([*|\\/ ]*)([0-9a-f]{7,40})( \([^)]*\))?( .*)?$/;
/** A commit row that carries a subject, so a hash alone or a plain line is no commit. */
const ONELINE_ROW = /^[*|\\/ ]*[0-9a-f]{7,40}( \([^)]*\))? \S/;
/** `commit 4c1e2f9… (HEAD -> main)`, which starts a full log entry. */
const COMMIT_LINE = /^commit ([0-9a-f]{7,40})(?: \((.*)\))?$/;
/** The lines a clean or in-progress `git status` prints, which a summary reads as its verdict. */
const STATUS_VERDICT = /^(On branch|HEAD detached|Your branch|nothing to commit|nothing added to commit|no changes added to commit)/;

/** The parts of a status, as the outline names them. */
type Section = "staged" | "unstaged" | "unmerged" | "untracked";

const SECTION_COLOR: Record<Section, string> = { staged: "success", unstaged: "error", unmerged: "error", untracked: "muted" };

/** `git status` long headings, and the section each one opens. */
const SECTION_HEADING: Array<[RegExp, Section]> = [
	[/^Changes to be committed:/, "staged"],
	[/^Changes not staged for commit:/, "unstaged"],
	[/^Unmerged paths:/, "unmerged"],
	[/^Untracked files:/, "untracked"],
];

/** One part of git's output: a file's diff, a commit, a status section, or a line shown as it is. */
type GitBlock =
	| { kind: "diff"; path: string; added: number; removed: number; body: number[] }
	| { kind: "commit"; hash: string; refs: string; subject: string; body: number[] }
	| { kind: "commit-row"; text: string }
	| { kind: "section"; name: Section; files: number[] }
	| { kind: "row"; text: string };

/** The block being read, before its end is known. */
type OpenBlock =
	| { kind: "diff"; target?: string; source?: string; fallback?: string; added: number; removed: number; body: number[]; hunks: boolean }
	| { kind: "commit"; hash: string; refs: string; subject?: string; body: number[] }
	| { kind: "section"; name: Section; files: number[] };

/** The collapsed git output: one entry per file, commit, status section or informative row. */
function gitOutline(lines: string[], theme: KindTheme): OutlineEntry[] | undefined {
	if (lines.filter((line) => line.trim()).length <= SHORT_OUTPUT) return undefined;
	const blocks = blocksOf(lines);
	// A run of lines this kind cannot read stays the cell's own view.
	if (!blocks.some((block) => block.kind !== "row")) return undefined;
	return blocks.map((block, index) => entryOf(block, index, theme));
}

/** The header's summary: a diff's totals, or how many files a status reports. */
function gitSummary(output: string): string | undefined {
	const blocks = blocksOf(output.split("\n"));
	const diffs = blocks.filter((block): block is Extract<GitBlock, { kind: "diff" }> => block.kind === "diff");
	if (diffs.length) {
		const added = diffs.reduce((total, diff) => total + diff.added, 0);
		const removed = diffs.reduce((total, diff) => total + diff.removed, 0);
		// A binary diff changes no line, so the count stands alone.
		const size = formatDiffSize(added, removed);
		const count = `${diffs.length} ${diffs.length === 1 ? "file" : "files"}`;
		return size ? `${size} · ${count}` : count;
	}
	const files = new Set(blocks.flatMap((block) => (block.kind === "section" ? block.files : [])));
	if (files.size) return `${files.size} changed ${files.size === 1 ? "file" : "files"}`;
	if (blocks.some((block) => block.kind === "row" && STATUS_VERDICT.test(block.text))) return "clean";
	return undefined;
}

/** One outline entry for a block: its head row, and the output lines it opens to. */
function entryOf(block: GitBlock, index: number, theme: KindTheme): OutlineEntry {
	const key = `${block.kind}-${index}`;
	switch (block.kind) {
		case "diff": {
			const size = renderDiffSize(block.added, block.removed, theme);
			return { key, head: `${theme.fg("mdLink", block.path)}${size ? `  ${size}` : ""}`, body: block.body };
		}
		case "commit":
			return { key, head: commitHead(block, theme), body: block.body };
		case "commit-row":
			return { key, head: styleCommitRow(block.text, theme, "text"), body: [] };
		case "section":
			return { key, head: `${theme.fg(SECTION_COLOR[block.name], block.name)}  ${theme.fg("dim", `${block.files.length}`)}`, body: block.files };
		case "row":
			return { key, head: theme.fg("muted", block.text), body: [] };
	}
}

/** `4c1e2f9 (HEAD -> main) fix: retry once on 401`, the hash shortened as `--oneline` shows it. */
function commitHead(block: Extract<GitBlock, { kind: "commit" }>, theme: KindTheme): string {
	const refs = block.refs ? ` ${theme.fg("accent", `(${block.refs})`)}` : "";
	const subject = block.subject ? ` ${theme.fg("text", block.subject)}` : "";
	return theme.fg("syntaxNumber", block.hash.slice(0, 7)) + refs + subject;
}

/** `4c1e2f9 (HEAD -> main) fix: retry once on 401`: the graph, the hash, the refs and the subject. */
function styleCommitRow(line: string, theme: KindTheme, base: string): string {
	const row = COMMIT_ROW.exec(line);
	if (!row) return theme.fg(base, line);
	return theme.fg("dim", row[1]) + theme.fg("syntaxNumber", row[2]) + (row[3] ? theme.fg("accent", row[3]) : "") + theme.fg(base, row[4] ?? "");
}

/** `±3`, `+4`, `−2` or `+4 −2`, as the edit cell's outline writes the size of a change. */
function renderDiffSize(added: number, removed: number, theme: KindTheme): string {
	if (!added && !removed) return "";
	if (added === removed) return theme.fg("dim", `±${added}`);
	const pieces: string[] = [];
	if (added) pieces.push(theme.fg("toolDiffAdded", `+${added}`));
	if (removed) pieces.push(theme.fg("toolDiffRemoved", `−${removed}`));
	return pieces.join(" ");
}

/** The same size without colours, for the header's summary: empty when no line changed. */
function formatDiffSize(added: number, removed: number): string {
	if (!added && !removed) return "";
	if (added === removed) return `±${added}`;
	if (!removed) return `+${added}`;
	if (!added) return `−${removed}`;
	return `+${added} −${removed}`;
}

/** `b/src/app.ts` → `src/app.ts`, `"b/x y"` → `x y`, and `/dev/null` names no file. */
function diffPath(raw: string): string | undefined {
	const text = raw.trim().replace(/^"|"$/g, "");
	if (!text || text === "/dev/null") return undefined;
	return text.replace(/^[ab]\//, "");
}

/** The sections a `--short` status row belongs to, or undefined for a line that is not one. */
function shortSections(line: string): Section[] | undefined {
	const row = SHORT_ROW.exec(line);
	if (!row) return undefined;
	const [index, worktree] = [row[1], row[2]];
	if (index === "?") return ["untracked"];
	if (index === "!" || worktree === "!") return undefined;
	if (index === "U" || worktree === "U" || (index === worktree && (index === "A" || index === "D"))) return ["unmerged"];
	const sections: Section[] = [];
	if (index !== " ") sections.push("staged");
	if (worktree !== " ") sections.push("unstaged");
	return sections.length ? sections : undefined;
}

/**
 * The output as blocks, in output order. A status section begins at its heading and holds its
 * tab-indented file rows; a diff block runs from `diff --git` to the next block; a commit block
 * runs from `commit` to the next one.
 */
function blocksOf(lines: readonly string[]): GitBlock[] {
	const blocks: GitBlock[] = [];
	let open: OpenBlock | undefined;
	// Short status rows group into one entry per section, and the run ends at the next other line.
	let run: Map<Section, Extract<GitBlock, { kind: "section" }>> | undefined;
	const close = () => {
		const finished = finish(open);
		if (finished) blocks.push(finished);
		open = undefined;
		run = undefined;
	};

	for (const [index, line] of lines.entries()) {
		if (line.startsWith("diff --git ")) {
			close();
			const fallback = /^diff --git (.+?) (.+)$/.exec(line)?.[2] ?? "";
			open = { kind: "diff", fallback: diffPath(fallback), added: 0, removed: 0, body: [], hunks: false };
			continue;
		}
		const commit = COMMIT_LINE.exec(line);
		if (commit) {
			close();
			open = { kind: "commit", hash: commit[1], refs: commit[2] ?? "", body: [index] };
			continue;
		}
		if (open?.kind === "diff") {
			// The identification lines are the entry's head; everything else opens under it.
			if (!open.hunks && (line.startsWith("+++ ") || line.startsWith("--- "))) {
				const path = diffPath(line.slice(4));
				if (line.startsWith("+++ ")) open.target = path;
				else open.source = path;
				continue;
			}
			if (!open.hunks && line.startsWith("index ")) continue;
			open.body.push(index);
			if (line.startsWith("@@")) open.hunks = true;
			else if (open.hunks && line.startsWith("+")) open.added++;
			else if (open.hunks && line.startsWith("-")) open.removed++;
			continue;
		}
		if (open?.kind === "commit") {
			open.body.push(index);
			if (open.subject === undefined && /^ {4}\S/.test(line)) open.subject = line.trim();
			continue;
		}
		if (!line.trim()) continue;
		// git's `(use "git add" …)` suggestions say nothing about the tree.
		if (/^\s+\(/.test(line)) continue;
		const heading = SECTION_HEADING.find(([pattern]) => pattern.test(line));
		if (heading) {
			close();
			open = { kind: "section", name: heading[1], files: [] };
			continue;
		}
		if (open?.kind === "section") {
			// `git status` prints its file rows against the margin; the next other line ends the section.
			if (line.startsWith("\t")) {
				open.files.push(index);
				continue;
			}
			close();
		}
		const sections = shortSections(line);
		if (sections) {
			if (!run) {
				close();
				run = new Map();
			}
			for (const name of sections) {
				let section = run.get(name);
				if (!section) {
					section = { kind: "section", name, files: [] };
					run.set(name, section);
					blocks.push(section);
				}
				section.files.push(index);
			}
			continue;
		}
		if (ONELINE_ROW.test(line)) blocks.push({ kind: "commit-row", text: line });
		else blocks.push({ kind: "row", text: line });
	}
	close();
	return blocks;
}

/** The block an open one becomes, or undefined when it read nothing worth an entry. */
function finish(open: OpenBlock | undefined): GitBlock | undefined {
	if (!open) return undefined;
	switch (open.kind) {
		case "diff": {
			const path = open.target ?? open.source ?? open.fallback;
			return path ? { kind: "diff", path, added: open.added, removed: open.removed, body: open.body } : undefined;
		}
		case "commit":
			return { kind: "commit", hash: open.hash, refs: open.refs, subject: open.subject ?? "", body: open.body };
		case "section":
			return open.files.length ? { kind: "section", name: open.name, files: open.files } : undefined;
	}
}
