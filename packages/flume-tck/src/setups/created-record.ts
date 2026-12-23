import { ContractFixture } from "../contract-fixture";
import { startedOwner } from "./started-owner";

export async function createdRecord(fixture: ContractFixture): Promise<void> {
	await startedOwner(fixture, {}, `${fixture.topic}.earlier`);
}
