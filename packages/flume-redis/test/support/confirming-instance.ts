import { Flume, Retention } from "@joaofnds/flume";
import { RedisConfirmation } from "../../src/index";
import { BillingInstances } from "./billing-instances";

const HOUR_MS = 60 * 60 * 1000;
/** Outlasts the confirmation's own 5 s wait, so the broker's answer arrives before the dispatcher's deadline. */
const PUBLISH_DEADLINE_MS = 10_000;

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
		publishDeadlineMs: PUBLISH_DEADLINE_MS,
	});

	flume.topic(topic, { retention: Retention.window({ maxAgeMs: HOUR_MS }) });
	await flume.start();

	return flume;
}
