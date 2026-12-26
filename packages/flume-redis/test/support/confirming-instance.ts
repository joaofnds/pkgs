import { Flume, Retention } from "@joaofnds/flume";

import { RedisConfirmation } from "../../src/index";
import { CONFIRMATION_TIMEOUT_MS } from "../../src/write-confirmation";
import { BillingInstances } from "./billing-instances";

const HOUR_MS = 60 * 60 * 1000;
const DEADLINE_PAST_CONFIRMATION_MS = 2 * CONFIRMATION_TIMEOUT_MS;

export async function confirmingInstance(
	instances: BillingInstances,
	{
		topic,
		...broker
	}: {
		readonly topic: string;
		readonly url: string;
		readonly confirm: RedisConfirmation;
		readonly deduplication?: boolean;
	},
): Promise<Flume> {
	const flume = instances.open(broker, {
		publishDeadlineMs: DEADLINE_PAST_CONFIRMATION_MS,
	});

	flume.topic(topic, { retention: Retention.window({ maxAgeMs: HOUR_MS }) });
	await flume.start();

	return flume;
}
