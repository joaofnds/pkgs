import {
	connect,
	ConnectionOptions,
	NatsConnection,
} from "@nats-io/transport-node";

import { brokerUrl } from "../broker-url";

export interface ApiRequest {
	readonly subject: string;
	readonly body: string;
}

export class ApiRequests implements AsyncDisposable {
	private readonly requests: ApiRequest[] = [];

	private constructor(private readonly listener: NatsConnection) {}

	static async on(
		subject: string,
		options: ConnectionOptions = {},
	): Promise<ApiRequests> {
		const listener = await connect({ servers: brokerUrl(), ...options });
		const heard = new ApiRequests(listener);

		listener.subscribe(subject, {
			callback: (_, message) => {
				heard.requests.push({
					subject: message.subject,
					body: message.string(),
				});
			},
		});
		await listener.flush();

		return heard;
	}

	async heard(): Promise<readonly ApiRequest[]> {
		await this.listener.flush();
		return this.requests;
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.listener.close();
	}
}
