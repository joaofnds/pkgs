import { ContractFixture } from "../contract-fixture";
import { SHORTEST_WINDOW } from "../shortest-retention";

export async function retiredCharge(fixture: ContractFixture): Promise<void> {
	const declaring = fixture.instance();

	declaring.topic(fixture.topic, { retention: SHORTEST_WINDOW });
	declaring.on(fixture.subscription("charge"), fixture.handler());
	await declaring.declare();

	await fixture.instance().retire([fixture.subscription("charge")]);
}
