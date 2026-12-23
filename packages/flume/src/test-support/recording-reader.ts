import { ConsumerLifetime, type PreparedConsumer } from "../index";

export class RecordingReader implements PreparedConsumer {
	readonly lifetime = new ConsumerLifetime("starting");
	readonly calls: ("activate" | "stop")[] = [];

	async activate(): Promise<void> {
		this.lifetime.run();
		this.calls.push("activate");
	}

	async stop(): Promise<void> {
		this.calls.push("stop");
	}
}
