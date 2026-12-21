export const probeText = "Hello from PDF";

export function probePdf() {
	const content = `BT /F1 12 Tf 36 100 Td (${probeText}) Tj ET\n`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		`<< /Length ${content.length} >>\nstream\n${content}endstream`,
	];
	let source = "%PDF-1.4\n";
	const offsets = objects.map((object, index) => {
		const offset = source.length;
		source += `${index + 1} 0 obj\n${object}\nendobj\n`;
		return offset;
	});
	const xrefOffset = source.length;
	source += "xref\n0 6\n0000000000 65535 f \n";
	for (const offset of offsets)
		source += `${String(offset).padStart(10, "0")} 00000 n \n`;
	return Buffer.from(
		source +
			`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
	);
}
