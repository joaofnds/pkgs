import { isDeepStrictEqual } from "node:util";
import { ContractViolationError } from "./contract-violation-error";

export function assertClaim(props: {
	claim: string;
	actual: unknown;
	expected: unknown;
}): void {
	if (!isDeepStrictEqual(props.actual, props.expected))
		throw new ContractViolationError(props);
}
