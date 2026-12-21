const [inputLimit, outputLimit, format, adapter] = process.argv.slice(2);
const chunks = [];
let bytes = 0;

// stdout is reserved for converted data.
console.log = console.info = console.debug = console.error.bind(console);

try {
	for await (const chunk of process.stdin) {
		bytes += chunk.byteLength;
		if (bytes > Number(inputLimit)) process.exit(65);
		chunks.push(chunk);
	}

	const bytesIn = new Uint8Array(Buffer.concat(chunks, bytes));
	let text;
	if (adapter) {
		const { convert } = await import(adapter);
		text = await convert(bytesIn);
	} else if (format === "html") {
		const { htmlToMarkdown } = await import("@mdream/js");
		text = htmlToMarkdown(new TextDecoder().decode(bytesIn));
	} else {
		const { extractText, getDocumentProxy } = await import("unpdf");
		const pdf = await getDocumentProxy(bytesIn, {
			isEvalSupported: false,
			verbosity: 0,
		});
		try {
			const extracted = await extractText(pdf, { mergePages: true });
			text = extracted.text;
		} finally {
			await pdf.loadingTask.destroy();
		}
	}
	if (typeof text !== "string") process.exit(65);
	if (Buffer.byteLength(text) > Number(outputLimit)) process.exit(66);
	process.stdout.write(text);
} catch {
	process.exit(65);
}
