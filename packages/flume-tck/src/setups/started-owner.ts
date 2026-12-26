import { Flume, TopicOptions } from "@joaofnds/flume";

import { ContractFixture } from "../contract-fixture";

export async function startedOwner(
	fixture: ContractFixture,
	options: TopicOptions,
	topic = fixture.topic,
): Promise<Flume> {
	const owner = fixture.instance();

	owner.topic(topic, options);
	await owner.start();

	return owner;
}
