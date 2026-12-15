import {
	type Answers,
	type BoolQuestion,
	evaluateRule,
	estimateTokens,
	type JsonObject,
	type Rule,
	type SessionContext,
	type StateMachine,
} from "@osolmaz/switch";
import type { CaseFile, CheckPart, Item, ItemCheck, JudgeCase } from "./case.ts";
import type { JudgeDefinition } from "./definition.ts";
import { judgeMachine } from "./index.ts";
import { combine } from "./judge.ts";
import type { CaseFolder } from "./state.ts";
import { fitEvidence } from "./view.ts";

interface ChunkUnit {
	readonly source: string;
	readonly text: string;
}

const stripPrefix = (path: string): string => path.replace(/^(?:output|documents)\//, "");
const baseOf = (path: string): string => path.split("/").at(-1) ?? path;
const stemOf = (name: string): string => {
	const dot = name.lastIndexOf(".");
	return (dot > 0 ? name.slice(0, dot) : name).toLowerCase();
};

/** Returns files visible under `definition.documents` (answer-only when `false`). */
export function visibleFiles(definition: JudgeDefinition, files: readonly CaseFile[]): CaseFile[] {
	return definition.documents === false ? files.filter((file) => file.role === "answer") : [...files];
}

function fileMatches(file: CaseFile, wanted: string): boolean {
	const target = wanted.toLowerCase();
	const rel = stripPrefix(file.path).toLowerCase();
	const base = baseOf(file.path).toLowerCase();
	if (file.path.toLowerCase() === target || rel === target || base === target) return true;
	return stemOf(base) === stemOf(baseOf(wanted));
}

/** Filters `files` to those named by `wanted` (`null`/`undefined` keeps all files). */
export function selectFiles(files: readonly CaseFile[], wanted: readonly string[] | null | undefined): CaseFile[] {
	if (wanted === undefined || wanted === null) return [...files];
	return files.filter((file) => wanted.some((name) => fileMatches(file, name)));
}

function filePartUnits(file: CaseFile, part: CheckPart): ChunkUnit[] {
	if (part === "comments") {
		return (file.comments ?? [])
			.filter((comment) => comment.trim() !== "")
			.map((comment, index) => ({ source: `${file.path} comment ${String(index + 1)}`, text: comment }));
	}
	if (part === "formatting") {
		return file.formatting !== null && file.formatting.trim() !== ""
			? [{ source: `${file.path} formatting`, text: file.formatting }]
			: [];
	}
	return file.units.map((unit) => ({ source: `${file.path} (${unit.label})`, text: unit.text }));
}

/** Extracts text units for the requested file `part` (`text`, `comments`, or `formatting`). */
export function partUnits(files: readonly CaseFile[], part: CheckPart = "text"): ChunkUnit[] {
	return files.flatMap((file) => filePartUnits(file, part));
}

function chunkEnd(units: readonly ChunkUnit[], start: number, maxChars: number): number {
	let end = start;
	let size = 0;
	while (end < units.length) {
		const unit = units[end];
		if (unit === undefined || (end > start && size + unit.text.length > maxChars)) break;
		size += unit.text.length;
		end += 1;
	}
	return end;
}

/**
 * Groups `units` into chunks whose total text length stays within `maxChars`, carrying `overlapUnits` trailing units
 * onto the next chunk. A single unit longer than `maxChars` gets a chunk of its own.
 */
export function chunkUnits(units: readonly ChunkUnit[], maxChars: number, overlapUnits = 1): ChunkUnit[][] {
	const chunks: ChunkUnit[][] = [];
	for (let start = 0; start < units.length;) {
		const end = chunkEnd(units, start, maxChars);
		chunks.push(units.slice(start, end));
		if (end >= units.length) break;
		const overlap = Math.min(overlapUnits, end - start - 1);
		const candidate = end - overlap;
		start = overlap > 0 && chunkEnd(units, candidate, maxChars) > end ? candidate : end;
	}
	return chunks;
}

interface DirectState extends JsonObject {
	readonly probability: number | null;
}

/** A one-step state machine that asks one boolean sub-check against fixed evidence units. */
function directCheckMachine(
	definition: JudgeDefinition,
	request: string,
	check: ItemCheck,
	evidence: readonly ChunkUnit[],
): StateMachine<DirectState> {
	const question: BoolQuestion = {
		type: "bool",
		instructions: check.instructions,
		criteria: { true: check.yes, false: check.no },
	};
	return {
		initial: () => Promise.resolve({ probability: null }),
		questions: (state) => (state.probability === null ? { [check.id]: question } : {}),
		transition: (_state, answers: Answers) => {
			const answer = answers[check.id];
			const probability = answer?.type === "bool" ? answer.probability : 0;
			return Promise.resolve({ probability });
		},
		view: (_state, tokens, charsPerToken) => {
			const base = { request };
			const after = {
				process: definition.texts.process,
				stage: definition.texts.check,
				rules: definition.texts.rules,
			};
			const room = tokens - estimateTokens({ ...base, ...after }, charsPerToken);
			const fitted = fitEvidence(evidence, room, charsPerToken).map(({ source, text }) => ({ source, text }));
			return Promise.resolve({ decisionState: { ...base, evidence: fitted, ...after } });
		},
	};
}

/** Runs one sub-check across chunked units in parallel and returns the maximum probability. */
async function runChunkedCheck(
	definition: JudgeDefinition,
	folder: CaseFolder,
	item: Item,
	check: ItemCheck,
	units: readonly ChunkUnit[],
	session: SessionContext,
): Promise<number> {
	if (units.length === 0) return 0;
	const maxChars = definition.chunking?.maxChars ?? Number.MAX_SAFE_INTEGER;
	const overlapUnits = definition.chunking?.overlapUnits ?? 1;
	const chunks = chunkUnits(units, maxChars, overlapUnits);
	const probs = await Promise.all(
		chunks.map(async (chunk, index) => {
			const name =
				chunks.length === 1 ? `${item.id}__${check.id}` : `${item.id}__${check.id}__c${String(index + 1)}`;
			const machine = directCheckMachine(definition, folder.case.request, check, chunk);
			const result = await session.run(name, machine);
			return result.state.probability ?? 0;
		}),
	);
	return Math.max(...probs);
}

/** Runs one sub-check using the full exploring `judgeMachine` scoped to `files`. */
async function runExploringCheck(
	definition: JudgeDefinition,
	folder: CaseFolder,
	item: Item,
	check: ItemCheck,
	files: readonly CaseFile[],
	session: SessionContext,
): Promise<number> {
	const checkDef: JudgeDefinition = {
		...definition,
		scope: "rubric",
		questions: [
			{
				id: "check",
				counts: "for",
				instructions: `${check.instructions} ({item})`,
				yes: check.yes,
				no: check.no,
			},
		],
	};
	const singleCase: JudgeCase = {
		...folder.case,
		items: [{ id: item.id, category: item.category, text: check.instructions }],
		files: [...files],
	};
	const result = await session.run(`${item.id}__${check.id}`, judgeMachine(checkDef, { ...folder, case: singleCase }));
	return result.state.checks?.[`${item.id}/check`] ?? 0;
}

async function runItemCheck(
	definition: JudgeDefinition,
	folder: CaseFolder,
	item: Item,
	check: ItemCheck,
	available: readonly CaseFile[],
	session: SessionContext,
): Promise<number> {
	const scoped = selectFiles(available, check.files);
	if (check.files !== undefined && check.files !== null && scoped.length === 0) return 0;
	const part = check.part ?? "text";
	if (part !== "text" || definition.chunking !== undefined) {
		return runChunkedCheck(definition, folder, item, check, partUnits(scoped, part), session);
	}
	return runExploringCheck(definition, folder, item, check, scoped, session);
}

interface ItemEvaluation {
	readonly id: string;
	readonly verdict: number | null;
	readonly checks?: Readonly<Record<string, number>>;
}

async function evaluateCheckedItem(
	definition: JudgeDefinition,
	folder: CaseFolder,
	item: Item,
	checks: readonly ItemCheck[],
	available: readonly CaseFile[],
	session: SessionContext,
): Promise<ItemEvaluation> {
	const threshold = definition.threshold ?? 0.5;
	const byId = new Map(checks.map((check) => [check.id, check]));
	const scores: Record<string, number> = {};
	const rule: Rule = item.rule ?? { all: checks.map((check) => check.id) };
	const passed = await evaluateRule(rule, async (id) => {
		const check = byId.get(id);
		if (check === undefined) throw new Error(`item ${item.id} rule references unknown check "${id}"`);
		const prob = await runItemCheck(definition, folder, item, check, available, session);
		scores[id] = prob;
		return prob >= threshold;
	});
	return { id: item.id, verdict: passed ? 1 : 0, checks: scores };
}

async function evaluateProseItem(
	definition: JudgeDefinition,
	folder: CaseFolder,
	item: Item,
	available: readonly CaseFile[],
	session: SessionContext,
): Promise<ItemEvaluation> {
	const singleDef: JudgeDefinition = { ...definition, scope: "rubric" };
	const singleCase: JudgeCase = { ...folder.case, items: [item], files: [...available] };
	const result = await session.run(item.id, judgeMachine(singleDef, { ...folder, case: singleCase }));
	const verdict = result.state.checks === null ? null : combine(definition, item.id, result.state.checks);
	return { id: item.id, verdict };
}

/**
 * Runs every item of `folder` in parallel through `session`. Items with `checks` use `evaluateRule` (with per-check
 * file/part scoping and optional chunking); plain prose items run one independent exploring session per item.
 */
export async function runRubricCase(
	definition: JudgeDefinition,
	folder: CaseFolder,
	session: SessionContext,
): Promise<JsonObject> {
	const available = visibleFiles(definition, folder.case.files);
	const results = await Promise.all(
		folder.case.items.map((item) =>
			item.checks === undefined
				? evaluateProseItem(definition, folder, item, available, session)
				: evaluateCheckedItem(definition, folder, item, item.checks, available, session),
		),
	);
	const failed = results.some((item) => item.verdict === null);
	const verdicts = failed ? null : Object.fromEntries(results.map((item) => [item.id, item.verdict ?? 0]));
	const checkScores = Object.fromEntries(
		results.flatMap((item) => (item.checks === undefined ? [] : [[item.id, item.checks] as const])),
	);
	return Object.keys(checkScores).length === 0 ? { verdicts } : { verdicts, checks: checkScores };
}
