import {
	RetentionSweep,
	SubscriptionAddress,
	SubscriptionGaps,
} from "@joaofnds/flume";

export async function gapsOf(
	retention: RetentionSweep,
	{ topic, name }: SubscriptionAddress,
): Promise<SubscriptionGaps | undefined> {
	const gaps = await retention.gaps(topic);
	return gaps.find(({ subscription }) => subscription.name === name);
}
