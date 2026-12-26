import { ConditionUnmetError } from "@joaofnds/flume-test-support";

import { ContractViolationError } from "../src/contract-violation-error";

export function failedOn(failure: unknown): unknown {
	if (failure instanceof ConditionUnmetError) return failure.condition;

	if (failure instanceof ContractViolationError) return failure.claim;

	return failure;
}
