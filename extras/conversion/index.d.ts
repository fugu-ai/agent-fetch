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

export type DocumentConverterOptions = Pick<ConversionOptions, "image" | "memoryBytes">;
export type DocumentConversionLimits = Required<
	Pick<ConversionOptions, "format" | "timeoutMs" | "maxInputBytes" | "maxOutputBytes">
>;

export interface DocumentConverter {
	version: string;
	convert(input: Uint8Array, options: DocumentConversionLimits): Promise<ConversionResult>;
}

export function documentConverter(options?: DocumentConverterOptions): Promise<DocumentConverter | undefined>;
