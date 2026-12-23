import { Clock } from "@joaofnds/flume";
import {
	Msg,
	NatsConnection,
	Payload,
	RequestOptions,
} from "@nats-io/transport-node";

export class RequestsPerTurn implements Pick<NatsConnection, "request"> {
	private waiting?: Promise<void>;

	constructor(
		private readonly connection: Pick<NatsConnection, "request">,
		private readonly clock: Pick<Clock, "turnEnd">,
	) {}

	async request(
		subject: string,
		payload?: Payload,
		options?: RequestOptions,
	): Promise<Msg> {
		this.waiting ??= this.clock.turnEnd().finally(() => {
			this.waiting = undefined;
		});

		await this.waiting;

		return this.connection.request(subject, payload, options);
	}
}
