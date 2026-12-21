import { type Attributes, tokens } from "./markup.js";

const bodyReasons = {
	challenge: "BOT_CHALLENGE",
	consent: "CONSENT_WALL",
	login: "PASSWORD_FORM",
	declaration: "ELIGIBILITY_DECLARATION",
	registration: "REGISTRATION_FORM",
	paywall: "PAYWALL",
	uncertain: "AMBIGUOUS_GATE",
} as const;

export type AccessGate = keyof typeof bodyReasons;

type Control =
	| "button"
	| "submit"
	| "challenge"
	| "declaration"
	| "password"
	| "newPassword"
	| "email"
	| "subscribe";
type Form = { action: string; modal: boolean; controls: Set<Control> };
type Dialog = { id: string; controls: Set<Control> };
type Frame = {
	tag: string;
	ignored: boolean;
	hidesContent: boolean;
	form?: Form;
	dialog?: Dialog;
};

const voidElements = new Set([
	"area",
	"base",
	"br",
	"col",
	"embed",
	"hr",
	"img",
	"input",
	"link",
	"meta",
	"param",
	"source",
	"track",
	"wbr",
]);

// Recover a form after an unclosed paragraph only in ordinary HTML button
// scope. Leave inherited visibility alone across other parsing contexts.
const otherContexts = new Set(["math", "select", "svg"]);
const scopeBoundary = new Set([
	...otherContexts,
	"applet",
	"button",
	"caption",
	"html",
	"marquee",
	"object",
	"table",
	"td",
	"th",
	"template",
]);

function closeParagraph(stack: Frame[]) {
	for (let i = stack.length - 1; i >= 0; i--) {
		if (scopeBoundary.has(stack[i].tag)) return;
		if (stack[i].tag !== "p" && stack[i].hidesContent) return;
		if (stack[i].tag === "p") {
			stack.length = i;
			return;
		}
	}
}

function endpoint(value: string | undefined, url: string) {
	if (!value?.trim()) return "";
	try {
		const target = new URL(value, url);
		if (target.protocol !== "http:" && target.protocol !== "https:") return "";
		return (
			target.pathname.replace(/\/$/, "").split("/").at(-1)?.toLowerCase() ?? ""
		);
	} catch {
		return "";
	}
}

function controls(tag: string, attrs: Attributes, url: string): Control[] {
	if ("disabled" in attrs) return [];
	const type = attrs.type?.toLowerCase();
	const name = attrs.name?.toLowerCase();
	if (tag === "button")
		return !type || type === "submit" ? ["button", "submit"] : ["button"];
	if (tag === "a" && endpoint(attrs.href, url) === "subscribe")
		return ["subscribe"];
	if (tag === "input") {
		if (type === "submit") return ["button", "submit"];
		if (type === "email") return ["email"];
		if (type === "password")
			return attrs.autocomplete
				?.toLowerCase()
				.split(/\s+/)
				.includes("new-password")
				? ["newPassword"]
				: ["password"];
		if (type === "hidden" && name === "challenge-token") return ["challenge"];
	}
	if (
		(tag === "select" ||
			(tag === "input" && (type === "checkbox" || type === "radio"))) &&
		"required" in attrs &&
		["country", "residency", "eligibility"].includes(name ?? "")
	)
		return ["declaration"];
	return [];
}

function classifyForm(form: Form, primary: boolean): AccessGate | undefined {
	const { action, controls } = form;
	if ((primary || form.modal) && controls.has("submit")) {
		if (action === "challenge" && controls.has("challenge")) return "challenge";
		if (
			["eligibility", "declaration"].includes(action) &&
			controls.has("declaration")
		)
			return "declaration";
		if (controls.has("newPassword") && controls.has("email"))
			return "registration";
	}
	if (controls.has("password")) return "login";
}

export function bodyGate(
	text: string,
	url: string,
): readonly [AccessGate, string] | undefined {
	const stack: Frame[] = [];
	const forms: Form[] = [];
	const dialogs: Dialog[] = [];
	let article = false;
	for (const token of tokens(text)) {
		if (token.kind === "end") {
			for (let i = stack.length - 1; i >= 0; i--) {
				if (stack[i].tag !== token.name) continue;
				stack.length = i;
				break;
			}
			continue;
		}
		if (token.kind !== "start") continue;
		const { name: tag, attrs } = token;
		if (tag === "plaintext") {
			if (stack.some((frame) => otherContexts.has(frame.tag))) continue;
			break;
		}
		if (tag === "p" || (tag === "form" && !stack.at(-1)?.form))
			closeParagraph(stack);
		const parent = stack.at(-1);
		const hidesContent = Boolean(
			"hidden" in attrs ||
				"inert" in attrs ||
				attrs["aria-hidden"]?.toLowerCase() === "true" ||
				(tag === "dialog" && !("open" in attrs)) ||
				(tag === "fieldset" && "disabled" in attrs),
		);
		const ignored = Boolean(parent?.ignored || hidesContent);
		let { form, dialog } = parent ?? {};
		if (!ignored) {
			if (tag === "article") article = true;
			if (
				(tag === "dialog" || attrs.role?.toLowerCase() === "dialog") &&
				attrs["aria-modal"]?.toLowerCase() === "true"
			) {
				dialog = { id: attrs.id?.toLowerCase() ?? "", controls: new Set() };
				dialogs.push(dialog);
			}
			if (tag === "form" && !form) {
				form = {
					action: endpoint(attrs.action, url),
					modal: Boolean(dialog),
					controls: new Set(),
				};
				forms.push(form);
			}
			if (form || dialog) {
				for (const control of controls(tag, attrs, url)) {
					form?.controls.add(control);
					dialog?.controls.add(control);
				}
			}
		}
		// A slash does not close an ordinary non-void HTML element.
		if (!voidElements.has(tag))
			stack.push({ tag, ignored, hidesContent, form, dialog });
	}

	const found = new Set<AccessGate>();
	for (const form of forms) {
		const gate = classifyForm(form, !article);
		if (gate) found.add(gate);
	}
	for (const { id, controls } of dialogs) {
		if (id === "cookie-consent" && controls.has("button")) found.add("consent");
		if (id === "paywall" && controls.has("subscribe")) found.add("paywall");
	}
	const gate = found.size > 1 ? "uncertain" : found.values().next().value;
	return gate ? [gate, bodyReasons[gate]] : undefined;
}
