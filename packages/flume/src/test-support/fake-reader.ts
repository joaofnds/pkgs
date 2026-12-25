import { ConsumerLifetime, type PreparedConsumer } from "../adapter";

export class FakeReader implements PreparedConsumer {
	readonly lifetime = new ConsumerLifetime("starting");
	hasPulled = false;
	open = true;

	async activate(): Promise<void> {
		this.hasPulled = true;
		this.lifetime.run();
	}

	async stop(): Promise<void> {
		this.open = false;
	}
}
