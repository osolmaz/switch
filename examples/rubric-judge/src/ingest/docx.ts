import type { Element } from "@xmldom/xmldom";
import type { UnitText } from "../case.ts";
import { children, elementChildren, elements, MC, Package, squash, textOf, W } from "./ooxml.ts";
import { blockUnits } from "./units.ts";

export interface WordFile {
	readonly units: UnitText[];
	/** Tracked changes, comments, layout metrics and runs with direct formatting, as text for the judge. */
	readonly formatting: string;
	/** Comment entries extracted from `word/comments.xml`, with author and anchored text when present. */
	readonly comments: string[];
	/** The number of tracked changes, visual strikethroughs and comments. */
	readonly marks: number;
}

interface RevisionFlags {
	inserted: boolean;
	deleted: boolean;
	movedFrom: boolean;
	movedTo: boolean;
	visualStrike: boolean;
}

interface EvaluatedText {
	readonly before: string;
	readonly after: string;
	readonly flags: RevisionFlags;
}

const LISTED = { changes: 60, comments: 40, runs: 120 } as const;
const MARKS = ["b", "i", "u", "strike", "highlight"] as const;
const SKIP_W_TAGS = new Set(["pPr", "rPr", "instrText", "rPrChange", "pPrChange", "sectPrChange", "tblPrChange"]);
const INS_TAGS = new Set(["ins", "moveTo"]);
const DEL_TAGS = new Set(["del", "moveFrom"]);
const NOTE_SEPARATORS = new Set(["separator", "continuationseparator", "continuationnotice"]);
const TRANSPARENT_CONTAINERS = new Set(["customXml", "sdtContent", "ins", "smartTag"]);
const HEADER_FOOTER = /^word\/(header|footer)(\d*)\.xml$/;
const ANCHOR_MAX_CHARS = 80;
const TWIPS_PER_CM = 567;
const AUTO_LINE_UNIT = 240;

const emptyFlags = (): RevisionFlags => ({
	inserted: false,
	deleted: false,
	movedFrom: false,
	movedTo: false,
	visualStrike: false,
});

const mergeFlags = (target: RevisionFlags, source: RevisionFlags): void => {
	target.inserted = target.inserted || source.inserted;
	target.deleted = target.deleted || source.deleted;
	target.movedFrom = target.movedFrom || source.movedFrom;
	target.movedTo = target.movedTo || source.movedTo;
	target.visualStrike = target.visualStrike || source.visualStrike;
};

const attribute = (element: Element | undefined, name: string): string | null =>
	element?.getAttributeNS(W, name) ?? null;

const isWord = (element: Element, name: string): boolean => element.namespaceURI === W && element.localName === name;

const isFallback = (element: Element): boolean => element.namespaceURI === MC && element.localName === "Fallback";

const isWordIn = (element: Element, names: ReadonlySet<string>): boolean =>
	element.namespaceURI === W && element.localName !== null && names.has(element.localName);

const isOnOffEnabled = (element: Element | undefined): boolean => {
	if (element === undefined) return false;
	const value = (attribute(element, "val") ?? "true").trim().toLowerCase();
	return !["0", "false", "off", "none"].includes(value);
};

const isStrikeOn = (runProperties: Element | undefined): boolean =>
	runProperties !== undefined &&
	(isOnOffEnabled(children(runProperties, W, "strike")[0]) ||
		isOnOffEnabled(children(runProperties, W, "dstrike")[0]));

const hasParagraphMarkDelete = (paragraph: Element): boolean => {
	const pPr = children(paragraph, W, "pPr")[0];
	const rPr = pPr === undefined ? undefined : children(pPr, W, "rPr")[0];
	return rPr !== undefined && (children(rPr, W, "del").length > 0 || children(rPr, W, "moveFrom").length > 0);
};

const paragraphStyle = (paragraph: Element): string | null => {
	const pPr = children(paragraph, W, "pPr")[0];
	return pPr === undefined ? null : attribute(children(pPr, W, "pStyle")[0], "val");
};

