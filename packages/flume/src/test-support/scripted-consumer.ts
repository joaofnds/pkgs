import { ConsumerLifetime } from "../mechanism/consumer-lifetime";
import { PreparedConsumer } from "../ports/consumer";

export class ScriptedConsumer implements PreparedConsumer {
	readonly lifetime = new ConsumerLifetime("starting");
	stopped = false;

	private readonly activation?: Error;
	private readonly rollback?: Error;

	constructor(
		failures: { readonly activation?: Error; readonly rollback?: Error } = {},
	) {
		this.activation = failures.activation;
		this.rollback = failures.rollback;
	}

	async activate(): Promise<void> {
		if (this.activation) throw this.activation;
	}

	async stop(): Promise<void> {
		this.stopped = true;
		if (this.rollback) throw this.rollback;
	}
}
