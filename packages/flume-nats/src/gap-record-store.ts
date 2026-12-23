import {
	FlumeInstance,
	LostResource,
	pause,
	SubscriptionAddress,
	SubscriptionGaps,
	Topic,
	TopologyReadRefusedError,
} from "@joaofnds/flume";
import { StoredMsg } from "@nats-io/jetstream";
import { GapRecord, gapRecordOf, Losses, lossRecordOf } from "./gap-record";
import { NO_LOSSES, subscriptionGaps } from "./gap-totals";
import { meetsAnotherWrite } from "./jetstream-answers";
import { JetStreamSession } from "./jetstream-session";
import { jittered } from "./jittered";
import { LossRecordContendedError } from "./loss-record-contended-error";
import {
	consumerName,
	gapRecordSubject,
	lossRecordSubject,
	TOPOLOGY_STREAM,
} from "./nats-names";
import { lastOnSubject } from "./stream-lookups";

/** The most writes one loss makes to a record other instances keep changing; the sweeper makes the loss again at the topic's next turn. */
const LOSS_RECORD_WRITES = 10;

export const LOSS_RETRY_DELAY_MS = 20;

const NO_RECORD: GapRecord = {
	totals: {},
	parked: undefined,
	intent: undefined,
	sweptAtMs: undefined,
};

export interface StoredGapRecord {
	readonly sequence: number;
	readonly record: GapRecord;
	readonly writtenAtMs: number;
}

/** Each topic's gap record, which its sweeps write, and its loss record, which the losses found outside a sweep write. Every write is a compare-and-set on the record's last sequence. */
export class GapRecordStore {
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly instance: Pick<FlumeInstance, "clock" | "random">,
	) {}

	async read(topic: Topic): Promise<StoredGapRecord> {
		const stored = await this.latest(gapRecordSubject(topic));
		if (stored === undefined)
			return { sequence: 0, record: NO_RECORD, writtenAtMs: 0 };

		return {
			sequence: stored.seq,
			record: gapRecordOf(stored),
			writtenAtMs: stored.time.getTime(),
		};
	}

	/** Writes over the record at `sequence`, keeping what `record` holds and `written` does not name, and resolves with the new sequence. */
	async write(
		topic: Topic,
		{ sequence, record }: StoredGapRecord,
		written: GapRecord,
	): Promise<number> {
		const { seq } = await this.session().client.publish(
			gapRecordSubject(topic),
			JSON.stringify({ ...record, ...written }),
			{ expect: { lastSubjectSequence: sequence } },
		);

		return seq;
	}

	async lost(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<void> {
		const { clock, random } = this.instance;

		for (let write = 1; write <= LOSS_RECORD_WRITES; write += 1) {
			if (await this.addLoss(subscription, resource)) return;

			await pause(jittered(LOSS_RETRY_DELAY_MS, random), {
				clock,
				signals: [],
			});
		}

		throw new LossRecordContendedError(lossRecordSubject(subscription.topic));
	}

	async gaps(topic: Topic): Promise<readonly SubscriptionGaps[]> {
		const { record } = await this.read(topic);
		const losses = await this.latest(lossRecordSubject(topic));

		return subscriptionGaps(
			topic,
			record,
			losses === undefined ? {} : lossRecordOf(losses),
		);
	}

	/** Resolves whether the loss was written, rather than beaten by another write. */
	private async addLoss(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<boolean> {
		const subject = lossRecordSubject(subscription.topic);
		const consumer = consumerName(subscription);
		const stored = await this.latest(subject);
		const record = stored === undefined ? {} : lossRecordOf(stored);
		const next = lossesWith(record[consumer] ?? NO_LOSSES, resource);

		try {
			await this.session().client.publish(
				subject,
				JSON.stringify({ ...record, [consumer]: next }),
				{ expect: { lastSubjectSequence: stored?.seq ?? 0 } },
			);

			return true;
		} catch (cause) {
			if (meetsAnotherWrite(cause)) return false;

			throw cause;
		}
	}

	private async latest(subject: string): Promise<StoredMsg | undefined> {
		const { manager, state } = this.session();
		if (!state.connected) throw new TopologyReadRefusedError("disconnected");

		return lastOnSubject(manager, { stream: TOPOLOGY_STREAM, subject });
	}
}

function lossesWith(losses: Losses, resource: LostResource): Losses {
	return resource === "parking"
		? { ...losses, parkedUnknown: losses.parkedUnknown + 1 }
		: { ...losses, unknown: losses.unknown + 1 };
}
