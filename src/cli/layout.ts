import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Where a run keeps everything: `run.json` at the top, then one folder per case with its result, its trace and the
 * requests sent for it.
 */
export const runFile = (out: string): string => join(out, "run.json");
export const casesFolder = (out: string): string => join(out, "cases");

export interface CaseFiles {
	readonly folder: string;
	/** The case's steps, how its run ended, and its outcome. */
	readonly result: string;
	/** Every state, and the questions and answers of each step, in order. */
	readonly trace: string;
	/** Every request sent to the decision model for the case, as sent, with its result. */
	readonly requests: string;
	/** Folder holding any child sessions spawned during this run. */
	readonly sessions: string;
}

export function caseFiles(out: string, id: string): CaseFiles {
	const folder = join(casesFolder(out), id);
	return filesIn(folder);
}

/** Files for one case or child session folder. */
export function filesIn(folder: string): CaseFiles {
	return {
		folder,
		result: join(folder, "result.json"),
		trace: join(folder, "trace.jsonl"),
		requests: join(folder, "requests.jsonl"),
		sessions: join(folder, "sessions"),
	};
}

/** Nested files for a child session at `path` under a parent case's `sessions` root. */
export function sessionFiles(sessionsRoot: string, path: readonly string[]): CaseFiles {
	let current = sessionsRoot;
	for (const [index, segment] of path.entries()) {
		current = index === 0 ? join(current, segment) : join(current, "sessions", segment);
	}
	return filesIn(current);
}

/** A JSON Lines file written from the start: each line is appended after the one before, so the order holds. */
export async function jsonLines(path: string): Promise<{ add(value: unknown): void; done(): Promise<void> }> {
	await writeFile(path, "");
	let written = Promise.resolve();
	return {
		add(value) {
			written = written.then(() => appendFile(path, `${JSON.stringify(value)}\n`));
		},
		done: () => written,
	};
}
