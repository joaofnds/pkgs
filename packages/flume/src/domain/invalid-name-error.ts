import { NameKind } from "./name-kind";
import { shownValue } from "./shown-value";

export class InvalidNameError extends Error {
	constructor(
		readonly kind: NameKind,
		readonly value: unknown,
		readonly maxLength: number,
	) {
		super(
			`${shownValue(value)} is not a ${kind} name: it must be 1 to ${maxLength} lowercase letters, digits and hyphens, in segments joined by single dots`,
		);
		this.name = "InvalidNameError";
	}
}
