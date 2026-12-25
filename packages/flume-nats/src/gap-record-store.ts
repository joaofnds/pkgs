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
import { lossesOf, subscriptionGaps } from "./gap-totals";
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
import { maybeLastOnSubject } from "./stream-lookups";

const LOSS_RECORD_WRITES = 10;

export const LOSS_RETRY_DELAY_MS = 20;

const NO_RECORD: GapRecord = {
	totals: {},
	parked: {},
	intent: undefined,
	topicSweptAtMs: undefined,
};

export interface StoredGapRecord {
	readonly sequence: number;
	readonly record: GapRecord;
	readonly writtenAtMs: number;
}

export class GapRecordStore {
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly instance: Pick<FlumeInstance, "clock" | "random">,
	) {}

	async read(topic: Topic): Promise<StoredGapRecord> {
		const stored = await this.maybeLatest(gapRecordSubject(topic));
		if (stored === undefined) {
			return { sequence: 0, record: NO_RECORD, writtenAtMs: 0 };
		}

		return {
			sequence: stored.seq,
			record: gapRecordOf(stored),
			writtenAtMs: stored.time.getTime(),
		};
	}

	async write(
		topic: Topic,
		{ sequence, record }: StoredGapRecord,
		written: GapRecord,
	): Promise<number> {
		const published = await this.session().client.publish(
			gapRecordSubject(topic),
			JSON.stringify({ ...record, ...written }),
			{ expect: { lastSubjectSequence: sequence } },
		);

		return published.seq;
	}

	async lost(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<void> {
		const { clock, random } = this.instance;

		for (let write = 1; ; write += 1) {
			if (await this.addLoss(subscription, resource)) return;

			if (write === LOSS_RECORD_WRITES) {
				throw new LossRecordContendedError(
					lossRecordSubject(subscription.topic),
				);
			}

			await pause(jittered(LOSS_RETRY_DELAY_MS, random), {
				clock,
				signals: [],
			});
		}
	}

	async gaps(topic: Topic): Promise<readonly SubscriptionGaps[]> {
		const stored = await this.read(topic);
		const losses = await this.maybeLatest(lossRecordSubject(topic));

		return subscriptionGaps(
			topic,
			stored.record,
			losses === undefined ? {} : lossRecordOf(losses),
		);
	}

	private async addLoss(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<boolean> {
		const subject = lossRecordSubject(subscription.topic);
		const consumer = consumerName(subscription);
		const stored = await this.maybeLatest(subject);
		const record = stored === undefined ? {} : lossRecordOf(stored);
		const next = lossesWith(lossesOf(record, consumer), resource);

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

	private async maybeLatest(subject: string): Promise<StoredMsg | undefined> {
		const { manager, state } = this.session();
		if (!state.connected) throw new TopologyReadRefusedError("disconnected");

		return maybeLastOnSubject(manager, { stream: TOPOLOGY_STREAM, subject });
	}
}

function lossesWith(losses: Losses, resource: LostResource): Losses {
	return resource === "parking"
		? { ...losses, parkedUnknown: losses.parkedUnknown + 1 }
		: { ...losses, unknown: losses.unknown + 1 };
}
