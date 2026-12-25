import { type Consumer, type PreparedConsumer, Subscription } from "../adapter";

export class HeldPreparation implements Consumer {
	readonly opened: string[] = [];
	private readonly preparing = Promise.withResolvers<void>();
	private readonly prepared = Promise.withResolvers<PreparedConsumer>();
	readonly entered = this.preparing.promise;

	async prepare(sub: Subscription): Promise<PreparedConsumer> {
		this.opened.push(sub.name);
		this.preparing.resolve();

		return this.prepared.promise;
	}

	finish(handle: PreparedConsumer): void {
		this.prepared.resolve(handle);
	}
}
