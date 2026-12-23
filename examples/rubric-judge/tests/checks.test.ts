import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSessionContext, PICK_ID } from "@osolmaz/switch";
import { caseFiles, replayCase, runCases, runFile } from "@osolmaz/switch/cli";
import { answered, fakeDecider } from "@osolmaz/switch/testing";
import { describe, expect, it } from "vitest";
import {
	caseSchema,
	chunkUnits,
	DEFAULT_JUDGE,
	type JudgeDefinition,
	loadJudge,
	partUnits,
	rubricJudge,
	runRubricCase,
	selectFiles,
} from "../src/index.ts";
import { ingestCase } from "../src/ingest/ingest.ts";
import { rubricJudgeSetup } from "../src/setup.ts";
import { file, folderOf, judgeCase } from "./helpers/cases.ts";

const judge = await loadJudge(DEFAULT_JUDGE);
const itemJudgePath = fileURLToPath(new URL("../judges/answer-only-by-item.json", import.meta.url));
const chunkedJudgePath = fileURLToPath(new URL("../judges/answer-only-chunked-16k.json", import.meta.url));
const answerOnly = (await loadJudge(itemJudgePath)).definition;
const answerOnlyChunked = (await loadJudge(chunkedJudgePath)).definition;

describe("file selection, parts and unit chunking", () => {
	it("matches files by full path, relative path, basename or stem", () => {
		const files = [
			file("a1", "output/memo.docx", "answer", ["Memo body"]),
			file("a2", "output/sub/sheet.xlsx", "answer", ["Sheet body"]),
		];
		expect(selectFiles(files, null)).toHaveLength(2);
		expect(selectFiles(files, ["memo.docx"]).map((f) => f.id)).toEqual(["a1"]);
		expect(selectFiles(files, ["memo.md"]).map((f) => f.id)).toEqual(["a1"]);
		expect(selectFiles(files, ["sub/sheet.xlsx"]).map((f) => f.id)).toEqual(["a2"]);
		expect(selectFiles(files, ["missing.docx"])).toEqual([]);
	});

	it("extracts text, comments and formatting parts cleanly", () => {
		const f = file("a1", "output/memo.docx", "answer", ["Body text."], {
			units: [{ label: "part 1", text: "Body text.", pages: [] }],
			comments: ["First note", "  ", "Second note"],
			formatting: "Tracked insertions: 1.",
		});
		expect(partUnits([f], "text")).toEqual([{ source: "output/memo.docx (part 1)", text: "Body text." }]);
		expect(partUnits([f], "comments")).toEqual([
			{ source: "output/memo.docx comment 1", text: "First note" },
			{ source: "output/memo.docx comment 2", text: "Second note" },
		]);
		expect(partUnits([f], "formatting")).toEqual([
			{ source: "output/memo.docx formatting", text: "Tracked insertions: 1." },
		]);
	});

	it("chunks units by maxChars with unit overlap and keeps oversized units intact", () => {
		const units = [
			{ source: "u1", text: "aaaaa" },
			{ source: "u2", text: "bbbbb" },
			{ source: "u3", text: "ccccc" },
			{ source: "u4", text: "dddddddddd" },
		];
		const chunks = chunkUnits(units, 10, 1);
		expect(chunks.map((chunk) => chunk.map((u) => u.source))).toEqual([["u1", "u2"], ["u2", "u3"], ["u4"]]);
		expect(chunkUnits([], 10, 1)).toEqual([]);
	});
});