const normalizeInline = (text: string): string => text.replace(/[ \t]{2,}/g, " ").trim();

const RUN_CONTROLS: Readonly<Record<string, string>> = { tab: "\t", br: "\n", cr: "\n" };

function runChildPiece(sub: Element): { text: string; deletedOnly: boolean } | null {
	if (sub.namespaceURI !== W || sub.localName === null) return null;
	if (sub.localName === "t" || sub.localName === "delText")
		return { text: sub.textContent ?? "", deletedOnly: sub.localName === "delText" };
	const control = RUN_CONTROLS[sub.localName];
	return control === undefined ? null : { text: control, deletedOnly: false };
}

function readRunText(run: Element, beforeVisible: boolean, afterVisible: boolean): { before: string; after: string } {
	const before: string[] = [];
	const after: string[] = [];
	for (const sub of elementChildren(run)) {
		const piece = runChildPiece(sub);
		if (piece === null) continue;
		if (beforeVisible) before.push(piece.text);
		if (afterVisible && !piece.deletedOnly) after.push(piece.text);
	}
	return { before: before.join(""), after: after.join("") };
}

interface WalkBuffers {
	readonly before: string[];
	readonly after: string[];
	readonly flags: RevisionFlags;
}

function walkRun(run: Element, beforeVisible: boolean, afterVisible: boolean, out: WalkBuffers): void {
	const { before, after } = readRunText(run, beforeVisible, afterVisible);
	const struck = isStrikeOn(children(run, W, "rPr")[0]);
	if (struck && beforeVisible && afterVisible && (before !== "" || after !== "")) {
		out.flags.visualStrike = true;
		out.before.push(before);
		out.after.push(`[VISUAL STRIKETHROUGH ONLY: ${after}]`);
		return;
	}
	if (before !== "") out.before.push(before);
	if (after !== "") out.after.push(after);
}

function walkRevisionElement(child: Element, beforeVisible: boolean, afterVisible: boolean, out: WalkBuffers): boolean {
	if (isWordIn(child, INS_TAGS)) {
		out.flags.inserted = true;
		out.flags.movedTo = out.flags.movedTo || child.localName === "moveTo";
		walkRevisions(child, false, afterVisible, out);
		return true;
	}
	if (isWordIn(child, DEL_TAGS)) {
		out.flags.deleted = true;
		out.flags.movedFrom = out.flags.movedFrom || child.localName === "moveFrom";
		walkRevisions(child, beforeVisible, false, out);
		return true;
	}
	return false;
}

function walkChild(child: Element, beforeVisible: boolean, afterVisible: boolean, out: WalkBuffers): void {
	if (isFallback(child) || isWordIn(child, SKIP_W_TAGS)) return;
	if (child.namespaceURI === MC && child.localName === "AlternateContent") {
		const choice = children(child, MC, "Choice")[0];
		if (choice !== undefined) walkRevisions(choice, beforeVisible, afterVisible, out);
		return;
	}
	if (isWord(child, "r")) {
		walkRun(child, beforeVisible, afterVisible, out);
		return;
	}
	if (!walkRevisionElement(child, beforeVisible, afterVisible, out)) {
		walkRevisions(child, beforeVisible, afterVisible, out);
	}
}

function walkRevisions(node: Element, beforeVisible: boolean, afterVisible: boolean, out: WalkBuffers): void {
	for (const child of elementChildren(node)) walkChild(child, beforeVisible, afterVisible, out);
}

function evaluateParagraph(paragraph: Element): EvaluatedText {
	const out: WalkBuffers = { before: [], after: [], flags: emptyFlags() };
	walkRevisions(paragraph, true, true, out);
	return {
		before: normalizeInline(out.before.join("")),
		after: normalizeInline(out.after.join("")),
		flags: out.flags,
	};
}

