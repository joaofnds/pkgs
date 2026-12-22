import { SettlementUnconfirmedError } from "@joaofnds/flume";
import { Msg, NatsConnection, nanos } from "@nats-io/transport-node";
import { wentUnanswered } from "./jetstream-answers";
import { JetStreamDelivery } from "./nats-delivered-message";
import { NotAJetStreamDeliveryError } from "./not-a-jetstream-delivery-error";

/** How long an acknowledgement may wait for the server to confirm it. */
const ACK_TIMEOUT_MS = 5_000;
/** How long an extension or a hand-back may, short enough that a lost extension is sent again within its lease. */
const HOLD_TIMEOUT_MS = 1_000;
const ACK_PREFIX = "$JS.ACK.";

/** A delivery read from a pull's raw reply, settled on the reply's own subject. */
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
		const tokens = ackSubjectTokens(this.reply);
		if (tokens === undefined) throw new NotAJetStreamDeliveryError(this.reply);

		this.data = msg.data;
		this.info = { deliveryCount: Number(tokens[6]) };
		this.seq = Number(tokens[7]);
		this.timestampNanos = BigInt(tokens[9]);
	}

	extend(): Promise<void> {
		return this.confirmed("+WPI", HOLD_TIMEOUT_MS);
	}

	handBack(delayMs?: number): Promise<void> {
		const payload = delayMs
			? `-NAK ${JSON.stringify({ delay: nanos(delayMs) })}`
			: "-NAK";
		return this.confirmed(payload, HOLD_TIMEOUT_MS);
	}

	acknowledge(): Promise<void> {
		return this.confirmed("+ACK", ACK_TIMEOUT_MS);
	}

	/** Sends the settlement as a request, which the consumer's leader answers once it has taken it. */
	private async confirmed(payload: string, timeout: number): Promise<void> {
		try {
			await this.connection.request(this.reply, payload, { timeout });
		} catch (cause) {
			if (wentUnanswered(cause)) throw new SettlementUnconfirmedError(cause);

			throw cause;
		}
	}
}

/** Whether `subject` settles a delivery of the consumer. */
export function settlesDeliveryOf(
	{ stream, consumer }: { readonly stream: string; readonly consumer: string },
	subject: string,
): boolean {
	const tokens = ackSubjectTokens(subject);
	return tokens?.[4] === stream && tokens[5] === consumer;
}

/** The tokens of an acknowledgement subject in its long form, none when `subject` is not one. */
function ackSubjectTokens(subject: string): string[] | undefined {
	const tokens = subject.split(".");
	if (tokens.length === 9) tokens.splice(2, 0, "_", "");
	if (tokens.length < 11 || !subject.startsWith(ACK_PREFIX)) return undefined;

	return tokens;
}