describe("runRubricCase with checks, rules and chunking", () => {
	it("evaluates compound rules (all, not, lazy if/then), file scoping and chunk max-pooling", async () => {
		const called: string[] = [];
		const decider = fakeDecider((request) => {
			const [id] = Object.keys(request.decisionQuestions);
			const key = id ?? "q";
			called.push(key);
			const text = JSON.stringify(request.decisionState);
			if (key === "has-date")
				return answered({ [key]: { type: "bool", probability: text.includes("June 16") ? 0.92 : 0.1 } });
			if (key === "bad-claim") return answered({ [key]: { type: "bool", probability: 0.08 } });
			if (key === "mentions-tax") return answered({ [key]: { type: "bool", probability: 0.15 } });
			if (key === "explains-tax") return answered({ [key]: { type: "bool", probability: 0.01 } });
			if (key === "has-comment") return answered({ [key]: { type: "bool", probability: 0.88 } });
			return answered({ [key]: { type: "bool", probability: 0.9 } });
		});
		const chunkedDef: JudgeDefinition = { ...answerOnly, chunking: { maxChars: 25, overlapUnits: 1 } };
		const testCase = judgeCase({
			files: [
				file("a1", "output/memo.docx", "answer", ["Intro section text here.", "Deadline is June 16."], {
					comments: ["Please confirm the deadline."],
				}),
			],
			items: [
				{
					id: "C1",
					category: "substance",
					text: "Deadline and no bad claim and conditional tax rule",
					checks: [
						{ id: "has-date", files: ["memo.docx"], instructions: "Gives June 16?", yes: "Yes", no: "No" },
						{ id: "bad-claim", files: ["memo.docx"], instructions: "Makes bad claim?", yes: "Yes", no: "No" },
						{ id: "mentions-tax", files: ["memo.docx"], instructions: "Mentions tax?", yes: "Yes", no: "No" },
						{ id: "explains-tax", files: ["memo.docx"], instructions: "Explains tax?", yes: "Yes", no: "No" },
					],
					rule: { all: ["has-date", { not: "bad-claim" }, { if: "mentions-tax", then: "explains-tax" }] },
				},
				{
					id: "C2",
					category: "comments",
					text: "Comment present",
					checks: [
						{
							id: "has-comment",
							files: ["memo.docx"],
							part: "comments",
							instructions: "Has comment?",
							yes: "Y",
							no: "N",
						},
					],
				},
				{
					id: "C3",
					category: "missing",
					text: "Missing required file fails without model calls",
					checks: [{ id: "sheet-check", files: ["workbook.xlsx"], instructions: "In sheet?", yes: "Y", no: "N" }],
				},
			],
		});
		const ctx = createSessionContext({ domain: rubricJudge(judge), decider, caseId: testCase.id });
		const outcome = await runRubricCase(chunkedDef, folderOf(testCase), ctx.session);
		expect(outcome).toEqual({
			verdicts: { C1: 1, C2: 1, C3: 0 },
			checks: {
				C1: { "has-date": 0.92, "bad-claim": 0.08, "mentions-tax": 0.15 },
				C2: { "has-comment": 0.88 },
				C3: { "sheet-check": 0 },
			},
		});
		// Conditional "then" check and missing-file check must never call the model.
		expect(called).not.toContain("explains-tax");
		expect(called).not.toContain("sheet-check");
		expect(answerOnlyChunked.chunking).toEqual({ maxChars: 16000, overlapUnits: 1 });
		expect(answerOnlyChunked.documents).toBe(false);
	});

	it("runs exploring sub-checks when chunking is unset and fails immediately on absent comments", async () => {
		const decider = fakeDecider((request) => {
			if (PICK_ID in request.decisionQuestions) {
				return answered({ [PICK_ID]: { type: "choice", choice: "A", probabilities: { A: 1 }, confidence: 1 } });
			}
			const [id] = Object.keys(request.decisionQuestions);
			return answered({ [id ?? "q"]: { type: "bool", probability: 0.85 } });
		});
		const testCase = judgeCase({
			files: [file("a1", "output/memo.md", "answer", ["Memo content."], { comments: [] })],
			items: [
				{
					id: "E1",
					category: "substance",
					text: "Explore text",
					checks: [{ id: "explore-q", files: ["memo.md"], instructions: "Answer ok?", yes: "Y", no: "N" }],
				},
				{
					id: "E2",
					category: "comments",
					text: "No comments",
					checks: [{ id: "no-comments", part: "comments", instructions: "Comment?", yes: "Y", no: "N" }],
				},
			],
		});
		const ctx = createSessionContext({ domain: rubricJudge(judge), decider, caseId: testCase.id });
		const outcome = await runRubricCase(answerOnly, folderOf(testCase), ctx.session);
		expect(outcome).toEqual({
			verdicts: { E1: 1, E2: 0 },
			checks: { E1: { "explore-q": 0.85 }, E2: { "no-comments": 0 } },
		});
	});
});

