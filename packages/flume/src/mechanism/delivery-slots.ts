import { DeliveredMessage } from "../ports/consumer";
import { SlottedMessage } from "./slotted-message";

/** How many deliveries one slot may leave waiting for the broker's confirmation, its own next one included. */
const UNSETTLED_PER_SLOT = 2;

/**
 * Bounds what a consumer reads. Flume acknowledges a delivery once its handler
 * has finished, so the delivery gives its slot up then, and the consumer reads
 * the next one while the broker confirms the last.
 */
export class DeliverySlots {
	private readonly held = new Set<DeliveredMessage>();
	private readonly unsettled = new Set<Promise<void>>();
	private waiting?: PromiseWithResolvers<void>;

	constructor(private readonly slots: number) {}

	/** How many deliveries the consumer may read now. */
	get free(): number {
		return Math.min(
			this.slots - this.held.size,
			this.slots * UNSETTLED_PER_SLOT - this.unsettled.size,
		);
	}

	/** Resolves once a slot is free. */
	freed(): Promise<void> {
		if (this.free > 0) return Promise.resolve();

		this.waiting ??= Promise.withResolvers<void>();

		return this.waiting.promise;
	}

	/** Resolves once every delivery has settled. */
	async settled(): Promise<void> {
		await Promise.all(this.unsettled);
	}

	/** A delivery whose `deliver` rejects frees its slot too, since the broker delivers it again once its lease ends. */
	run(
		msg: DeliveredMessage,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): void {
		const settle = () => {
			this.unsettled.delete(delivery);
			this.release(msg);
		};

		this.held.add(msg);
		const delivery: Promise<void> = deliver(
			new SlottedMessage(msg, () => this.release(msg)),
		).then(settle, settle);

		this.unsettled.add(delivery);
	}

	private release(msg: DeliveredMessage): void {
		this.held.delete(msg);
		if (this.free === 0) return;

		this.waiting?.resolve();
		this.waiting = undefined;
	}
}
