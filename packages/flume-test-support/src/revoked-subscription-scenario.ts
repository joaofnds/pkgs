import {
	BrokerFactory,
	ConsumerState,
	JsonCodec,
	SystemClock,
	SystemRandom,
} from "@joaofnds/flume";
import {
	DeliveryLedger,
	LedgerCounts,
	LedgerInstance,
} from "./delivery-ledger";
import { MemoryEffectJournal } from "./effect-journal";
import { LedgerDestination } from "./ledger-destination";
import { ledgerKeyOf } from "./ledger-key";
import { pollUntil } from "./poll-until";
import { runThenCleanUp } from "./run-then-clean-up";
import { StoredEvents } from "./stored-events";

export interface RevokedSubscriptionControls {
	/** The topic of the subscription whose rights the revoke takes away, and the topic of the one that keeps them. */
	readonly topics: { readonly revoked: string; readonly kept: string };
	/** How long each step may take. */
	readonly settleWithinMs: number;
	readonly storedEvents: StoredEvents;
	readonly broker: BrokerFactory;
	/** Takes away the running instance's rights to the revoked topic's resources, and leaves its rights to the kept topic's. */
	revoke(): Promise<void>;
}

export interface RevokedSubscriptionEvidence {
	readonly revoked: {
		/** How the revoked subscription ended. */
		readonly state: ConsumerState;
		/** An event it took before the revoke. */
		readonly before: LedgerCounts;
	};
	readonly kept: {
		/** The kept subscription's state once it took the event emitted after the revoke. */
		readonly state: ConsumerState;
		readonly before: LedgerCounts;
		/** An event emitted once the revoked subscription ended. */
		readonly after: LedgerCounts;
	};
}

const BEFORE = "before";
const AFTER = "after";
const SUBSCRIPTION = "receipt";
const QUIET_MS = 1_000;

/** Runs one instance with a subscription on each of two topics, revokes its rights to one topic's resources, and requires that subscription to end with the cause while the other keeps taking events. */
export async function revokedSubscriptionScenario(
	controls: RevokedSubscriptionControls,
): Promise<RevokedSubscriptionEvidence> {
	return new RevokedSubscriptionRun(controls).result();
}

interface Subscribed {
	readonly topic: string;
	readonly destination: LedgerDestination;
	readonly journal: MemoryEffectJournal;
}

class RevokedSubscriptionRun {
	private readonly ledger: DeliveryLedger;
	private app?: LedgerInstance;

	constructor(private readonly controls: RevokedSubscriptionControls) {
		this.ledger = new DeliveryLedger({
			clock: new SystemClock(),
			random: new SystemRandom(),
			storedEvents: controls.storedEvents,
		});
	}

	result(): Promise<RevokedSubscriptionEvidence> {
		return runThenCleanUp(
			() => this.run(),
			[async () => this.app?.flume.stop()],
		);
	}

	private async run(): Promise<RevokedSubscriptionEvidence> {
		const { topics, settleWithinMs } = this.controls;
		const app = this.ledger.instance({
			namespace: "revoked-subscription",
			broker: this.controls.broker,
			codec: new JsonCodec(),
		});
		const revoked = this.subscribe(app, topics.revoked);
		const kept = this.subscribe(app, topics.kept);
		await app.flume.start();
		this.app = app;
		await this.taken(app, revoked, BEFORE);
		await this.taken(app, kept, BEFORE);

		await this.controls.revoke();
		await pollUntil(
			"the revoked subscription ends",
			() => this.stateOf(app, revoked).status === "terminal",
			settleWithinMs,
		);
		await this.taken(app, kept, AFTER);
		await this.ledger.verify({ within: settleWithinMs, quietFor: QUIET_MS });

		return {
			revoked: {
				state: this.stateOf(app, revoked),
				before: this.ledger.counts(revoked.destination, BEFORE),
			},
			kept: {
				state: this.stateOf(app, kept),
				before: this.ledger.counts(kept.destination, BEFORE),
				after: this.ledger.counts(kept.destination, AFTER),
			},
		};
	}

	private async taken(
		app: LedgerInstance,
		subscribed: Subscribed,
		key: string,
	): Promise<void> {
		await app.emit({ topic: subscribed.topic, key });
		await pollUntil(
			`${subscribed.topic} takes the ${key} event to its effect`,
			() => subscribed.journal.records(key).length > 0,
			this.controls.settleWithinMs,
		);
	}

	private stateOf(app: LedgerInstance, { topic }: Subscribed): ConsumerState {
		const found = app.flume
			.status()
			.subscriptions.find(
				(subscription) =>
					subscription.topic.name === topic &&
					subscription.name === SUBSCRIPTION,
			);
		if (!found) throw new Error(`no subscription on ${topic}`);
		return found.state;
	}

	private subscribe(app: LedgerInstance, topic: string): Subscribed {
		const journal = new MemoryEffectJournal();
		app.flume.topic(topic);
		const destination: LedgerDestination = app.subscribe(
			{ topic, name: SUBSCRIPTION },
			{
				handler: {
					handle: async (event) => {
						const key = ledgerKeyOf(event.payload);
						journal.commit(key);
						for (const recordId of journal.records(key))
							this.ledger.observe({
								destination,
								key,
								kind: "effect",
								recordId,
							});
					},
				},
			},
		);
		return { topic, destination, journal };
	}
}
