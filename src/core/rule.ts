import { z } from "zod";

/**
 * A composable boolean expression over named leaf checks.
 *
 * A string names a leaf check. `all`, `any` and `atLeast` run their branches in parallel; `if`/`then` runs `if` first
 * and skips `then` when `if` is false.
 */
export type Rule =
	| string
	| { readonly all: readonly Rule[] }
	| { readonly any: readonly Rule[] }
	| { readonly not: Rule }
	| { readonly if: Rule; readonly then: Rule }
	| { readonly atLeast: number; readonly of: readonly Rule[] };

/** Strict zod schema for a recursive {@link Rule}. */
export const ruleSchema: z.ZodType<Rule> = z.lazy(() =>
	z.union([
		z.string().min(1),
		z.object({ all: z.array(ruleSchema).min(1) }).strict(),
		z.object({ any: z.array(ruleSchema).min(1) }).strict(),
		z.object({ not: ruleSchema }).strict(),
		z.object({ if: ruleSchema, then: ruleSchema }).strict(),
		z.object({ atLeast: z.number().int().nonnegative(), of: z.array(ruleSchema).min(1) }).strict(),
	]),
);

function childRules(rule: Exclude<Rule, string>): readonly Rule[] {
	if ("all" in rule) return rule.all;
	if ("any" in rule) return rule.any;
	if ("not" in rule) return [rule.not];
	if ("if" in rule) return [rule.if, rule.then];
	return rule.of;
}

function collectLeaves(rule: Rule, seen: Set<string>): void {
	if (typeof rule === "string") {
		seen.add(rule);
		return;
	}
	for (const child of childRules(rule)) collectLeaves(child, seen);
}

/** Unique leaf ids referenced by `rule`, in order of first appearance. */
export function ruleLeaves(rule: Rule): string[] {
	const seen = new Set<string>();
	collectLeaves(rule, seen);
	return [...seen];
}

/**
 * Evaluates `rule` against an async leaf checker.
 *
 * Each leaf id is checked at most once (memoized for the duration of this evaluation). Independent branches inside
 * `all`, `any` and `atLeast` run in parallel; `if`/`then` evaluates `if` first and returns `true` without calling
 * `then` when `if` is false.
 */
export function evaluateRule(rule: Rule, check: (id: string) => Promise<boolean>): Promise<boolean> {
	const memo = new Map<string, Promise<boolean>>();
	const evalLeaf = (id: string): Promise<boolean> => {
		const cached = memo.get(id);
		if (cached !== undefined) return cached;
		const pending = check(id);
		memo.set(id, pending);
		return pending;
	};
	const evalNode = async (node: Rule): Promise<boolean> => {
		if (typeof node === "string") return evalLeaf(node);
		if ("all" in node) return (await Promise.all(node.all.map(evalNode))).every(Boolean);
		if ("any" in node) return (await Promise.all(node.any.map(evalNode))).some(Boolean);
		if ("not" in node) return !(await evalNode(node.not));
		if ("if" in node) return (await evalNode(node.if)) ? evalNode(node.then) : true;
		const results = await Promise.all(node.of.map(evalNode));
		return results.filter(Boolean).length >= node.atLeast;
	};
	return evalNode(rule);
}