const prefixedLines = (marker: string, text: string): string[] =>
	text === "" ? [] : text.split("\n").map((line) => `${marker} ${line}`);

function formatDiffBlock(before: string, after: string, flags: RevisionFlags, prefix: string): string {
	if (flags.visualStrike && !flags.inserted && !flags.deleted) return `${prefix}${after || before}`;
	const header = prefix.trim() === "" ? [] : [prefix.trimEnd()];
	return [...header, "```diff", ...prefixedLines("-", before), ...prefixedLines("+", after), "```"].join("\n");
}

interface BlockOptions {
	readonly numbered: boolean;
	readonly acceptedOnly: boolean;
}

interface BlockCounters {
	paragraphs: number;
	tables: number;
}

function evaluateGroup(group: readonly Element[]): EvaluatedText {
	const merged = group.length > 1;
	const evaluated = group.map(evaluateParagraph);
	const flags = emptyFlags();
	for (const part of evaluated) mergeFlags(flags, part.flags);
	if (merged && !flags.inserted) flags.deleted = true;
	const before = evaluated
		.map((part) => part.before)
		.filter(Boolean)
		.join(merged ? " ¶ " : "");
	const after = evaluated
		.map((part) => part.after)
		.filter(Boolean)
		.join(merged ? " " : "");
	return { before, after, flags };
}

function paragraphPrefix(first: Element | undefined, options: BlockOptions, counters: BlockCounters): string {
	if (!options.numbered) return "";
	const style = first === undefined ? null : paragraphStyle(first);
	return `P${String(counters.paragraphs)}${style === null ? "" : ` [${style}]`}: `;
}

const hasRevisionChange = (evaluated: EvaluatedText): boolean =>
	evaluated.before !== evaluated.after &&
	(evaluated.flags.inserted || evaluated.flags.deleted || evaluated.flags.visualStrike);

function formatParagraphGroup(
	group: readonly Element[],
	options: BlockOptions,
	counters: BlockCounters,
): string | null {
	const evaluated = evaluateGroup(group);
	if (evaluated.before === "" && evaluated.after === "") return null;
	const prefix = paragraphPrefix(group[0], options, counters);
	if (options.acceptedOnly) return evaluated.after === "" ? null : `${prefix}${evaluated.after}`;
	if (!hasRevisionChange(evaluated)) return `${prefix}${evaluated.after || evaluated.before}`;
	return formatDiffBlock(evaluated.before, evaluated.after, evaluated.flags, prefix);
}

function collectCellParagraphs(cell: Element, flags: RevisionFlags): { before: string; after: string } {
	const beforeParts: string[] = [];
	const afterParts: string[] = [];
	for (const paragraph of children(cell, W, "p")) {
		const evaluated = evaluateParagraph(paragraph);
		if (evaluated.before !== "") beforeParts.push(evaluated.before);
		if (evaluated.after !== "") afterParts.push(evaluated.after);
		mergeFlags(flags, evaluated.flags);
	}
	return { before: beforeParts.join(" / "), after: afterParts.join(" / ") };
}

function evaluateTableCell(cell: Element, rowInserted: boolean, rowDeleted: boolean): EvaluatedText {
	const tcPr = children(cell, W, "tcPr")[0];
	const cellDeleted = tcPr !== undefined && children(tcPr, W, "cellDel").length > 0;
	const cellInserted = tcPr !== undefined && children(tcPr, W, "cellIns").length > 0;
	const flags = emptyFlags();
	flags.deleted = cellDeleted;
	flags.inserted = cellInserted;
	const text = collectCellParagraphs(cell, flags);
	return {
		before: rowInserted || cellInserted ? "" : text.before,
		after: rowDeleted || cellDeleted ? "" : text.after,
		flags,
	};
}

