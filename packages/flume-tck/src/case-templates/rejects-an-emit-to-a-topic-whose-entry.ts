import { assertClaim } from "../assert-claim";
import { ContractCase } from "../contract-case";
import { outcomeOf } from "../readings/outcome-of";
import { EntryChange } from "../record-entry";
import { declared } from "../setups/declared";
import { startedProducer } from "../setups/started-producer";

export function rejectsAnEmitToATopicWhoseEntry(
	change: EntryChange,
	rejection: string,
): ContractCase {
	return async (fixture) => {
		await declared(fixture);
		await fixture.records.rewriteTopic(change);

		const producer = await startedProducer(fixture);

		const outcome = await outcomeOf(producer.emit(fixture.topic, "unreadable"));

		assertClaim({
			claim: "the emit is rejected with the cause the topic's entry gives",
			actual: outcome,
			expected: rejection,
		});
	};
}
