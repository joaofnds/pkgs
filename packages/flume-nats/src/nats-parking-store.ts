import {
	FlumeInstance,
	ParkedEntry,
	ParkingPage,
	ParkingStore,
	RedriveOutcome,
	RedriveRules,
	StoredEntry,
	SubscriptionAddress,
	UnlistedPositionError,
} from "@joaofnds/flume/adapter";
import { StoredMsg } from "@nats-io/jetstream";

import { untilAnswered } from "./jetstream-answers";
import { JetStreamSession } from "./jetstream-session";
import {
	parkingStreamName,
	subscriptionEntrySubject,
	topicEntrySubject,
} from "./nats-names";
import { ParkedMessages, ParkedRange } from "./parked-messages";
import { readStoredEntry } from "./read-stored-entry";
import { RedriveMoves } from "./redrive-moves";
import { StreamPublisher } from "./stream-publisher";
import { topologyRead } from "./topology-refusal";

const SEQUENCE = /^[1-9][0-9]*$/;

export class NatsParkingStore implements ParkingStore {
	private readonly parked: ParkedMessages;
	private readonly moves: RedriveMoves;

	constructor(
		private readonly session: () => JetStreamSession,
		streams: StreamPublisher,
		private readonly instance: Pick<FlumeInstance, "clock" | "random">,
	) {
		this.parked = new ParkedMessages(session, instance);
		this.moves = new RedriveMoves(session, streams);
	}

	async list(
		subscription: SubscriptionAddress,
		page: ParkingPage,
		signal: AbortSignal,
	): Promise<readonly ParkedEntry[]> {
		const messages = await topologyRead(this.session().state, () =>
			this.parked.read(subscription, rangeOf(page), signal),
		);
		return messages.map(parkedEntry);
	}

	async redrive(
		subscription: SubscriptionAddress,
		page: ParkingPage,
		rules: RedriveRules,
		signal: AbortSignal,
	): Promise<RedriveOutcome> {
		return topologyRead(this.session().state, () =>
			this.redriveOnce(subscription, page, rules, signal),
		);
	}

	private async redriveOnce(
		subscription: SubscriptionAddress,
		page: ParkingPage,
		rules: RedriveRules,
		signal: AbortSignal,
	): Promise<RedriveOutcome> {
		const range = rangeOf(page);

		rules.admit({
			topic: await this.entryAt(topicEntrySubject(subscription.topic), signal),
			subscription: await this.entryAt(
				subscriptionEntrySubject(subscription),
				signal,
			),
		});

		const messages = await this.parked.read(subscription, range, signal);
		const skipped: ParkedEntry[] = [];
		let moved = 0;

		for (const message of messages) {
			signal.throwIfAborted();

			const entry = parkedEntry(message);
			const choice = rules.choose(entry);
			if (choice.kind === "skip") {
				skipped.push(entry);
				continue;
			}

			const stored = await this.moves.run({
				subscription,
				envelope: choice.envelope,
				source: {
					stream: parkingStreamName(subscription.topic),
					sequence: message.seq,
					storedAtServerMs: message.time.getTime(),
				},
			});
			if (stored) moved++;
		}

		return { moved, skipped };
	}

	private entryAt(subject: string, signal: AbortSignal): Promise<StoredEntry> {
		const session = this.session();
		const { clock, random } = this.instance;

		return untilAnswered(() => readStoredEntry(session.manager, subject), {
			clock,
			random,
			signal,
		});
	}
}

function parkedEntry({ seq, data }: StoredMsg): ParkedEntry {
	return { kind: "frame", position: String(seq), frame: data };
}

function rangeOf({ after, limit }: ParkingPage): ParkedRange {
	return { from: after === undefined ? 1 : sequenceAfter(after), limit };
}

function sequenceAfter(position: string): number {
	const sequence = Number(position);
	if (!SEQUENCE.test(position) || !Number.isSafeInteger(sequence + 1)) {
		throw new UnlistedPositionError(position);
	}

	return sequence + 1;
}