function collectRowCells(
	row: Element,
	rowInserted: boolean,
	rowDeleted: boolean,
	flags: RevisionFlags,
): { before: string[]; after: string[] } {
	const before: string[] = [];
	const after: string[] = [];
	for (const cell of children(row, W, "tc")) {
		const evaluated = evaluateTableCell(cell, rowInserted, rowDeleted);
		before.push(evaluated.before);
		after.push(evaluated.after);
		mergeFlags(flags, evaluated.flags);
	}
	return { before, after };
}

const pipeRow = (cells: readonly string[], present: boolean): string => (present ? `| ${cells.join(" | ")} |` : "");

function renderTableRow(
	cells: { before: string[]; after: string[] },
	rowNumber: number,
	flags: RevisionFlags,
	acceptedOnly: boolean,
): string | null {
	const hasBefore = cells.before.some((text) => text.trim() !== "");
	const hasAfter = cells.after.some((text) => text.trim() !== "");
	if (!hasBefore && !hasAfter) return null;
	const prefix = `  row ${String(rowNumber)}: `;
	if (acceptedOnly) return hasAfter ? `${prefix}${cells.after.join(" | ")}` : null;
	const evaluated: EvaluatedText = {
		before: pipeRow(cells.before, hasBefore),
		after: pipeRow(cells.after, hasAfter),
		flags,
	};
	if (!hasRevisionChange(evaluated)) return `${prefix}${(hasAfter ? cells.after : cells.before).join(" | ")}`;
	return formatDiffBlock(evaluated.before, evaluated.after, flags, prefix);
}

function formatTableRow(row: Element, rowNumber: number, acceptedOnly: boolean): string | null {
	const trPr = children(row, W, "trPr")[0];
	const rowDeleted = trPr !== undefined && children(trPr, W, "del").length > 0;
	const rowInserted = trPr !== undefined && children(trPr, W, "ins").length > 0;
	const flags = { ...emptyFlags(), deleted: rowDeleted, inserted: rowInserted };
	const cells = collectRowCells(row, rowInserted, rowDeleted, flags);
	return renderTableRow(cells, rowNumber, flags, acceptedOnly);
}

function tableBlocks(table: Element, tableIndex: number, options: BlockOptions): string[] {
	const rows = children(table, W, "tr")
		.map((row, index) => formatTableRow(row, index + 1, options.acceptedOnly))
		.filter((line): line is string => line !== null);
	return rows.length === 0 ? [] : [`TABLE ${String(tableIndex)}:`, ...rows];
}

function collectParagraphGroup(items: readonly Element[], start: number): { group: Element[]; nextIndex: number } {
	const first = items[start];
	if (first === undefined) return { group: [], nextIndex: start + 1 };
	const group: Element[] = [first];
	let last = first;
	let index = start;
	while (hasParagraphMarkDelete(last)) {
		const next = items[index + 1];
		if (next === undefined || !isWord(next, "p")) break;
		index += 1;
		group.push(next);
		last = next;
	}
	return { group, nextIndex: index + 1 };
}

function appendNonParagraphChild(
	child: Element,
	options: BlockOptions,
	counters: BlockCounters,
	blocks: string[],
): void {
	if (isWord(child, "tbl")) {
		counters.tables += 1;
		blocks.push(...tableBlocks(child, counters.tables, options));
	} else if (isWord(child, "sdt")) {
		const content = children(child, W, "sdtContent")[0];
		if (content !== undefined) blocks.push(...containerBlocks(content, options, counters));
	} else if (isWordIn(child, TRANSPARENT_CONTAINERS)) {
		blocks.push(...containerBlocks(child, options, counters));
	} else if (isWord(child, "del") && !options.acceptedOnly) {
		const deleted = containerBlocks(child, { numbered: false, acceptedOnly: false }, counters).join(" ");
		if (deleted !== "") blocks.push(formatDiffBlock(deleted, "", { ...emptyFlags(), deleted: true }, ""));
	}
}

