export type { AccessGate } from "./gates.js";
export {
	classifyResponse,
	isDocumentUrl,
	type Classification,
} from "./classify.js";
export { extractEmbedded, extractFeed, extractSitemap } from "./structured.js";
export { decodeBody, extractLinks } from "./html.js";
export { parseRobots } from "./robots.js";
export type { Edge, Extraction, Limits } from "./edges.js";
