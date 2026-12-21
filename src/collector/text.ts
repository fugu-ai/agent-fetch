import { MIMEType } from "node:util";
import { charsetLabels } from "../extraction/html.js";
import type { OperatorPolicy } from "./operator.js";
import type { Artifact } from "./model.js";

type Limits = NonNullable<OperatorPolicy["documentText"]>;
export type DocumentConverter = {
	readonly version: string;
	convert(
		input: Uint8Array,
		options: Omit<Limits, "version"> & { format: "pdf" | "html" },
	): Promise<
		| { status: "converted"; text: string; format: "markdown" | "text" }
		| { status: "failed"; reason: string }
	>;
};

export type TextView = {
	data: Buffer;
	reason?: string;
	converterVersion?: string;
};
export const sourceLimit = 4 * 1024 * 1024;

function html(type: string) {
	return type === "text/html" || type === "application/xhtml+xml";
}

// Discovery may recover from malformed input. Evidence must preserve the
// difference between a decoded source and replacement characters.
export function decodeSource(
	item: Artifact,
	input: Buffer,
): TextView | { error: string } {
	try {
		const mime = new MIMEType(
			item.contentType || item.mediaType || "application/octet-stream",
		);
		const type = mime.essence;
		if (
			!(
				mime.type === "text" ||
				type === "application/json" ||
				type === "application/xml" ||
				type.endsWith("+json") ||
				type.endsWith("+xml") ||
				type === "application/javascript"
			)
		)
			return { error: "UNSUPPORTED_MEDIA" };
		let encoding = mime.params.get("charset");
		const bom = input.length >= 4 ? input.readUInt32BE(0) : undefined;
		if (bom === 0xfffe0000 || bom === 0x0000feff)
			return { error: "INVALID_ENCODING" };
		if (input[0] === 0xff && input[1] === 0xfe) encoding = "utf-16le";
		else if (input[0] === 0xfe && input[1] === 0xff) encoding = "utf-16be";
		else if (input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf)
			encoding = "utf-8";
		else if (!encoding && html(type)) {
			for (const label of charsetLabels(input, ""))
				if (label) {
					encoding = label;
					break;
				}
		}
		const partial = input.length < item.bytes;
		const text = new TextDecoder(encoding ?? "utf-8", { fatal: true }).decode(
			input,
			{ stream: partial },
		);
		return {
			data: Buffer.from(text),
			...(partial && { reason: "SOURCE_LIMIT" }),
		};
	} catch {
		return { error: "INVALID_ENCODING" };
	}
}

export async function documentText(
	item: Artifact,
	input: Buffer,
	limits: Limits,
	converter: DocumentConverter,
): Promise<TextView | { error: string }> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const { version, ...options } = limits;
		const pdf = input.subarray(0, 5).toString("latin1") === "%PDF-";
		if (!pdf) {
			if (
				!html(
					new MIMEType(
						item.contentType || item.mediaType || "application/octet-stream",
					).essence,
				)
			)
				return { error: "UNSUPPORTED_MEDIA" };
			const source = decodeSource(item, input);
			if ("error" in source) return source;
			input = source.data;
		}
		if (input.length > limits.maxInputBytes) return { error: "INPUT_LIMIT" };
		const timeout = new Promise<undefined>((resolve) => {
			timer = setTimeout(() => resolve(undefined), limits.timeoutMs);
		});
		const result = await Promise.race([
			timeout,
			converter.convert(input, { ...options, format: pdf ? "pdf" : "html" }),
		]);
		if (!result) return { error: "CONVERTER_TIMEOUT" };
		if (result.status !== "converted") {
			switch (result.reason) {
				case "timeout":
					return { error: "CONVERTER_TIMEOUT" };
				case "output-limit":
					return { error: "OUTPUT_LIMIT" };
				case "input-limit":
					return { error: "INPUT_LIMIT" };
				case "unavailable":
					return { error: "CONVERTER_UNAVAILABLE" };
				default:
					return { error: "CONVERSION_FAILED" };
			}
		}
		if (typeof result.text !== "string" || !result.text)
			return { error: "NO_TEXT" };
		if (Buffer.byteLength(result.text) > limits.maxOutputBytes)
			return { error: "OUTPUT_LIMIT" };
		const data = Buffer.from(result.text);
		if (data.toString() !== result.text) return { error: "INVALID_ENCODING" };
		return { data, converterVersion: version };
	} catch {
		return { error: "CONVERSION_FAILED" };
	} finally {
		clearTimeout(timer);
	}
}