function containerBlocks(container: Element, options: BlockOptions, counters: BlockCounters): string[] {
	const blocks: string[] = [];
	const items = elementChildren(container);
	for (let index = 0; index < items.length;) {
		const child = items[index];
		if (child === undefined || isWordIn(child, SKIP_W_TAGS)) {
			index += 1;
		} else if (isWord(child, "p")) {
			const { group, nextIndex } = collectParagraphGroup(items, index);
			counters.paragraphs += 1;
			const block = formatParagraphGroup(group, options, counters);
			if (block !== null) blocks.push(block);
			index = nextIndex;
		} else {
			appendNonParagraphChild(child, options, counters, blocks);
			index += 1;
		}
	}
	return blocks;
}

interface AnchorCollector {
	readonly active: Set<string>;
	readonly buffers: Map<string, string[]>;
	readonly lengths: Map<string, number>;
}

function recordAnchorText(text: string, collector: AnchorCollector): void {
	for (const id of collector.active) {
		const length = collector.lengths.get(id) ?? 0;
		if (length < ANCHOR_MAX_CHARS + 20) {
			collector.buffers.get(id)?.push(text);
			collector.lengths.set(id, length + text.length);
		}
	}
}

function toggleAnchorRange(node: Element, collector: AnchorCollector): boolean {
	if (isWord(node, "commentRangeStart")) {
		const id = attribute(node, "id");
		if (id !== null) {
			collector.active.add(id);
			if (!collector.buffers.has(id)) collector.buffers.set(id, []);
		}
		return true;
	}
	if (isWord(node, "commentRangeEnd")) {
		const id = attribute(node, "id");
		if (id !== null) collector.active.delete(id);
		return true;
	}
	return false;
}

function visitAnchorNode(node: Element, collector: AnchorCollector): void {
	if (isFallback(node) || toggleAnchorRange(node, collector)) return;
	if (isWord(node, "t")) {
		if (collector.active.size > 0) recordAnchorText(node.textContent ?? "", collector);
		return;
	}
	for (const child of elementChildren(node)) visitAnchorNode(child, collector);
}

function extractCommentAnchors(root: Element): Map<string, string> {
	const collector: AnchorCollector = { active: new Set(), buffers: new Map(), lengths: new Map() };
	visitAnchorNode(root, collector);
	const anchors = new Map<string, string>();
	for (const [id, parts] of collector.buffers.entries()) {
		const snippet = squash(parts.join(""));
		if (snippet !== "")
			anchors.set(id, snippet.length > ANCHOR_MAX_CHARS ? `${snippet.slice(0, ANCHOR_MAX_CHARS - 3)}...` : snippet);
	}
	return anchors;
}

function formatCommentEntry(comment: Element, anchors: ReadonlyMap<string, string>): string | null {
	const body = containerBlocks(comment, { numbered: false, acceptedOnly: true }, { paragraphs: 0, tables: 0 })
		.join(" ")
		.trim();
	if (body === "") return null;
	const id = attribute(comment, "id");
	const author = (attribute(comment, "author") ?? "").trim();
	const anchor = id === null ? undefined : anchors.get(id);
	const labelParts = [
		id === null ? "Comment" : `Comment #${id}`,
		...(author === "" ? [] : [`by ${author}`]),
		...(anchor === undefined ? [] : [`on "${anchor}"`]),
	];
	return `[${labelParts.join(" ")}]: ${body}`;
}

function extractComments(pkg: Package, documentRoot: Element): string[] {
	if (!pkg.has("word/comments.xml")) return [];
	const root = pkg.xml("word/comments.xml").documentElement;
	if (root === null) return [];
	const anchors = extractCommentAnchors(documentRoot);
	return elements(root, W, "comment")
		.map((comment) => formatCommentEntry(comment, anchors))
		.filter((entry): entry is string => entry !== null);
}

