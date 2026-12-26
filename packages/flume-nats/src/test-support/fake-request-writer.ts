import { Msg, NatsConnection } from "@nats-io/transport-node";

import { StubReply } from "./stub-reply";

export class FakeRequestWriter implements Pick<NatsConnection, "request"> {
	readonly writes: string[][] = [];
	private buffered: string[] = [];

	async request(subject: string): Promise<Msg> {
		if (this.buffered.length === 0) queueMicrotask(() => this.write());

		this.buffered.push(subject);

		return new StubReply(subject);
	}

	private write(): void {
		this.writes.push(this.buffered);
		this.buffered = [];
	}
}
