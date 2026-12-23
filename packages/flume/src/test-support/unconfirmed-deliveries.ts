import { Worker } from "../application/worker";
import { DeliveryMode, type EventHandler, Subscription } from "../index";
import { FakeBroker } from "../testing/fake-broker";
import { FakeDeliveredMessage } from "../testing/fake-delivered-message";
import { CapturingConsumer } from "./capturing-consumer";
import { nextTurn } from "./event-loop-turn";
import { jsonEnvelope } from "./json-envelope";
import { ObservedWorkerOptions, RunningWorkers } from "./running-workers";
import { sendEmail } from "./send-email";

export interface UnconfirmedDelivery {
	readonly sub: Subscription;
	readonly worker: Worker;
	readonly pending: Promise<FakeDeliveredMessage>;
	readonly msg: FakeDeliveredMessage;
}

export class UnconfirmedDeliveries {
	constructor(
		private readonly props: {
			readonly workers: RunningWorkers;
			readonly broker: FakeBroker;
			readonly handler: EventHandler;
			readonly refusal: Error;
		},
	) {}

	async deliver({
		delivery = DeliveryMode.Competing,
		...options
	}: Partial<ObservedWorkerOptions> & {
		readonly delivery?: DeliveryMode;
	} = {}): Promise<UnconfirmedDelivery> {
		const { workers, broker, handler, refusal } = this.props;
		const consumer = new CapturingConsumer(broker);
		const sub = sendEmail({ handler, delivery });
		const worker = await workers.running(sub, { ...options, consumer });

		broker.failAcksWith(refusal);

		const pending = broker.deliverFresh(sub, {
			id: "1",
			body: jsonEnvelope({ x: 1 }),
		});

		await nextTurn();

		return { sub, worker, pending, msg: consumer.delivered[0] };
	}
}
