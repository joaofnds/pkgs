import { FakeDeliveredMessage } from "../testing/fake-delivered-message";

export class HeldAcknowledgement extends FakeDeliveredMessage {
	private readonly reply = Promise.withResolvers<void>();

	override async ack(): Promise<void> {
		await this.reply.promise;
		await super.ack();
	}

	confirm(): void {
		this.reply.resolve();
	}
}
