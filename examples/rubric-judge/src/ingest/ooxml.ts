import { DOMParser, type Document, type Element, type Node } from "@xmldom/xmldom";
import { unzipSync } from "fflate";

export const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
export const S = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
export const A = "http://schemas.openxmlformats.org/drawingml/2006/main";
export const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006";
export const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
export const REL = "http://schemas.openxmlformats.org/package/2006/relationships";

/** The parts of an Office file (a zip archive), by name. */
export class Package {
	private readonly parts: Readonly<Record<string, Uint8Array>>;

	constructor(bytes: Uint8Array) {
		this.parts = unzipSync(bytes);
	}

	names(): string[] {
		return Object.keys(this.parts);
	}

	has(name: string): boolean {
		return name in this.parts;
	}

	xml(name: string): Document {
		const part = this.parts[name];
		if (part === undefined) throw new Error(`the file has no part ${name}`);
		return new DOMParser().parseFromString(new TextDecoder().decode(part), "text/xml");
	}
}

export function elements(parent: Document | Element, namespace: string, name: string): Element[] {
	return Array.from(parent.getElementsByTagNameNS(namespace, name));
}

/** All direct element children of `parent`, regardless of namespace. */
export function elementChildren(parent: Element): Element[] {
	return Array.from(parent.childNodes).filter(isElement);
}

/** The element children of `parent` in the namespace, with the given local name or, for null, any name. */
export function children(parent: Element, namespace: string, name: string | null): Element[] {
	return elementChildren(parent).filter(
		(element) => element.namespaceURI === namespace && (name === null || element.localName === name),
	);
}

const isElement = (node: Node): node is Element => node.nodeType === 1;

/** Collects text of `name` elements in `namespace`, ignoring `<mc:Fallback>` duplicates. */
export function textWithoutFallback(parent: Element, namespace: string, name: string): string {
	const parts: string[] = [];
	const visit = (node: Element): void => {
		if (node.namespaceURI === MC && node.localName === "Fallback") return;
		if (node.namespaceURI === namespace && node.localName === name) {
			parts.push(node.textContent ?? "");
			return;
		}
		for (const child of elementChildren(node)) visit(child);
	};
	visit(parent);
	return parts.join("");
}

export function textOf(parent: Element, namespace: string, name: string): string {
	return elements(parent, namespace, name)
		.map((element) => element.textContent ?? "")
		.join("");
}

export const squash = (text: string): string => text.split(/\s+/).filter(Boolean).join(" ");
