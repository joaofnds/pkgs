import { JsonDecodingError } from "./json-decoding-error";

export const MAX_CONTAINER_DEPTH = 64;

export function validateJsonDepth(text: string): void {
	let depth = 0;
	let inString = false;
	for (let index = 0; index < text.length; index++) {
		const char = text[index];
		if (inString && char === "\\") {
			index++;
		} else if (char === '"') {
			inString = !inString;
		} else if (!inString && (char === "[" || char === "{")) {
			depth++;
			if (depth > MAX_CONTAINER_DEPTH) throw new JsonDecodingError("depth");
		} else if (!inString && (char === "]" || char === "}")) {
			depth--;
		}
	}
}
