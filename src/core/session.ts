import { type DomainShared, run } from "./loop.ts";
import type { Replay } from "./replay.ts";
import { Trace } from "./trace.ts";
import type {
	Decider,
	Ending,
	JsonObject,
	RunResult,
	SessionContext,
	SessionRunOptions,
	StateMachine,
} from "./types.ts";

/** Where a child session writes its trace and requests, and any recorded trace it repeats. */
export interface SessionTarget {
	readonly trace: Trace;
	readonly decider: Decider;
	readonly replay?: Replay;
	done(result: RunResult): Promise<void>;
}

/** Provides storage and replay for child sessions spawned through a {@link SessionContext}. */
export interface SessionHost {
	open(path: readonly string[], decider: Decider): Promise<SessionTarget>;
}

/** In-memory host used when a session domain runs without a CLI run folder. */
export function memorySessionHost(): SessionHost {
	return {
		open: (_path, decider) => Promise.resolve({ trace: new Trace(), decider, done: () => Promise.resolve() }),
	};
}

/** Limits how many async operations run at the same time. */
export interface Semaphore {
	use<T>(work: () => Promise<T>): Promise<T>;
}

/** A FIFO semaphore that runs at most `limit` concurrent operations. */
export function createSemaphore(limit: number): Semaphore {
	const cap = Math.max(1, Math.floor(limit));
	let active = 0;
	const waiting: (() => void)[] = [];
	const acquire = (): Promise<void> => {
		if (active < cap) {
			active += 1;
			return Promise.resolve();
		}
		return new Promise((resolve) => {
			waiting.push(resolve);
		});
	};
	const release = (): void => {
		const next = waiting.shift();
		if (next !== undefined) {
			next();
			return;
		}
		active -= 1;
	};
	return {
		async use<T>(work: () => Promise<T>): Promise<T> {
			await acquire();
			try {
				return await work();
			} finally {
				release();
			}
		},
	};
}

/** Wraps `decider` so at most the semaphore's limit of model calls are in flight at once. */
export function throttledDecider(decider: Decider, semaphore: Semaphore): Decider {
	return {
		model: decider.model,
		window: decider.window,
		charsPerToken: decider.charsPerToken,
		decide: (request) => semaphore.use(() => decider.decide(request)),
	};
}

/** Aggregated step count and status across all sessions run under a root context. */
export interface SessionSummary {
	readonly steps: number;
	readonly ended: Ending;
	readonly error: string | null;
}

interface Tracker {
	steps: number;
	ended: Ending;
	error: string | null;
}

function mergeEnding(current: Ending, next: Ending): Ending {
	if (current === "failed" || next === "failed") return "failed";
	if (current === "step limit" || next === "step limit") return "step limit";
	return "done";
}

function checkSessionName(name: string, used: Set<string>): void {
	if (name.trim() === "" || name === "." || name === ".." || /[/\\]/.test(name)) {
		throw new Error(`invalid session name "${name}"`);
	}
	if (used.has(name)) {
		throw new Error(`session name "${name}" was already used under the same parent`);
	}
	used.add(name);
}

export interface SessionContextOptions {
	readonly domain: DomainShared;
	readonly decider: Decider;
	readonly caseId?: string;
	readonly host?: SessionHost;
}

interface Branch {
	readonly domain: DomainShared;
	readonly decider: Decider;
	readonly caseId: string | undefined;
	readonly host: SessionHost;
	readonly tracker: Tracker;
	readonly prefix: readonly string[];
}

function makeBranch(branch: Branch): SessionContext {
	const used = new Set<string>();
	return {
		async run<S extends JsonObject>(
			name: string,
			machine: StateMachine<S>,
			options?: SessionRunOptions,
		): Promise<RunResult<S>> {
			checkSessionName(name, used);
			const nextPath = [...branch.prefix, name];
			const target = await branch.host.open(nextPath, branch.decider);
			const childDomain =
				options?.limits === undefined ? branch.domain : { ...branch.domain, limits: options.limits };
			const childSession = makeBranch({ ...branch, domain: childDomain, prefix: nextPath });
			const label = branch.caseId === undefined ? nextPath.join("/") : `${branch.caseId}/${nextPath.join("/")}`;
			const runOptions = {
				trace: target.trace,
				case: label,
				session: childSession,
				...(target.replay === undefined ? {} : { replay: target.replay }),
			};
			const result = await run(childDomain, machine, target.decider, runOptions);
			await target.done(result);
			branch.tracker.steps += result.steps;
			branch.tracker.ended = mergeEnding(branch.tracker.ended, result.ended);
			if (branch.tracker.error === null && result.error !== null) branch.tracker.error = result.error;
			return result;
		},
	};
}

/** Creates a root {@link SessionContext} together with a live summary of all child sessions it runs. */
export function createSessionContext(options: SessionContextOptions): {
	readonly session: SessionContext;
	readonly summary: () => SessionSummary;
} {
	const tracker: Tracker = { steps: 0, ended: "done", error: null };
	const session = makeBranch({
		domain: options.domain,
		decider: options.decider,
		caseId: options.caseId,
		host: options.host ?? memorySessionHost(),
		tracker,
		prefix: [],
	});
	return {
		session,
		summary: () => ({ steps: tracker.steps, ended: tracker.ended, error: tracker.error }),
	};
}