function extractNotes(pkg: Package, partName: string, elementName: string, label: string): string[] {
	if (!pkg.has(partName)) return [];
	const root = pkg.xml(partName).documentElement;
	if (root === null) return [];
	const entries: string[] = [];
	for (const note of elements(root, W, elementName)) {
		const type = (attribute(note, "type") ?? "").trim().toLowerCase();
		if (NOTE_SEPARATORS.has(type)) continue;
		const id = attribute(note, "id") ?? "?";
		const blocks = containerBlocks(note, { numbered: false, acceptedOnly: false }, { paragraphs: 0, tables: 0 });
		if (blocks.length > 0) entries.push(`[${label} #${id}]: ${blocks.join("\n")}`);
	}
	return entries;
}

function extractHeadersAndFooters(pkg: Package): string[] {
	const matched = pkg
		.names()
		.flatMap((name) => {
			const match = HEADER_FOOTER.exec(name);
			return match === null ? [] : [{ name, kind: match[1] ?? "header", number: Number(match[2] ?? "0") }];
		})
		.sort((a, b) => a.kind.localeCompare(b.kind) || a.number - b.number);
	const blocks: string[] = [];
	for (const part of matched) {
		const root = pkg.xml(part.name).documentElement;
		if (root === null) continue;
		const content = containerBlocks(root, { numbered: false, acceptedOnly: false }, { paragraphs: 0, tables: 0 });
		if (content.length > 0) {
			const tag = `${part.kind.toUpperCase()}${part.number > 0 ? ` ${String(part.number)}` : ""}`;
			blocks.push(`=== ${tag} ===`, ...content);
		}
	}
	return blocks;
}

function marked(run: Element): string[] {
	const properties = children(run, W, "rPr")[0];
	if (properties === undefined) return [];
	return MARKS.filter((mark) => isOnOffEnabled(children(properties, W, mark)[0]));
}

function formattedRuns(root: Element): { runs: string[]; boldCount: number; visualStrikes: number } {
	const runs: string[] = [];
	let boldCount = 0;
	let visualStrikes = 0;
	elements(root, W, "p").forEach((paragraph, index) => {
		for (const run of elements(paragraph, W, "r")) {
			const marks = marked(run);
			const text = textOf(run, W, "t").trim();
			if (text === "") continue;
			if (marks.includes("b")) boldCount += 1;
			if (marks.includes("strike")) visualStrikes += 1;
			if (marks.length > 0) runs.push(`  P${String(index + 1)} ${marks.join("+")}: ${text.slice(0, 120)}`);
		}
	});
	return { runs, boldCount, visualStrikes };
}

function pageMarginsSummary(root: Element): string {
	const pgMar = elements(root, W, "pgMar")[0];
	if (pgMar === undefined) return "default(2.54cm)";
	const sides = (["left", "right", "top", "bottom"] as const).flatMap((side) => {
		const raw = attribute(pgMar, side);
		const parsed = raw === null ? Number.NaN : Number(raw);
		return Number.isFinite(parsed) ? [`${side}=${String(Math.round((parsed / TWIPS_PER_CM) * 100) / 100)}cm`] : [];
	});
	return sides.length > 0 ? sides.join(",") : "default(2.54cm)";
}

function spacingSummary(root: Element): string {
	const spacings: number[] = [];
	for (const spacing of elements(root, W, "spacing")) {
		const rule = attribute(spacing, "lineRule") ?? "auto";
		const line = attribute(spacing, "line");
		if (rule === "auto" && line !== null) {
			const parsed = Number(line);
			if (Number.isFinite(parsed)) spacings.push(Math.round((parsed / AUTO_LINE_UNIT) * 100) / 100);
		}
	}
	return spacings.length > 0 ? `min=${String(Math.min(...spacings))},max=${String(Math.max(...spacings))}` : "default";
}

function paragraphMetrics(root: Element): { headings: number; lists: number } {
	let headings = 0;
	let lists = 0;
	for (const paragraph of elements(root, W, "p")) {
		const pPr = children(paragraph, W, "pPr")[0];
		if (pPr === undefined) continue;
		const style = (attribute(children(pPr, W, "pStyle")[0], "val") ?? "").toLowerCase();
		if (style.includes("head") || children(pPr, W, "outlineLvl").length > 0) headings += 1;
		if (children(pPr, W, "numPr").length > 0) lists += 1;
	}
	return { headings, lists };
}

