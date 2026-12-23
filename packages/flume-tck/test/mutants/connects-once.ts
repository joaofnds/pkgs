import { BrokerDecorator } from "@joaofnds/flume-test-support";

export class ConnectsOnce extends BrokerDecorator {
	private closed = false;

	override async connect(signal: AbortSignal): Promise<void> {
		if (this.closed) return;

		await this.inner.connect(signal);
	}

	override close(signal: AbortSignal): Promise<void> {
		this.closed = true;
		return this.inner.close(signal);
	}
}
