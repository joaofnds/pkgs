import {
	connect,
	createInbox,
	Msg,
	NatsConnection,
	Subscription,
} from "@nats-io/transport-node";

import { brokerUrl } from "../broker-url";

export class HandAnsweredServer implements AsyncDisposable {
	private constructor(
		private readonly connection: NatsConnection,
		private readonly requests: Subscription,
		readonly subject: string,
	) {}

	static async start(): Promise<HandAnsweredServer> {
		const connection = await connect({ servers: brokerUrl() });
		const subject = createInbox();
		const requests = connection.subscribe(subject);

		await connection.flush();

		return new HandAnsweredServer(connection, requests, subject);
	}

	async nextRequest(): Promise<Msg> {
		for await (const request of this.requests) return request;

		throw new Error("the server closed before a request arrived");
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.connection.close();
	}
}
