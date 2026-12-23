import { ContractFixture } from "../contract-fixture";
import { InstanceOptions } from "../drivers/case-instances";
import { SHORTEST_WINDOW } from "../shortest-retention";

export async function sweeping(
	fixture: ContractFixture,
	options?: InstanceOptions,
): Promise<void> {
	const app = fixture.instance(options);

	app.topic(fixture.topic, { retention: SHORTEST_WINDOW });
	await app.start();
}
