import { DeliveredMessage } from "../ports/consumer";
import { SlottedMessage } from "./slotted-message";

const UNSETTLED_PER_SLOT = 2;

/** A delivery gives its slot up when flume acknowledges it, before the broker confirms that, so a slow confirmation holds no handler back. */
export class DeliverySlots {
	private readonly held = new Set<DeliveredMessage>();
	private readonly unsettled = new Set<Promise<void>>();
	private waiting?: PromiseWithResolvers<void>;

	constructor(private readonly slots: number) {}

	get free(): number {
		return Math.min(
			this.slots - this.held.size,
			this.slots * UNSETTLED_PER_SLOT - this.unsettled.size,
		);
	}

	freed(): Promise<void> {
		if (this.free > 0) return Promise.resolve();

		this.waiting ??= Promise.withResolvers<void>();

		return this.waiting.promise;
	}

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
