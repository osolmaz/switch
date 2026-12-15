import { strToU8, zipSync } from "fflate";

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

export function zip(parts: Record<string, string>): Uint8Array {
	return zipSync(Object.fromEntries(Object.entries(parts).map(([name, text]) => [name, strToU8(text)])));
}

/** A Word file: a styled heading, a paragraph with a bold run and a tracked insertion and deletion, a table, a comment. */
export function docxBytes(withComments = true): Uint8Array {
	const body = `<w:body>
		<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Terms</w:t></w:r></w:p>
		<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Rent</w:t></w:r><w:r><w:rPr><w:i w:val="0"/></w:rPr><w:t> is due </w:t></w:r><w:ins><w:r><w:t>monthly</w:t></w:r></w:ins><w:del><w:r><w:delText>weekly</w:delText></w:r></w:del></w:p>
		<w:p><w:r><w:t>  </w:t></w:r></w:p>
		<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Party</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Role</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
	</w:body>`;
	const parts: Record<string, string> = {
		"[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
		"_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
		"word/document.xml": `<w:document ${W}>${body}</w:document>`,
	};
	if (withComments)
		parts["word/comments.xml"] =
			`<w:comments ${W}><w:comment><w:p><w:r><w:t>Check this</w:t></w:r></w:p></w:comment></w:comments>`;
	return zip(parts);
}

const S =
	'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

/** A workbook with two sheets: shared and inline strings, a gap between columns, and one sheet past the row limit. */
export function xlsxBytes(rows = 3): Uint8Array {
	const many = Array.from(
		{ length: rows },
		(_, index) => `<row r="${String(index + 1)}"><c r="A${String(index + 1)}"><v>${String(index)}</v></c></row>`,
	).join("");
	return zip({
		"xl/workbook.xml": `<workbook ${S}><sheets><sheet name="Fees" r:id="rId1"/><sheet name="Long" r:id="rId2"/></sheets></workbook>`,
		"xl/_rels/workbook.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>`,
		"xl/sharedStrings.xml": `<sst ${S}><si><t>Item</t></si><si><t>Amount</t></si></sst>`,
		"xl/worksheets/sheet1.xml": `<worksheet ${S}><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Rent</t></is></c><c r="C2"><v>2500</v></c></row><row r="3"><c r="A3"/></row></sheetData></worksheet>`,
		"xl/worksheets/sheet2.xml": `<worksheet ${S}><sheetData>${many}</sheetData></worksheet>`,
	});
}

/** A minimal valid `.xlsx` workbook with an uncached formula (`=SUM(A1:A2)` = 35) and optional cached error cell. */
export function xlsxFormulaBytes(options: { cached?: string; error?: boolean } = {}): Uint8Array {
	const v = options.cached === undefined ? "" : `<v>${options.cached}</v>`;
	const errRow = options.error ? `<row r="4"><c r="A4" t="e"><f>1/0</f><v>#DIV/0!</v></c></row>` : "";
	return zip({
		"[Content_Types].xml":
			'<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
			'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
			'<Default Extension="xml" ContentType="application/xml"/>' +
			'<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
			'<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
			"</Types>",
		"_rels/.rels":
			'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
			'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
			"</Relationships>",
		"xl/workbook.xml": `<?xml version="1.0" encoding="UTF-8"?><workbook ${S}><sheets><sheet name="Calc" sheetId="1" r:id="rId1"/></sheets></workbook>`,
		"xl/_rels/workbook.xml.rels":
			'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
			'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
			"</Relationships>",
		"xl/worksheets/sheet1.xml":
			`<?xml version="1.0" encoding="UTF-8"?><worksheet ${S}><sheetData>` +
			`<row r="1"><c r="A1"><v>10</v></c></row>` +
			`<row r="2"><c r="A2"><v>25</v></c></row>` +
			`<row r="3"><c r="A3"><f>SUM(A1:A2)</f>${v}</c></row>` +
			`${errRow}</sheetData></worksheet>`,
	});
}

