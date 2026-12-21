/**
 * The risk rules in `risk.json`, read once by the process. Both the tool cell and a run's output
 * draw with them, so the rules live here rather than in the extension entry.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RiskConfig } from "./risk.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

/** The risk rules in `risk.json`, or none when the file is unreadable. */
export function loadRiskConfig(): RiskConfig {
	const path = join(HERE, "risk.json");
	try {
		return JSON.parse(readFileSync(path, "utf8")) as RiskConfig;
	} catch (error) {
		console.warn(`dynamic-bash-cell: ${path} is unreadable, so no command is flagged: ${(error as Error).message}`);
		return { rules: [] };
	}
}
