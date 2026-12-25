import { Subscription } from "../adapter";
import { DeliveryMode } from "../index";
import { FakeBroker } from "../testing/fake-broker";
import { FakeDeliveredMessage } from "../testing/fake-delivered-message";
import { RecordingHandler } from "../testing/recording-handler";
import { DeclaredWorker } from "./declared-worker";
import { jsonEnvelope } from "./json-envelope";
import { nextTurn } from "./next-turn";
import { RunningWorkers } from "./running-workers";
import { sendEmail } from "./send-email";

export async function failingBroadcast(
	{
		broker,
		workers,
		handler,
	}: {
		readonly broker: FakeBroker;
		readonly workers: RunningWorkers;
		readonly handler: RecordingHandler;
	},
	terms: { readonly maxAttempts?: number; readonly leaseMs?: number } = {},
): Promise<{
	readonly sub: Subscription;
	readonly worker: DeclaredWorker;
	readonly delivering: Promise<FakeDeliveredMessage>;
	readonly succeed: () => void;
}> {
	const sub = sendEmail({
		handler,
		delivery: DeliveryMode.Broadcast,
		...terms,
	});
	const worker = await workers.running(sub);
	const succeed = handler.fail();

	const delivering = broker.deliverFresh(sub, {
		id: "1",
		body: jsonEnvelope({}),
	});
	await nextTurn();

	return { sub, worker, delivering, succeed };
}