describe("parallel item-scope harness and ingest validation", () => {
	it("ingests checks and rules, runs item-scoped judge in parallel child sessions, and replays cleanly", async () => {
		const work = await mkdtemp(join(tmpdir(), "rubric-checks-cli-"));
		try {
			const input = join(work, "input");
			const caseDir = join(work, "case");
			await mkdir(join(input, "answer"), { recursive: true });
			await writeFile(join(input, "request.md"), "Draft a short summary.");
			await writeFile(join(input, "answer", "summary.md"), "The deadline is June 16.");
			await writeFile(
				join(input, "rubric.json"),
				JSON.stringify({
					items: [
						{ id: "R1", category: "substance", text: "States the deadline." },
						{
							id: "R2",
							category: "substance",
							text: "States June 16 in summary.md.",
							checks: [
								{
									id: "date",
									files: ["summary.md"],
									instructions: "States June 16?",
									yes: "Mentions June 16",
									no: "Missing or wrong date",
								},
							],
							rule: "date",
						},
					],
				}),
			);
			const ingested = await ingestCase(input, caseDir, { id: "sample-1" });
			expect(caseSchema.parse(ingested).items[1]?.checks?.[0]?.id).toBe("date");

			const runner = await rubricJudgeSetup(itemJudgePath);
			const out = join(work, "run");
			const lines: string[] = [];
			const decider = fakeDecider((request) => {
				if (PICK_ID in request.decisionQuestions) {
					return answered({ [PICK_ID]: { type: "choice", choice: "A", probabilities: { A: 1 }, confidence: 1 } });
				}
				return answered(
					Object.fromEntries(
						Object.keys(request.decisionQuestions).map((id) => [
							id,
							{ type: "bool", probability: id.endsWith("/misses") ? 0.1 : 0.9 },
						]),
					),
				);
			});
			await runCases(runner, [caseDir], decider, {
				out,
				concurrency: 4,
				progress: (line) => {
					lines.push(line);
				},
			});
			expect(lines.length).toBe(1);

			const files = caseFiles(out, "sample-1");
			const record = JSON.parse(await readFile(files.result, "utf8")) as {
				outcome: { verdicts: Record<string, number> };
			};
			expect(record.outcome.verdicts).toEqual({ R1: 0.9, R2: 1 });
			const runRec = JSON.parse(await readFile(runFile(out), "utf8")) as { totals: { requests: number } };
			expect(runRec.totals.requests).toBeGreaterThanOrEqual(2);

			const replayed = await replayCase(runner, caseDir, files.trace, { out: join(work, "replay") });
			expect(replayed.thrown).toBeNull();
			expect(replayed.outcome).toEqual(record.outcome);
		} finally {
			await rm(work, { recursive: true, force: true });
		}
	});

	it("rejects rubric items whose rule references an unknown check id", () => {
		expect(() =>
			caseSchema.parse(
				judgeCase({
					items: [
						{
							id: "BAD",
							category: null,
							text: "Bad rule",
							checks: [{ id: "only", instructions: "ok?", yes: "y", no: "n" }],
							rule: { all: ["only", "missing"] },
						},
					],
				}),
			),
		).toThrow(/unknown|defined check ids/);
	});
});