const A = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';

export function pptxBytes(): Uint8Array {
	const MC = 'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"';
	const slide = (text: string) =>
		`<p:sld xmlns:p="p" ${A} ${MC}><a:p><a:r><a:t>${text}</a:t></a:r></a:p><a:p><a:r><a:t> </a:t></a:r></a:p>` +
		`<mc:AlternateContent><mc:Choice><a:p><a:r><a:t>Choice ${text}</a:t></a:r></a:p></mc:Choice>` +
		`<mc:Fallback><a:p><a:r><a:t>Fallback ${text}</a:t></a:r></a:p></mc:Fallback></mc:AlternateContent></p:sld>`;
	const notes = (text: string) => `<p:notes xmlns:p="p" ${A}><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:notes>`;
	return zip({
		"ppt/slides/slide10.xml": slide("Last"),
		"ppt/slides/slide2.xml": slide("Second"),
		"ppt/notesSlides/notesSlide2.xml": notes("Speaker cue"),
		"ppt/presentation.xml": "<p/>",
	});
}

/** A Word file exercising OOXML revisions, moves, visual strike, table edits, notes, headers/footers, fallback and anchors. */
export function docxRichBytes(): Uint8Array {
	const MC = 'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"';
	const longAnchor =
		"This is a deliberately long anchored clause that exceeds eighty characters in total length here.";
	const body = `<w:body>
		<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:spacing w:line="360" w:lineRule="auto"/></w:pPr><w:r><w:t>Header</w:t></w:r></w:p>
		<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:commentRangeStart w:id="1"/><w:r><w:t>${longAnchor}</w:t></w:r><w:commentRangeEnd w:id="1"/></w:p>
		<w:p><w:r><w:t>Keep </w:t></w:r><w:ins><w:del><w:r><w:delText>ghost</w:delText></w:r></w:del><w:r><w:t>live</w:t></w:r></w:ins></w:p>
		<w:p><w:r><w:rPr><w:strike/></w:rPr><w:t>fake strike</w:t></w:r><w:r><w:tab/><w:t>after</w:t><w:br/><w:t>line2</w:t></w:r></w:p>
		<w:p><w:moveFrom><w:r><w:delText>Moved old</w:delText></w:r></w:moveFrom><w:moveTo><w:r><w:t>Moved new</w:t></w:r></w:moveTo></w:p>
		<w:p><w:pPr><w:rPr><w:del/></w:rPr></w:pPr><w:r><w:t>First half</w:t></w:r></w:p>
		<w:p><w:r><w:t>second half</w:t></w:r></w:p>
		<w:p><mc:AlternateContent><mc:Choice><w:r><w:t>Modern box</w:t></w:r></mc:Choice><mc:Fallback><w:r><w:t>Legacy box</w:t></w:r></mc:Fallback></mc:AlternateContent></w:p>
		<w:sdt><w:sdtContent><w:p><w:r><w:t>Control text</w:t></w:r></w:p></w:sdtContent></w:sdt>
		<w:del><w:p><w:r><w:delText>Removed block</w:delText></w:r></w:p></w:del>
		<w:tbl>
			<w:tr><w:trPr><w:del/></w:trPr><w:tc><w:p><w:r><w:t>Old row</w:t></w:r></w:p></w:tc></w:tr>
			<w:tr><w:trPr><w:ins/></w:trPr><w:tc><w:p><w:r><w:t>New row</w:t></w:r></w:p></w:tc></w:tr>
			<w:tr><w:tc><w:tcPr><w:cellDel/></w:tcPr><w:p><w:r><w:t>Gone cell</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:cellIns/></w:tcPr><w:p><w:r><w:t>Added cell</w:t></w:r></w:p></w:tc></w:tr>
		</w:tbl>
		<w:sectPr><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr>
	</w:body>`;
	return zip({
		"word/document.xml": `<w:document ${W} ${MC}>${body}</w:document>`,
		"word/header1.xml": `<w:hdr ${W}><w:p><w:r><w:t>Draft Header</w:t></w:r></w:p></w:hdr>`,
		"word/footer1.xml": `<w:ftr ${W}><w:p><w:r><w:t>Page Footer</w:t></w:r></w:p></w:ftr>`,
		"word/footnotes.xml":
			`<w:footnotes ${W}>` +
			`<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:t>---</w:t></w:r></w:p></w:footnote>` +
			`<w:footnote w:id="1"><w:p><w:r><w:t>See exhibit A</w:t></w:r></w:p></w:footnote>` +
			`</w:footnotes>`,
		"word/endnotes.xml":
			`<w:endnotes ${W}>` +
			`<w:endnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:t>===</w:t></w:r></w:p></w:endnote>` +
			`<w:endnote w:id="2"><w:p><w:r><w:t>Closing note</w:t></w:r></w:p></w:endnote>` +
			`</w:endnotes>`,
		"word/comments.xml":
			`<w:comments ${W}>` +
			`<w:comment w:id="1" w:author="Ana"><w:p><w:r><w:t>Verify </w:t></w:r><w:del><w:r><w:delText>old</w:delText></w:r></w:del><w:ins><w:r><w:t>new</w:t></w:r></w:ins></w:p></w:comment>` +
			`</w:comments>`,
	});
}

