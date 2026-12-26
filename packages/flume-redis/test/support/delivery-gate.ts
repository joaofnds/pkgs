import { DeliveredMessage } from "@joaofnds/flume/adapter";

import { RecordingDeliveries } from "./recording-deliveries";

export class DeliveryGate implements Disposable {
	readonly deliveries = new RecordingDeliveries();
	private held = Promise.withResolvers<void>();
	private opened = false;

	readonly deliver = async (msg: DeliveredMessage): Promise<void> => {
		await this.deliveries.deliver(msg);
		if (!this.opened) await this.held.promise;
	};

	release(): void {
		const held = this.held;

		this.held = Promise.withResolvers<void>();
		held.resolve();
	}

	open(): void {
		this.opened = true;
		this.held.resolve();
	}

	[Symbol.dispose](): void {
		this.open();
	}
}
