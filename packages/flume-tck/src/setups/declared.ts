import { ContractFixture } from "../contract-fixture";

export async function declared(
	fixture: ContractFixture,
	{
		topic = fixture.topic,
		subscriptions = [],
	}: {
		readonly topic?: string;
		readonly subscriptions?: readonly string[];
	} = {},
): Promise<void> {
	const declaring = fixture.instance();

	declaring.topic(topic);

	for (const name of subscriptions) {
		declaring.on({ topic, subscription: name }, fixture.handler());
	}

	await declaring.declare();
}
