export function convert(input) {
	const text = new TextDecoder().decode(input);
	if (text === "wait") {
		for (;;) {}
	}
	if (text === "allocate") {
		const buffers = [];
		for (;;) buffers.push(Buffer.alloc(8 * 1024 * 1024, 1));
	}
	if (text === "write") process.stdout.write("x".repeat(8192));
	return text.toUpperCase();
}
