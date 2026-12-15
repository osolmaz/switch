import type { Element } from "@xmldom/xmldom";
import type { UnitText } from "../case.ts";
import { children, elements, Package, R, REL, S, textOf } from "./ooxml.ts";
import { textUnits } from "./units.ts";

const MAX_ROWS = 2000;
const ERROR_VALUES = new Set(["#DIV/0!", "#REF!", "#NAME?", "#VALUE!", "#N/A", "#NUM!", "#NULL!"]);

export interface SpreadsheetFile {
	readonly units: UnitText[];
	/** Summary of formula counts and formula errors when the workbook contains formulas; null otherwise. */
	readonly formatting: string | null;
	/** Number of formula errors found across sheets. */
	readonly marks: number;
}

function columnIndex(reference: string): number {
	const letters = /^[A-Z]+/.exec(reference)?.[0] ?? "A";
	let index = 0;
	for (let position = 0; position < letters.length; position += 1)
		index = index * 26 + letters.charCodeAt(position) - 64;
	return index - 1;
}

function formulaOf(cell: Element): string {
	return (children(cell, S, "f")[0]?.textContent ?? "").trim();
}

function cachedValueOf(cell: Element, shared: readonly string[]): string {
	const type = cell.getAttribute("t");
	if (type === "inlineStr") return textOf(cell, S, "t");
	const value = children(cell, S, "v")[0]?.textContent ?? "";
	if (type === "s") return shared[Number(value)] ?? "";
	return value;
}

function cellValue(cell: Element, shared: readonly string[]): string {
	const cached = cachedValueOf(cell, shared);
	if (cached !== "") return cached;
	const formula = formulaOf(cell);
	return formula === "" ? "" : `=${formula}`;
}

function rowLine(row: Element, shared: readonly string[]): string | null {
	const values: string[] = [];
	for (const cell of children(row, S, "c")) {
		const value = cellValue(cell, shared);
		if (value !== "") values[columnIndex(cell.getAttribute("r") ?? "A")] = value;
	}
	if (values.length === 0) return null;
	const cells = Array.from({ length: values.length }, (_, column) => values[column] ?? "");
	return `row ${row.getAttribute("r") ?? "?"}: ${cells.join(" | ")}`;
}

function sheetRows(pkg: Package, part: string, shared: readonly string[]): string[] {
	const root = pkg.xml(part).documentElement;
	if (root === null) return [];
	const rows = elements(root, S, "row");
	const lines = rows.slice(0, MAX_ROWS).flatMap((row) => rowLine(row, shared) ?? []);
	if (rows.length > MAX_ROWS) lines.push("[more rows not shown]");
	return lines;
}

function sharedStrings(pkg: Package): string[] {
	if (!pkg.has("xl/sharedStrings.xml")) return [];
	const root = pkg.xml("xl/sharedStrings.xml").documentElement;
	return root === null ? [] : elements(root, S, "si").map((item) => textOf(item, S, "t"));
}

function sheetParts(pkg: Package): { name: string; part: string }[] {
	const workbook = pkg.xml("xl/workbook.xml").documentElement;
	const rels = pkg.xml("xl/_rels/workbook.xml.rels").documentElement;
	if (workbook === null || rels === null) return [];
	const targets = new Map(
		elements(rels, REL, "Relationship").map((rel) => [rel.getAttribute("Id"), rel.getAttribute("Target") ?? ""]),
	);
	return elements(workbook, S, "sheet").map((sheet) => {
		const target = targets.get(sheet.getAttributeNS(R, "id")) ?? "";
		return {
			name: sheet.getAttribute("name") ?? "sheet",
			part: target.startsWith("/") ? target.slice(1) : `xl/${target}`,
		};
	});
}

function cellIsError(cell: Element, shared: readonly string[]): boolean {
	if (cell.getAttribute("t") === "e") return true;
	return ERROR_VALUES.has(cachedValueOf(cell, shared).trim());
}

function sheetAudit(
	pkg: Package,
	name: string,
	part: string,
	shared: readonly string[],
): {
	formulas: number;
	errors: string[];
} {
	const root = pkg.xml(part).documentElement;
	if (root === null) return { formulas: 0, errors: [] };
	let formulas = 0;
	const errors: string[] = [];
	for (const cell of elements(root, S, "c")) {
		if (formulaOf(cell) !== "") formulas += 1;
		if (cellIsError(cell, shared)) {
			const ref = cell.getAttribute("r") ?? "?";
			errors.push(`${name}!${ref}: ${cachedValueOf(cell, shared)}`);
		}
	}
	return { formulas, errors };
}

/** True when any worksheet cell has a formula `<f>` whose cached value `<v>` is missing or empty. */
export function hasUncachedFormulas(bytes: Uint8Array): boolean {
	const pkg = new Package(bytes);
	for (const { part } of sheetParts(pkg)) {
		const root = pkg.xml(part).documentElement;
		if (root === null) continue;
		for (const cell of elements(root, S, "c")) {
			if (formulaOf(cell) !== "" && (children(cell, S, "v")[0]?.textContent ?? "").trim() === "") return true;
		}
	}
	return false;
}

/** Each sheet's non-empty rows, with formula counts and any formula errors summarized in `formatting`. */
export function inspectXlsx(bytes: Uint8Array): SpreadsheetFile {
	const pkg = new Package(bytes);
	const shared = sharedStrings(pkg);
	const sheets = sheetParts(pkg);
	const units = sheets.flatMap(({ name, part }) =>
		textUnits(sheetRows(pkg, part, shared).join("\n"), `sheet ${name} rows`, 120).map((unit) => ({
			label: unit.label === "all" ? `sheet ${name}` : unit.label,
			text: unit.text,
		})),
	);
	let formulas = 0;
	const errors: string[] = [];
	for (const { name, part } of sheets) {
		const audit = sheetAudit(pkg, name, part, shared);
		formulas += audit.formulas;
		errors.push(...audit.errors);
	}
	if (formulas === 0 && errors.length === 0) return { units, formatting: null, marks: 0 };
	const lines = [
		`Sheets: ${sheets.map((s) => s.name).join(", ")}.`,
		`Formulas: ${String(formulas)}; formula errors: ${String(errors.length)}.`,
		...errors.slice(0, 40).map((entry) => `  error: ${entry}`),
	];
	return { units, formatting: lines.join("\n"), marks: errors.length };
}

/** Each sheet's non-empty rows, with cell values placed in their columns. */
export function readXlsx(bytes: Uint8Array): UnitText[] {
	return inspectXlsx(bytes).units;
}
