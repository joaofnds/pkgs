import { SettlementUnconfirmedError } from "@joaofnds/flume/adapter";
import { Msg, nanos, NatsConnection } from "@nats-io/transport-node";

import { maybeAckSubject } from "./ack-subject";
import { JetStreamDelivery } from "./nats-delivered-message";
import { NotAJetStreamDeliveryError } from "./not-a-jetstream-delivery-error";
import { wentUnanswered } from "./request-failures";

/** Any longer, and a settlement lost with its connection may not be sent again before the lease ends. */
const CONFIRMATION_TIMEOUT_MS = 1_000;

export class ReplyDelivery implements JetStreamDelivery {
	readonly seq: number;
	readonly data: Uint8Array;
	readonly info: { readonly deliveryCount: number };
	readonly timestampNanos: bigint;
	private readonly reply: string;

	constructor(
		msg: Msg,
		private readonly connection: Pick<NatsConnection, "request">,
	) {
		this.reply = msg.reply ?? "";

		const ack = maybeAckSubject(this.reply);
		if (ack === undefined) throw new NotAJetStreamDeliveryError(this.reply);

		this.data = msg.data;
		this.info = { deliveryCount: ack.deliveryCount };
		this.seq = ack.streamSequence;
		this.timestampNanos = ack.timestampNanos;
	}

	extend(): Promise<void> {
		return this.confirmed("+WPI");
	}

	handBack(delayMs: number): Promise<void> {
		const payload =
			delayMs > 0
				? `-NAK ${JSON.stringify({ delay: nanos(delayMs) })}`
				: "-NAK";
		return this.confirmed(payload);
	}

	acknowledge(): Promise<void> {
		return this.confirmed("+ACK");
	}

	private async confirmed(payload: string): Promise<void> {
		try {
			await this.connection.request(this.reply, payload, {
				timeout: CONFIRMATION_TIMEOUT_MS,
			});
		} catch (cause) {
			if (wentUnanswered(cause)) throw new SettlementUnconfirmedError(cause);

			throw cause;
		}
	}
}

export function settlesDeliveryOf(
	{ stream, consumer }: { readonly stream: string; readonly consumer: string },
	subject: string,
): boolean {
	const ack = maybeAckSubject(subject);
	return ack?.stream === stream && ack.consumer === consumer;
}
