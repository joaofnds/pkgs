import {
	RetentionSweep,
	SubscriptionAddress,
	SubscriptionGaps,
} from "@joaofnds/flume/adapter";

export async function maybeGapsOf(
	retention: RetentionSweep,
	{ topic, name }: SubscriptionAddress,
): Promise<SubscriptionGaps | undefined> {
	const gaps = await retention.gaps(topic);
	return gaps.find(({ subscription }) => subscription.name === name);
}
