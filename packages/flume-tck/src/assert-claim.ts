import { isDeepStrictEqual } from "node:util";

import { ContractViolationError } from "./contract-violation-error";

export function assertClaim<T>(props: {
	readonly claim: string;
	readonly actual: T;
	readonly expected: NoInfer<T>;
}): void {
	if (!isDeepStrictEqual(props.actual, props.expected)) {
		throw new ContractViolationError(props);
	}
}
