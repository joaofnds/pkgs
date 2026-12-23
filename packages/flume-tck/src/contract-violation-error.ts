import { inspect } from "node:util";

export class ContractViolationError extends Error {
	readonly claim: string;
	readonly actual: unknown;
	readonly expected: unknown;

	constructor(props: {
		readonly claim: string;
		readonly actual: unknown;
		readonly expected: unknown;
	}) {
		super(
			`${props.claim}: expected ${inspect(props.expected)}, received ${inspect(props.actual)}`,
		);
		this.name = "ContractViolationError";
		this.claim = props.claim;
		this.actual = props.actual;
		this.expected = props.expected;
	}
}
