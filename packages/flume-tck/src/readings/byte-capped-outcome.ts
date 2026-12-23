import { ContractFixture } from "../contract-fixture";

export function byteCappedOutcome(
	fixture: ContractFixture,
	capped: string,
): string {
	return fixture.capsTopicBytes ? capped : "retention.maxBytes";
}
