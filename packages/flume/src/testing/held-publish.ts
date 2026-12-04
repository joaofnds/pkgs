import { Topic } from "../domain/topic";
import { Bytes } from "../ports/codec";

export class HeldPublish {
	private readonly settlement = Promise.withResolvers<void>();

	constructor(
		readonly topic: Topic,
		readonly body: Bytes,
	) {}

	get settled(): Promise<void> {
		return this.settlement.promise;
	}

	confirm(): void {
		this.settlement.resolve();
	}

	fail(error: unknown): void {
		this.settlement.reject(error);
	}
}