/** A PDF whose pages hold the given text; an empty string gives a page without a text layer. */
export function pdfBytes(pages: readonly string[]): Uint8Array {
	const objects: string[] = [];
	const add = (body: string) => objects.push(body) + 1;
	const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
	const pageIds = pages.map((text) => {
		const stream = text === "" ? "" : `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
		const content = add(`<< /Length ${String(stream.length)} >>\nstream\n${stream}\nendstream`);
		return add(
			`<< /Type /Page /Parent 1 0 R /MediaBox [0 0 612 792] /Contents ${String(content)} 0 R /Resources << /Font << /F1 ${String(font)} 0 R >> >> >>`,
		);
	});
	const all = [
		`<< /Type /Pages /Kids [${pageIds.map((id) => `${String(id)} 0 R`).join(" ")}] /Count ${String(pages.length)} >>`,
		...objects,
	];
	let text = "%PDF-1.4\n";
	const offsets: number[] = [];
	all.forEach((body, index) => {
		offsets.push(text.length);
		text += `${String(index + 1)} 0 obj\n${body}\nendobj\n`;
	});
	const catalog = all.length + 1;
	offsets.push(text.length);
	text += `${String(catalog)} 0 obj\n<< /Type /Catalog /Pages 1 0 R >>\nendobj\n`;
	const xref = text.length;
	text += `xref\n0 ${String(catalog + 1)}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
	text += `trailer\n<< /Size ${String(catalog + 1)} /Root ${String(catalog)} 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`;
	return strToU8(text);
}

export const emailBytes = (html = false): Uint8Array =>
	strToU8(
		[
			"From: Ana Lee <ana@example.com>",
			"To: Team: bo@example.com, cy@example.com;",
			"Subject: Lease",
			"Date: Mon, 2 Mar 2026 10:00:00 +0000",
			"MIME-Version: 1.0",
			'Content-Type: multipart/mixed; boundary="b"',
			"",
			"--b",
			`Content-Type: ${html ? "text/html" : "text/plain"}; charset=utf-8`,
			"",
			html ? "<p>Please &amp; review</p><script>x()</script>" : "Please review.",
			"--b",
			'Content-Type: application/pdf; name="lease.pdf"',
			'Content-Disposition: attachment; filename="lease.pdf"',
			"Content-Transfer-Encoding: base64",
			"",
			"JVBERg==",
			"--b--",
			"",
		].join("\r\n"),
	);
