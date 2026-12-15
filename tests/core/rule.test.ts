import { describe, expect, it } from "vitest";
import { evaluateRule, type Rule, ruleLeaves, ruleSchema } from "../../src/core/index.ts";

describe("ruleSchema and ruleLeaves", () => {
	it("parses recursive rules and lists unique leaf ids in traversal order", () => {
		const rule: Rule = ruleSchema.parse({
			all: ["a", { any: ["b", { not: "c" }] }, { if: "a", then: { atLeast: 2, of: ["d", "e", "b"] } }],
		});
		expect(ruleLeaves(rule)).toEqual(["a", "b", "c", "d", "e"]);
	});

	it("rejects empty leaf ids, empty branch lists, negative thresholds and extra keys", () => {
		expect(() => ruleSchema.parse("")).toThrow();
		expect(() => ruleSchema.parse({ all: [] })).toThrow();
		expect(() => ruleSchema.parse({ any: [] })).toThrow();
		expect(() => ruleSchema.parse({ atLeast: -1, of: ["a"] })).toThrow();
		expect(() => ruleSchema.parse({ all: ["a"], extra: true })).toThrow();
	});
});

describe("evaluateRule", () => {
	it("evaluates leaf, all, any, not and atLeast rules", async () => {
		const values: Readonly<Record<string, boolean>> = { a: true, b: false, c: true };
		const check = (id: string) => Promise.resolve(values[id] ?? false);

		expect(await evaluateRule("a", check)).toBe(true);
		expect(await evaluateRule("b", check)).toBe(false);
		expect(await evaluateRule({ all: ["a", "c"] }, check)).toBe(true);
		expect(await evaluateRule({ all: ["a", "b"] }, check)).toBe(false);
		expect(await evaluateRule({ any: ["b", "c"] }, check)).toBe(true);
		expect(await evaluateRule({ any: ["b"] }, check)).toBe(false);
		expect(await evaluateRule({ not: "b" }, check)).toBe(true);
		expect(await evaluateRule({ not: "a" }, check)).toBe(false);
		expect(await evaluateRule({ atLeast: 2, of: ["a", "b", "c"] }, check)).toBe(true);
		expect(await evaluateRule({ atLeast: 3, of: ["a", "b", "c"] }, check)).toBe(false);
		expect(await evaluateRule({ atLeast: 0, of: ["b"] }, check)).toBe(true);
	});

	it("evaluates if/then lazily, skipping then when if is false", async () => {
		const called: string[] = [];
		const skipped = await evaluateRule({ if: "trigger", then: "follow" }, (id) => {
			called.push(id);
			return Promise.resolve(false);
		});
		expect(skipped).toBe(true);
		expect(called).toEqual(["trigger"]);

		called.length = 0;
		const ran = await evaluateRule({ if: "trigger", then: "follow" }, (id) => {
			called.push(id);
			return Promise.resolve(id === "trigger");
		});
		expect(ran).toBe(false);
		expect(called).toEqual(["trigger", "follow"]);
	});

	it("memoizes repeated leaf ids and fans out independent branches in parallel", async () => {
		const counts = new Map<string, number>();
		let inFlight = 0;
		let peak = 0;
		const passed = await evaluateRule({ all: ["x", "y", { any: ["x", "z"] }] }, async (id) => {
			counts.set(id, (counts.get(id) ?? 0) + 1);
			inFlight += 1;
			peak = Math.max(peak, inFlight);
			await new Promise((resolve) => setTimeout(resolve, 10));
			inFlight -= 1;
			return true;
		});
		expect(passed).toBe(true);
		expect(peak).toBeGreaterThanOrEqual(2);
		expect(counts.get("x")).toBe(1);
		expect(counts.get("y")).toBe(1);
		expect(counts.get("z")).toBe(1);
	});
});
