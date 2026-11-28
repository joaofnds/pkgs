import {
	Bytes,
	DeliveredMessage,
	DeliveryDisposition,
	DeliveryExecution,
	InvalidDeliveryError,
	isReplayId,
	SettlementUnconfirmedError,
	Topic,
	validateTopicFrame,
} from "@joaofnds/flume";
import { JsMsg } from "@nats-io/jetstream";
import { replayHeader } from "./nats-address";

export interface Settlement {
	readonly disposition?: DeliveryDisposition;
	park(destination: Topic, frame: Bytes): Promise<void>;
	ack(): Promise<boolean>;
	nack(delayMs?: number): Promise<void>;
}
export type SettlementFor = (
	msg: JsMsg,
	revoked: AbortSignal,
	execution: DeliveryExecution,
	replay?: "replay",
) => Settlement;

/** A JetStream delivery with the verified generation and execution of its receiving binding. */
export class NatsDeliveredMessage implements DeliveredMessage {
	get disposition() {
		return this.settlement.disposition;
	}
	readonly provenance;
	readonly replayId?: string;
	readonly invalidFrame?: {
		readonly format: "native-body";
		readonly cause: Error;
	};
	readonly id: string;
	readonly body: Bytes;
	readonly deliveryCount: number;
	private confirmation?: Promise<void>;
	private negative?: Promise<void>;

	constructor(
		msg: JsMsg,
		readonly topic: Topic,
		readonly instanceId: string | undefined,
		private readonly settlement: Settlement,
		readonly execution: DeliveryExecution,
		generation: string,
		replay?: "replay",
	) {
		const sequence = msg.seq;
		if (!Number.isSafeInteger(sequence) || sequence < 1) {
			throw new InvalidDeliveryError("sequence", "a positive safe integer");
		}
		// The sequence identifies this record within its JetStream stream.
		this.id = String(sequence);
		this.provenance = {
			generation,
			position: this.id,
			...(replay ? { route: replay } : {}),
		};
		try {
			if (replay) {
				const ids = msg.headers?.values(replayHeader);
				if (ids?.length !== 1 || !isReplayId(ids[0]))
					throw new InvalidDeliveryError(
						"replayId",
						"one 64-digit lowercase hex replay ID",
					);
				this.replayId = ids[0];
			}
			validateTopicFrame(topic, msg.data);
		} catch (cause) {
			if (!(cause instanceof Error)) throw cause;
			this.invalidFrame = { format: "native-body", cause };
		}
		this.body = msg.data;
		// deliveryCount is 1 on the first delivery, broker-tracked on every redelivery.
		this.deliveryCount = msg.info.deliveryCount;
	}

	park(destination: Topic, frame: Bytes): Promise<void> {
		return this.settlement.park(destination, frame);
	}

	ack(): Promise<void> {
		this.confirmation ??= this.negative
			? Promise.reject(new SettlementUnconfirmedError())
			: Promise.resolve().then(() => this.confirm());
		return this.confirmation;
	}

	private async confirm(): Promise<void> {
		let confirmed: boolean;
		try {
			confirmed = await this.settlement.ack();
		} catch (cause) {
			throw new SettlementUnconfirmedError(cause);
		}
		if (!confirmed) throw new SettlementUnconfirmedError();
	}

	nack(delayMs?: number): Promise<void> {
		this.negative ??= this.confirmation
			? Promise.reject(new SettlementUnconfirmedError())
			: Promise.resolve().then(() => this.negativeAck(delayMs));
		return this.negative;
	}

	private async negativeAck(delayMs?: number): Promise<void> {
		try {
			await this.settlement.nack(delayMs);
		} catch (cause) {
			throw new SettlementUnconfirmedError(cause);
		}
	}
}
