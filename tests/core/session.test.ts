import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { caseFiles, replayCase, runCases, runFile } from "../../src/cli/index.ts";
import {
	createSemaphore,
	createSessionContext,
	type JsonObject,
	runnerOf,
	type SessionContext,
	type StateMachine,
	throttledDecider,
} from "../../src/core/index.ts";
import { answered, failing, fakeDecider } from "../helpers/fakes.ts";

interface BoolState extends JsonObject {
	readonly prob: number | null;
}

function singleBoolMachine(id: string, prompt: string): StateMachine<BoolState> {
	return {
		initial: () => Promise.resolve({ prob: null }),
		questions: (state) =>
			state.prob === null
				? { [id]: { type: "bool", instructions: prompt, criteria: { true: "yes", false: "no" } } }
				: {},
		transition: (_state, answers) => {
			const answer = answers[id];
			return Promise.resolve({ prob: answer?.type === "bool" ? answer.probability : 0 });
		},
	};
}

describe("createSemaphore and throttledDecider", () => {
	it("caps concurrent model calls to the semaphore limit", async () => {
		let active = 0;
		let peak = 0;
		const base = {
			model: "fake/model",
			window: 10000,
			charsPerToken: 3,
			async decide() {
				active += 1;
				peak = Math.max(peak, active);
				await new Promise((resolve) => setTimeout(resolve, 15));
				active -= 1;
				return answered({ q: { type: "bool", probability: 0.9 } });
			},
		};
		const throttled = throttledDecider(base, createSemaphore(2));
		const request = {
			decisionState: {},
			decisionQuestions: { q: { type: "bool" as const, instructions: "ok?", criteria: { true: "y", false: "n" } } },
		};
		await Promise.all(Array.from({ length: 6 }, () => throttled.decide(request)));
		expect(peak).toBe(2);
	});
});

describe("createSessionContext", () => {
	const domain = { name: "demo", version: "1.0.0", limits: { steps: 4, windowShare: 0.9 } };

	it("runs nested parallel child sessions and summarizes steps, endings and errors", async () => {
		const decider = fakeDecider((request) => {
			const [id] = Object.keys(request.decisionQuestions);
			return answered({ [id ?? "q"]: { type: "bool", probability: id === "a" ? 0.9 : 0.2 } });
		});
		const ctx = createSessionContext({ domain, decider, caseId: "case-1" });
		const nested: StateMachine<JsonObject> = {
			initial: () => Promise.resolve({ done: false, child: null }),
			questions: (state) =>
				state["done"] ? {} : { a: { type: "bool", instructions: "a?", criteria: { true: "y", false: "n" } } },
			transition: async (_state, _answers, session?: SessionContext) => {
				const child = await session?.run("leaf", singleBoolMachine("b", "b?"));
				return { done: true, child: child?.state.prob ?? null };
			},
		};
		const [r1, r2] = await Promise.all([
			ctx.session.run("outer", nested),
			ctx.session.run("sibling", singleBoolMachine("b", "b?"), { limits: { steps: 1, windowShare: 0.9 } }),
		]);
		expect(r1.state["child"]).toBe(0.2);
		expect(r2.state.prob).toBe(0.2);
		expect(ctx.summary()).toEqual({ steps: 3, ended: "done", error: null });
	});

	it("reports failed child sessions and rejects invalid or repeated sibling names", async () => {
		const ctx = createSessionContext({ domain, decider: fakeDecider(() => failing("boom")) });
		const failed = await ctx.session.run("first", singleBoolMachine("a", "a?"));
		expect(failed.ended).toBe("failed");
		expect(ctx.summary()).toEqual({ steps: 1, ended: "failed", error: "boom" });
		await expect(ctx.session.run("first", singleBoolMachine("a", "a?"))).rejects.toThrow(/already used/);
		await expect(ctx.session.run("bad/name", singleBoolMachine("a", "a?"))).rejects.toThrow(/invalid session name/);
		await expect(ctx.session.run("..", singleBoolMachine("a", "a?"))).rejects.toThrow(/invalid session name/);
	});

	it("merges step limit ending when no child failed", async () => {
		const decider = fakeDecider(() => answered({ a: { type: "bool", probability: 0.8 } }));
		const ctx = createSessionContext({ domain: { ...domain, limits: { steps: 1, windowShare: 0.9 } }, decider });
		const neverDone: StateMachine<JsonObject> = {
			initial: () => Promise.resolve({ n: 0 }),
			questions: () => ({ a: { type: "bool", instructions: "go?", criteria: { true: "y", false: "n" } } }),
			transition: (state) => Promise.resolve({ n: Number(state["n"]) + 1 }),
		};
		const res = await ctx.session.run("capped", neverDone);
		expect(res.ended).toBe("step limit");
		expect(ctx.summary().ended).toBe("step limit");
	});
});

describe("SessionDomain CLI storage, totals and replay", () => {
	it("writes nested child sessions, sums all child requests in run.json and replays without calling the model", async () => {
		const work = await mkdtemp(join(tmpdir(), "switch-session-cli-"));
		try {
			const runner = runnerOf({
				name: "multi",
				version: "1.0.0",
				limits: { steps: 4, windowShare: 0.9 },
				caseId: (folder) => Promise.resolve(folder.split("/").at(-1) ?? "c"),
				async run(_folder, session) {
					const [p1, p2] = await Promise.all([
						session.run("p1", singleBoolMachine("q1", "first?")),
						session.run("p2", singleBoolMachine("q2", "second?")),
					]);
					return { p1: p1.state.prob, p2: p2.state.prob };
				},
			});
			const out = join(work, "run-1");
			const lines: string[] = [];
			const decider = fakeDecider((request) => {
				const [id] = Object.keys(request.decisionQuestions);
				return answered({ [id ?? "q"]: { type: "bool", probability: id === "q1" ? 0.91 : 0.12 } });
			});
			await runCases(runner, [join(work, "case-a")], decider, {
				out,
				concurrency: 2,
				progress: (line) => {
					lines.push(line);
				},
			});
			expect(lines.length).toBe(1);

			const runRecord = JSON.parse(await readFile(runFile(out), "utf8")) as {
				totals: { cases: number; failed: number; requests: number; usage: { totalTokens: number } };
			};
			expect(runRecord.totals.cases).toBe(1);
			expect(runRecord.totals.failed).toBe(0);
			expect(runRecord.totals.requests).toBe(2);
			expect(runRecord.totals.usage.totalTokens).toBeGreaterThan(0);

			const files = caseFiles(out, "case-a");
			const childResult = JSON.parse(await readFile(join(files.sessions, "p1", "result.json"), "utf8")) as {
				session: string;
				state: { prob: number };
			};
			expect(childResult.session).toBe("p1");
			expect(childResult.state.prob).toBe(0.91);

			const replayOut = join(work, "replay-1");
			const replayed = await replayCase(runner, join(work, "case-a"), files.trace, { out: replayOut });
			expect(replayed.thrown).toBeNull();
			expect(replayed.outcome).toEqual({ p1: 0.91, p2: 0.12 });
		} finally {
			await rm(work, { recursive: true, force: true });
		}
	});
});
