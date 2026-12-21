export interface ConversionOptions {
	format: "html" | "pdf";
	image?: string;
	adapter?: string;
	maxInputBytes?: number;
	maxOutputBytes?: number;
	memoryBytes?: number;
	timeoutMs?: number;
}

export type ConversionFailure =
	| "unavailable"
	| "input-limit"
	| "output-limit"
	| "timeout"
	| "resource-limit"
	| "converter-error";

export type ConversionResult =
	| { status: "converted"; format: "markdown" | "text"; text: string }
	| { status: "failed"; reason: ConversionFailure };

export function convert(
	input: Uint8Array,
	options: ConversionOptions,
): Promise<ConversionResult>;
