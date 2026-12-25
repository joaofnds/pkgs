import {
	Clock,
	DeliveryMode,
	Flume,
	Retention,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import {
	FakeClock,
	FakeProbe,
	FakeRandom,
	RecordingHandler,
} from "@joaofnds/flume/testing";
import {
	ParkingHandler,
	pollUntil,
	shortestSweepDelayMs,
} from "@joaofnds/flume-test-support";
import { gapRecordSubject } from "../../src/nats-names";
import { MAX_PULL_EXPIRY_MS } from "../../src/pull-expiry";
import { JetStreamInspector } from "./jetstream-inspector";
import { OpenedFlumes } from "./opened-flumes";
import { RecordStream } from "./record-stream";
import { AGED_OUT_AFTER_MS, SweptTopic } from "./swept-topic";
import { TestTopic } from "./test-topic";

const MAX_AGE_MS = 60_000;
const SETTLES_WITHIN_MS = 5_000;
const REDRIVEN_WITHIN_MS = MAX_PULL_EXPIRY_MS + SETTLES_WITHIN_MS;
const RETENTION = Retention.window({ maxAgeMs: MAX_AGE_MS });

const systemClock = new SystemClock();

export class TopicInUse {
	private readonly topic: Topic;
	private readonly token: string;

	constructor(
		private readonly inspector: JetStreamInspector,
		{ topic, token }: TestTopic,
	) {
		this.topic = topic;
		this.token = token;
	}

	async use(): Promise<void> {
		await using flumes = new OpenedFlumes();
		const probe = new FakeProbe();
		const flume = this.registered(flumes, probe);

		await flume.declare();

		await this.sweepWithAGap(flumes);
		await flume.start();
		await this.emitTwice(flume);
		await parkedTimes(1, probe, SETTLES_WITHIN_MS);
		await flume.redrive(
			{ topic: this.topic.name, subscription: "charge" },
			{ limit: 10 },
		);
		await parkedTimes(2, probe, REDRIVEN_WITHIN_MS);
	}

	private registered(flumes: OpenedFlumes, probe: FakeProbe): Flume {
		const flume = open(flumes, probe, systemClock);

		flume.topic(this.topic.name, {
			retention: RETENTION,
			deduplicationWindowMs: AGED_OUT_AFTER_MS,
		});
		flume.on(
			{ topic: this.topic.name, subscription: "charge" },
			new ParkingHandler(),
			{
				from: "retained",
			},
		);
		flume.on(
			{ topic: this.topic.name, subscription: "refresh-cache" },
			new RecordingHandler(),
			{
				delivery: DeliveryMode.Broadcast,
			},
		);

		return flume;
	}

	private async sweepWithAGap(flumes: OpenedFlumes): Promise<void> {
		const messages = new SweptTopic(this.inspector, this.topic);
		const clock = new FakeClock();
		const probe = new FakeProbe();
		const sweeping = open(flumes, probe, clock);

		await messages.publish(1);
		await messages.publish(2);
		await messages.ageOut();
		sweeping.topic(this.topic.name, { retention: RETENTION });
		await sweeping.start();

		clock.advance(shortestSweepDelayMs(MAX_AGE_MS));

		const record = new RecordStream(this.inspector.manager);

		await pollUntil(
			"the sweep records the messages the MaxAge removed as a gap",
			async () => {
				const subjects = await record.subjectsOf(this.token);

				return subjects.includes(gapRecordSubject(this.topic));
			},
			SETTLES_WITHIN_MS,
			systemClock,
		);
	}

	private async emitTwice(flume: Flume): Promise<void> {
		await flume.emit(this.topic.name, { order: 1 }, { id: "order-1" });
		await flume.emit(this.topic.name, { order: 1 }, { id: "order-1" });
	}
}

function open(flumes: OpenedFlumes, probe: FakeProbe, clock: Clock): Flume {
	return flumes.open({
		broker: { deduplication: true },
		probe,
		clock,
		random: new FakeRandom(0),
	});
}

function parkedTimes(
	times: number,
	probe: FakeProbe,
	withinMs: number,
): Promise<void> {
	return pollUntil(
		`the charge parks the event ${times} times`,
		() => probe.parkedCalls.length === times,
		withinMs,
		systemClock,
	);
}
