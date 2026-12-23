import { ContractFixture } from "../contract-fixture";
import { outcomeOf } from "../readings/outcome-of";
import { declared } from "./declared";

export async function recreatedTopic(
	fixture: ContractFixture,
): Promise<unknown> {
	await declared(fixture, { subscriptions: ["charge"] });
	await fixture.resources.deleteTopic();

	const app = fixture.instance();

	app.topic(fixture.topic);
	app.on(fixture.subscription("charge"), fixture.handler());

	return outcomeOf(
		app.declare({
			recreate: [{ topic: fixture.topic }, fixture.subscription("charge")],
		}),
	);
}
