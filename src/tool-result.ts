import { AsyncLocalStorage } from "node:async_hooks";
export const requestId = new AsyncLocalStorage<string | number>();

// Both representations travel over stdio. Use the same envelope for sizing
// as for dispatch, including escaping the nested JSON string.
export function toolResult(data: object) {
	return {
		structuredContent: data,
		content: [{ type: "text", text: JSON.stringify(data) }],
		isError: "error" in data,
	};
}

export function fits(
	data: object,
	maxBytes: number,
	id: string | number = requestId.getStore() ?? "0".repeat(36),
) {
	return (
		Buffer.byteLength(
			JSON.stringify({ jsonrpc: "2.0", id, result: toolResult(data) }),
		) +
			1 <=
		maxBytes
	);
}
