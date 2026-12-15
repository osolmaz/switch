import { type CaseOptions, type CaseRun, type Decider, type Runner, runnerOf } from "@osolmaz/switch";
import type { DomainSetup } from "@osolmaz/switch/cli";
import { DEFAULT_JUDGE, judgeMachine, judgeOutcome, loadJudge, rubricJudge, runRubricCase } from "./index.ts";
import { loadCase } from "./load.ts";

/**
 * The rubric-judge domain, set up with the judge in `file`, or with the default judge: a judge file is this domain's
 * definition. Item-scoped judges, chunked judges and rubrics with item sub-checks run items in parallel child sessions;
 * plain rubric-scoped judges run a single pass over the whole rubric.
 */
export async function rubricJudgeSetup(file: string | undefined): Promise<Runner> {
	const judge = await loadJudge(file ?? DEFAULT_JUDGE);
	const shared = {
		...rubricJudge(judge),
		definition: { name: judge.definition.name, hash: judge.hash, content: judge.definition },
		caseId: async (folder: string) => (await loadCase(folder)).case.id,
	};
	const single = runnerOf({
		...shared,
		load: async (folder) => judgeMachine(judge.definition, await loadCase(folder)),
		outcome: judgeOutcome(judge.definition),
	});
	const parallel = runnerOf({
		...shared,
		run: async (folder, session) => runRubricCase(judge.definition, await loadCase(folder), session),
	});
	const alwaysParallel = judge.definition.scope === "item" || judge.definition.chunking !== undefined;
	return {
		name: single.name,
		version: single.version,
		definition: single.definition,
		limits: single.limits,
		caseId: (folder) => single.caseId(folder),
		async run(folder: string, decider: Decider, options: CaseOptions): Promise<CaseRun> {
			if (alwaysParallel) return parallel.run(folder, decider, options);
			const loaded = await loadCase(folder);
			const hasChecks = loaded.case.items.some((item) => item.checks !== undefined);
			return (hasChecks ? parallel : single).run(folder, decider, options);
		},
	};
}

/** The rubric-judge domain of the harness, with its own flag, `--judge <file>`, for `run` and `replay`. */
export const rubricJudgeDomain: DomainSetup = {
	flags: [{ flag: "--judge <file>", description: "the judge file; the default judge by default" }],
	setup: (flags) => rubricJudgeSetup(flags["judge"]),
};
