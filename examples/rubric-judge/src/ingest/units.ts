import type { UnitText } from "../case.ts";

/** Text as one unit, or as groups of `size` lines when it is longer. */
export function textUnits(text: string, label = "lines", size = 60): UnitText[] {
	const lines = text.split("\n");
	if (lines.length <= size) return [{ label: "all", text }];
	const units: UnitText[] = [];
	for (let start = 0; start < lines.length; start += size) {
		const end = Math.min(start + size, lines.length);
		units.push({ label: `${label} ${String(start + 1)}-${String(end)}`, text: lines.slice(start, end).join("\n") });
	}
	return units;
}

function lineCount(text: string): number {
	return text.split("\n").length;
}

function wouldOverflow(
	currentCount: number,
	currentLines: number,
	currentChars: number,
	block: string,
	maxLines: number,
	maxChars: number,
): boolean {
	if (currentCount === 0) return false;
	return currentLines + lineCount(block) > maxLines || currentChars + 1 + block.length > maxChars;
}

function fitsInSingleUnit(blocks: readonly string[], maxLines: number, maxChars: number): UnitText | null {
	const joined = blocks.join("\n");
	return lineCount(joined) <= maxLines && joined.length <= maxChars ? { label: "all", text: joined } : null;
}

/**
 * Groups complete blocks into units of up to `maxLines` lines and `maxChars` characters without ever splitting a
 * multi-line block (such as a fenced diff block) across two units.
 */
export function blockUnits(blocks: readonly string[], label = "lines", maxLines = 80, maxChars = 4000): UnitText[] {
	const nonEmpty = blocks.filter((block) => block.trim() !== "");
	const single = fitsInSingleUnit(nonEmpty, maxLines, maxChars);
	if (single !== null) return [single];
	const units: UnitText[] = [];
	let startLine = 1;
	let current: string[] = [];
	let currentLines = 0;
	let currentChars = 0;
	const flush = (): void => {
		const endLine = startLine + currentLines - 1;
		units.push({ label: `${label} ${String(startLine)}-${String(endLine)}`, text: current.join("\n") });
		startLine = endLine + 1;
		current = [];
		currentLines = 0;
		currentChars = 0;
	};
	for (const block of nonEmpty) {
		if (wouldOverflow(current.length, currentLines, currentChars, block, maxLines, maxChars)) flush();
		currentChars += block.length + Number(current.length > 0);
		current.push(block);
		currentLines += lineCount(block);
	}
	if (current.length > 0) flush();
	return units;
}

export const countWords = (units: readonly UnitText[]): number =>
	units.reduce((sum, unit) => sum + unit.text.split(/\s+/).filter(Boolean).length, 0);

/** Visible text of an HTML page: scripts and styles dropped, block ends as line breaks, entities decoded. */
export function htmlText(html: string): string {
	const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
	return html
		.replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
		.replace(/<br\s*\/?>|<\/(p|div|tr|li|h[1-6])>/gi, "\n")
		.replace(/<[^>]+>/g, " ")
		.replace(/&(#\d+|#x[\da-f]+|\w+);/gi, (match, name: string) => decodeEntity(name, entities) ?? match);
}

function decodeEntity(name: string, entities: Readonly<Record<string, string>>): string | undefined {
	if (name.startsWith("#x") || name.startsWith("#X")) return String.fromCodePoint(Number.parseInt(name.slice(2), 16));
	if (name.startsWith("#")) return String.fromCodePoint(Number.parseInt(name.slice(1), 10));
	return entities[name.toLowerCase()];
}
