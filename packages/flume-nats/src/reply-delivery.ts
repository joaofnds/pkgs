import { Msg, NatsConnection } from "@nats-io/transport-node";
import { JetStreamDelivery } from "./nats-delivered-message";
import { NotAJetStreamDeliveryError } from "./not-a-jetstream-delivery-error";

/** The acknowledgement timeout the JetStream client gives the deliveries it fetches. */
const ACK_TIMEOUT_MS = 5_000;
const NANOS_PER_MS = 1_000_000;

/** A delivery read from a pull's raw reply, acknowledged on the reply's own subject. */
export class ReplyDelivery implements JetStreamDelivery {
	readonly seq: number;
	readonly data: Uint8Array;
	readonly info: { readonly deliveryCount: number };
	readonly timestampNanos: bigint;
	private readonly reply: string;

	constructor(
		private readonly msg: Msg,
		private readonly connection: Pick<NatsConnection, "request">,
	) {
		this.reply = msg.reply ?? "";
		const tokens = ackSubjectTokens(this.reply);
		this.data = msg.data;
		this.info = { deliveryCount: Number(tokens[6]) };
		this.seq = Number(tokens[7]);
		this.timestampNanos = BigInt(tokens[9]);
	}

	working(): void {
		this.msg.respond("+WPI");
	}

	nak(millis?: number): void {
		if (millis) {
			this.msg.respond(
				`-NAK ${JSON.stringify({ delay: millis * NANOS_PER_MS })}`,
			);
			return;
		}
		this.msg.respond("-NAK");
	}

	async ackAck(): Promise<boolean> {
		await this.connection.request(this.reply, "+ACK", {
			timeout: ACK_TIMEOUT_MS,
		});
		return true;
	}
}

function ackSubjectTokens(reply: string): string[] {
	const tokens = reply.split(".");
	if (tokens.length === 9) tokens.splice(2, 0, "_", "");
	if (tokens.length < 11 || tokens[0] !== "$JS" || tokens[1] !== "ACK")
		throw new NotAJetStreamDeliveryError(reply);

	return tokens;
}
