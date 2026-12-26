import { Flume } from "@joaofnds/flume";

import { ContractFixture } from "../contract-fixture";
import { InstanceOptions } from "../drivers/case-instances";

export async function startedProducer(
	fixture: ContractFixture,
	options?: InstanceOptions,
): Promise<Flume> {
	const producer = fixture.instance(options);

	await producer.start();

	return producer;
}
