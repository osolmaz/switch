import type { UnitText } from "../case.ts";
import { A, elementChildren, MC, Package, textWithoutFallback } from "./ooxml.ts";

const SLIDE = /^ppt\/slides\/slide(\d+)\.xml$/;
const NOTES = /^ppt\/notesSlides\/notesSlide(\d+)\.xml$/;

function paragraphsWithoutFallback(root: ReturnType<Package["xml"]>["documentElement"]): string[] {
	if (root === null) return [];
	const lines: string[] = [];
	const visit = (node: typeof root): void => {
		if (node.namespaceURI === MC && node.localName === "Fallback") return;
		if (node.namespaceURI === A && node.localName === "p") {
			const text = textWithoutFallback(node, A, "t");
			if (text.trim() !== "") lines.push(text);
			return;
		}
		for (const child of elementChildren(node)) visit(child);
	};
	visit(root);
	return lines;
}

function numberedParts(pkg: Package, pattern: RegExp): Map<number, string> {
	const found = new Map<number, string>();
	for (const name of pkg.names()) {
		const number = pattern.exec(name)?.[1];
		if (number !== undefined) found.set(Number(number), name);
	}
	return found;
}

/** Each slide's text and speaker notes, one paragraph a line, in slide order. */
export function readPptx(bytes: Uint8Array): UnitText[] {
	const pkg = new Package(bytes);
	const slides = numberedParts(pkg, SLIDE);
	const notes = numberedParts(pkg, NOTES);
	const numbers = [...new Set([...slides.keys(), ...notes.keys()])].sort((a, b) => a - b);
	return numbers.map((number) => {
		const slidePath = slides.get(number);
		const notesPath = notes.get(number);
		const body = slidePath === undefined ? [] : paragraphsWithoutFallback(pkg.xml(slidePath).documentElement);
		const speaker = notesPath === undefined ? [] : paragraphsWithoutFallback(pkg.xml(notesPath).documentElement);
		const parts = [...body, ...(speaker.length > 0 ? ["[Notes]", ...speaker] : [])];
		return { label: `slide ${String(number)}`, text: parts.join("\n") };
	});
}
