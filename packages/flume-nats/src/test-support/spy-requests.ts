import {
	Msg,
	NatsConnection,
	Payload,
	RequestOptions,
} from "@nats-io/transport-node";

import { StubReply } from "./stub-reply";

export class SpyRequests implements Pick<NatsConnection, "request"> {
	readonly sent: {
		readonly subject: string;
		readonly payload: string;
		readonly timeout: number;
	}[] = [];

	constructor(
		private readonly answer: () => Promise<Msg> = async () => new StubReply(),
	) {}

	async request(
		subject: string,
		payload?: Payload,
		opts?: RequestOptions,
	): Promise<Msg> {
		this.sent.push({
			subject,
			payload: String(payload),
			timeout: opts?.timeout ?? 0,
		});
		return this.answer();
	}
}
