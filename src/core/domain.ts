import { definitionFor } from "./definition.ts";
import { type DomainShared, run } from "./loop.ts";
import type { Replay } from "./replay.ts";
import { createSessionContext, type SessionHost } from "./session.ts";
import type { Trace } from "./trace.ts";
import type { Decider, Definition, Domain, JsonObject, Limits, RunResult, SessionDomain } from "./types.ts";

/** One case run from its folder: its id, the loop's result and how the case ended. */
export interface CaseRun {
	readonly case: string;
	readonly result: RunResult;
	/** Null when the domain reports no outcome. */
	readonly outcome: JsonObject | null;
}

export interface CaseOptions {
	readonly trace: Trace;
	/** A trace whose answers and states the case takes again, under its limits. */
	readonly replay?: Replay;
	/** Host that writes child session traces and supplies child replays when sessions are spawned. */
	readonly sessionHost?: SessionHost;
}

/** A domain without its state type, so that a program can keep domains of different state types together. */
export interface Runner {
	readonly name: string;
	readonly version: string;
	readonly definition: Definition;
	readonly limits: Limits;
	caseId(folder: string): Promise<string>;
	run(folder: string, decider: Decider, options: CaseOptions): Promise<CaseRun>;
}

async function runSessionDomain(
	domain: SessionDomain,
	shared: DomainShared,
	definition: Definition,
	id: string,
	folder: string,
	decider: Decider,
	options: CaseOptions,
): Promise<CaseRun> {
	const { trace } = options;
	const limits = options.replay?.start.limits ?? domain.limits;
	trace.started({
		domain: domain.name,
		version: domain.version,
		definition: definition.hash,
		case: id,
		model: decider.model,
		limits: { ...limits },
	});
	trace.state(0, {});
	const ctx = createSessionContext({
		domain: { ...shared, limits },
		decider,
		caseId: id,
		...(options.sessionHost === undefined ? {} : { host: options.sessionHost }),
	});
	const outcome = await domain.run(folder, ctx.session);
	const { steps, ended, error } = ctx.summary();
	trace.ended(ended, steps, error);
	return { case: id, result: { steps, ended, error, trace, state: outcome }, outcome };
}

/**
 * The runner of a domain: it loads a case folder's state machine (or runs its session orchestrator) and reports the
 * case. A domain without a definition of its own is defined by its limits.
 */
export function runnerOf<S extends JsonObject>(domain: Domain<S> | SessionDomain): Runner {
	const definition = definitionFor(domain);
	const shared: DomainShared = { name: domain.name, version: domain.version, limits: domain.limits, definition };
	return {
		name: domain.name,
		version: domain.version,
		definition,
		limits: domain.limits,
		caseId: (folder) => domain.caseId(folder),
		async run(folder, decider, options) {
			const id = await domain.caseId(folder);
			if ("run" in domain) return runSessionDomain(domain, shared, definition, id, folder, decider, options);
			const ctx = createSessionContext({
				domain: shared,
				decider,
				caseId: id,
				...(options.sessionHost === undefined ? {} : { host: options.sessionHost }),
			});
			const machine = await domain.load(folder);
			const result = await run(shared, machine, decider, { ...options, case: id, session: ctx.session });
			return { case: id, result, outcome: domain.outcome?.(result) ?? null };
		},
	};
}
