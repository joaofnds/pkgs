import { Flume, type SubscriptionHealth } from "../index";
import { RecordingHandler } from "../testing/recording-handler";

export async function startCharge(
	flume: Flume,
	maxAttempts: number,
): Promise<SubscriptionHealth> {
	flume.topic("orders");

	const charge = flume.on(
		{ topic: "orders", subscription: "charge" },
		new RecordingHandler(),
		{
			retry: { maxAttempts },
		},
	);

	await flume.start();

	return charge;
}
