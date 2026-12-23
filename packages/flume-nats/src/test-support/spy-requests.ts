import {
	Msg,
	NatsConnection,
	Payload,
	RequestOptions,
} from "@nats-io/transport-node";
import { ReplyMsg } from "./reply-msg";

export class SpyRequests implements Pick<NatsConnection, "request"> {
	readonly sent: { subject: string; payload: string; timeout: number }[] = [];

	constructor(
		private readonly answer: () => Promise<Msg> = async () => new ReplyMsg(),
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