interface FormattingInputs {
	readonly root: Element;
	readonly comments: readonly string[];
	readonly footnotesCount: number;
	readonly endnotesCount: number;
}

function buildFormatting(input: FormattingInputs): { text: string; marks: number } {
	const { root, comments, footnotesCount, endnotesCount } = input;
	const inserted = [...elements(root, W, "ins"), ...elements(root, W, "moveTo")]
		.map((element) => squash(textOf(element, W, "t")))
		.filter(Boolean);
	const deleted = [...elements(root, W, "del"), ...elements(root, W, "moveFrom")]
		.map((element) => squash(textOf(element, W, "delText") || textOf(element, W, "t")))
		.filter(Boolean);
	const { runs, boldCount, visualStrikes } = formattedRuns(root);
	const { headings, lists } = paragraphMetrics(root);
	const tables = elements(root, W, "tbl").length;
	const highlights = elements(root, W, "highlight").length + elements(root, W, "shd").length;
	const summary =
		`Layout: margins=(${pageMarginsSummary(root)}), line_spacing=(${spacingSummary(root)}), ` +
		`tables=${String(tables)}, headings=${String(headings)}, lists=${String(lists)}, bold_runs=${String(boldCount)}, ` +
		`highlights=${String(highlights)}, visual_strikethroughs=${String(visualStrikes)}, ` +
		`footnotes=${String(footnotesCount)}, endnotes=${String(endnotesCount)}.`;
	const lines = [
		summary,
		`Tracked insertions: ${String(inserted.length)}; tracked deletions: ${String(deleted.length)}.`,
		...inserted.slice(0, LISTED.changes).map((text) => `  inserted: ${text}`),
		...deleted.slice(0, LISTED.changes).map((text) => `  deleted: ${text}`),
		`Comments: ${String(comments.length)}.`,
		...comments.slice(0, LISTED.comments).map((text) => `  comment: ${text}`),
		`Runs with direct formatting: ${String(runs.length)}.`,
		...runs.slice(0, LISTED.runs),
	];
	return { text: lines.join("\n"), marks: inserted.length + deleted.length + visualStrikes + comments.length };
}

/** A Word file's text (with unified-diff tracked changes, notes, headers/footers and comments) and formatting audit. */
export function readDocx(bytes: Uint8Array): WordFile {
	const pkg = new Package(bytes);
	const root = pkg.xml("word/document.xml").documentElement;
	const body = root === null ? undefined : elements(root, W, "body")[0];
	if (root === null || body === undefined) throw new Error("the Word file has no body");
	const bodyBlocks = containerBlocks(body, { numbered: true, acceptedOnly: false }, { paragraphs: 0, tables: 0 });
	const headerFooterBlocks = extractHeadersAndFooters(pkg);
	const footnotes = extractNotes(pkg, "word/footnotes.xml", "footnote", "Footnote");
	const endnotes = extractNotes(pkg, "word/endnotes.xml", "endnote", "Endnote");
	const noted = extractComments(pkg, root);
	const allBlocks = [
		...bodyBlocks,
		...headerFooterBlocks,
		...(footnotes.length > 0 ? ["=== FOOTNOTES ===", ...footnotes] : []),
		...(endnotes.length > 0 ? ["=== ENDNOTES ===", ...endnotes] : []),
		...(noted.length > 0 ? ["=== COMMENTS ===", ...noted] : []),
	];
	const format = buildFormatting({
		root,
		comments: noted,
		footnotesCount: footnotes.length,
		endnotesCount: endnotes.length,
	});
	return {
		units: blockUnits(allBlocks, "paragraph lines", 80),
		formatting: format.text,
		comments: noted,
		marks: format.marks,
	};
}
