import { Subscription } from "../adapter";
import { Worker } from "../application/worker";
import { DeliveryMode, type EventHandler } from "../index";
import { FakeBroker } from "../testing/fake-broker";
import { FakeDeliveredMessage } from "../testing/fake-delivered-message";
import { jsonEnvelope } from "./json-envelope";
import { nextTurn } from "./next-turn";
import { ObservedWorkerOptions, RunningWorkers } from "./running-workers";
import { sendEmail } from "./send-email";

export interface UnconfirmedDelivery {
	readonly sub: Subscription;
	readonly worker: Worker;
	readonly pending: Promise<FakeDeliveredMessage>;
	readonly msg: FakeDeliveredMessage;
	readonly restoreAcks: () => void;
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
		const sub = sendEmail({ handler, delivery });
		const worker = await workers.running(sub, options);

		const restoreAcks = broker.failAcksWith(refusal);

		const pending = broker.deliverFresh(sub, {
			id: "1",
			body: jsonEnvelope({ x: 1 }),
		});

		await nextTurn();

		return { sub, worker, pending, msg: broker.deliveries[0], restoreAcks };
	}
}
