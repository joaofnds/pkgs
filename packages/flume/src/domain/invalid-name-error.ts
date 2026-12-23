import { NameKind } from "./name-kind";

export class InvalidNameError extends Error {
	constructor(
		readonly kind: NameKind,
		readonly value: unknown,
		readonly maxLength: number,
	) {
		super(
			`a ${kind} name must be 1 to ${maxLength} lowercase letters, digits and hyphens, in segments joined by single dots`,
		);
		this.name = "InvalidNameError";
	}
}
