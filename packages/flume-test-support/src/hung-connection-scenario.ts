import {
	BrokerFactory,
	Clock,
	Event,
	JsonCodec,
	PublishRefusedError,
	PublishRejectedError,
	PublishUnknownError,
	SystemClock,
	SystemRandom,
} from "@joaofnds/flume";
import { DeliveryLedger, LedgerInstance } from "./delivery-ledger";
import { LedgerDestination } from "./ledger-destination";
import { pollUntil } from "./poll-until";
import { StoredEvents } from "./stored-events";

export interface HungConnectionControls {
	readonly topic: string;
	readonly leaseMs: number;
	/** How long a confirmed emit may take to reach its effect. It must exceed the lease, since a delivery in flight at the hang comes again only once its lease ends. */
	readonly deliverWithinMs: number;
	readonly confirmAgainWithinMs: number;
	readonly broker: BrokerFactory;
	readonly storedEvents: StoredEvents;
	/** Where the handler writes its effects. An in-memory journal by default. */
	readonly journal?: EffectJournal;
	/** Cuts the broker's connections so its reconnects reach a peer that never answers, and lets them through again before it resolves. */
	hang(): Promise<void>;
}

/** The records the handler writes, kept apart from it so the run checks what was written rather than what the handler says it did. */
export interface EffectJournal {
	/** Writes the effect for `key` unless one is already written, as an idempotent handler does. */
	commit(key: string): void;
	/** The id of each record written for `key`. */
	records(key: string): readonly string[];
}

export interface HungConnectionEvidence {
	/** Emits started before the hang that the broker confirmed. */
	readonly confirmedBeforeHang: number;
	/** Emits started once the hang began that the broker confirmed. */
	readonly confirmedAfterHang: number;
	/** Effect records the handler wrote, for every emit that reached it. */
	readonly effects: number;
}

const EMIT_INTERVAL_MS = 20;
const QUIET_MS = 1_000;

/** Emits steadily through a broker whose connection hangs, then recovers. Every emit must settle, the broker must confirm emits again within `confirmAgainWithinMs`, and every confirmed emit must take effect once within `deliverWithinMs`. */
export async function hungConnectionScenario(
	controls: HungConnectionControls,
): Promise<HungConnectionEvidence> {
	if (controls.deliverWithinMs <= controls.leaseMs)
		throw new RangeError(
			"the delivery bound must exceed the lease, since a delivery in flight at the hang comes again only once its lease ends",
		);

	const clock = new SystemClock();
	const ledger = new DeliveryLedger({
		clock,
		random: new SystemRandom(),
		storedEvents: controls.storedEvents,
	});
	const app = ledger.instance({
		namespace: "hung-connection",
		broker: controls.broker,
		codec: new JsonCodec(),
	});
	const journal = controls.journal ?? new MemoryEffectJournal();
	app.flume.topic(controls.topic);
	const destination: LedgerDestination = app.subscribe(
		{ topic: controls.topic, name: "receipt" },
		{
			leaseMs: controls.leaseMs,
			handler: {
				handle: async (event) => {
					const key = ledgerKeyOf(event);
					journal.commit(key);
					for (const recordId of journal.records(key))
						ledger.observe({ destination, key, kind: "effect", recordId });
				},
			},
		},
	);

	await app.flume.start();
	const producer = new Producer(app, controls.topic, clock);
	const confirmed = (keys: readonly string[]) =>
		keys.filter(
			(key) => ledger.outcome({ topic: controls.topic, key }) === "confirmed",
		).length;
	const run = async (): Promise<HungConnectionEvidence> => {
		await pollUntil(
			"an emit is confirmed before the hang",
			() => confirmed(producer.keys) > 0,
			controls.confirmAgainWithinMs,
		);
		const hangStart = producer.keys.length;
		await controls.hang();
		await pollUntil(
			"an emit is confirmed after the hang",
			() => confirmed(producer.keys.slice(hangStart)) > 0,
			controls.confirmAgainWithinMs,
		);
		await producer.stop();
		await ledger.verify({
			within: controls.deliverWithinMs,
			quietFor: QUIET_MS,
		});

		return {
			confirmedBeforeHang: confirmed(producer.keys.slice(0, hangStart)),
			confirmedAfterHang: confirmed(producer.keys.slice(hangStart)),
			effects: producer.keys.reduce(
				(effects, key) => effects + journal.records(key).length,
				0,
			),
		};
	};

	const outcome = await settle(run);
	const failures = [
		...(outcome.status === "rejected" ? [outcome.reason] : []),
		...(await producer.stop()),
		...(await failureOf(() => app.flume.stop())),
	];
	if (outcome.status === "fulfilled" && failures.length === 0)
		return outcome.value;

	throw failures.length === 1
		? failures[0]
		: new AggregateError(failures, "the hung-connection run failed");
}

/** One record per key, each with an id of its own. */
class MemoryEffectJournal implements EffectJournal {
	private readonly written = new Map<string, string[]>();
	private writes = 0;

	commit(key: string): void {
		if (this.written.has(key)) return;
		this.writes += 1;
		this.written.set(key, [`effect-${this.writes}`]);
	}

	records(key: string): readonly string[] {
		return this.written.get(key) ?? [];
	}
}

/** Emits a new key every few milliseconds until stopped, and settles every emit it started. */
class Producer {
	readonly keys: string[] = [];
	private readonly emits: Promise<void>[] = [];
	private readonly stopped = Promise.withResolvers<void>();
	private readonly running: Promise<void>;
	private stopping?: Promise<readonly unknown[]>;

	constructor(
		private readonly app: LedgerInstance,
		private readonly topic: string,
		private readonly clock: Clock,
	) {
		this.running = this.produce();
	}

	/** Stops producing, settles every emit, and returns each emit's failure that came from something other than the publish. */
	stop(): Promise<readonly unknown[]> {
		this.stopping ??= this.settle();
		return this.stopping;
	}

	private async settle(): Promise<readonly unknown[]> {
		this.stopped.resolve();
		await this.running;
		return (await Promise.allSettled(this.emits)).flatMap((settled) =>
			settled.status === "rejected" && !isPublishFailure(settled.reason)
				? [settled.reason]
				: [],
		);
	}

	private async produce(): Promise<void> {
		let producing = true;
		void this.stopped.promise.then(() => {
			producing = false;
		});
		while (producing) {
			const key = `e${this.keys.length}`;
			this.keys.push(key);
			this.emits.push(
				this.app.emit({ topic: this.topic, key }, { allowRedelivery: true }),
			);
			const interval = Promise.withResolvers<void>();
			const cancel = this.clock.after(EMIT_INTERVAL_MS, interval.resolve);
			await Promise.race([this.stopped.promise, interval.promise]);
			cancel();
		}
	}
}

async function settle<T>(
	work: () => Promise<T>,
): Promise<PromiseSettledResult<T>> {
	try {
		return { status: "fulfilled", value: await work() };
	} catch (reason) {
		return { status: "rejected", reason };
	}
}

async function failureOf(work: () => Promise<void>): Promise<unknown[]> {
	const settled = await settle(work);
	return settled.status === "rejected" ? [settled.reason] : [];
}

function isPublishFailure(error: unknown): boolean {
	return (
		error instanceof PublishRefusedError ||
		error instanceof PublishRejectedError ||
		error instanceof PublishUnknownError
	);
}

function ledgerKeyOf({ payload }: Event): string {
	if (
		typeof payload === "object" &&
		payload !== null &&
		"ledgerKey" in payload &&
		typeof payload.ledgerKey === "string"
	)
		return payload.ledgerKey;

	throw new Error("the event carries no ledger key");
}
