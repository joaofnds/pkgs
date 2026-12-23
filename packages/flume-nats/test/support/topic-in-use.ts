import {
	DeliveryMode,
	Flume,
	RedriveResult,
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
import { pollUntil } from "@joaofnds/flume-test-support";
import { MAX_PULL_EXPIRY_MS } from "../../src/nats-consumer";
import { gapRecordSubject, topicStreamName } from "../../src/nats-names";
import { JetStreamInspector } from "./jetstream-inspector";
import { OpenedFlumes } from "./opened-flumes";
import { ParkingHandler } from "./parking-handler";
import { RecordStream } from "./record-stream";
import { SweptTopic } from "./swept-topic";
import { TestTopic } from "./test-topic";

const MAX_AGE_MS = 60_000;
/** The delay of each sweep under `FakeRandom(0)`: the shortest share of the period, 80%, where the period is a tenth of the age. */
const ONE_PERIOD_MS = 0.8 * (MAX_AGE_MS / 10);
/** As long as the MaxAge `ageOut` sets, which may not undercut it. */
const DEDUPLICATION_WINDOW_MS = 1_000;
const SETTLES_WITHIN_MS = 5_000;
const REDRIVEN_WITHIN_MS = MAX_PULL_EXPIRY_MS + SETTLES_WITHIN_MS;
const RETENTION = Retention.window({ maxAgeMs: MAX_AGE_MS });

const systemClock = new SystemClock();

export interface TopicUse {
	readonly gapRecorded: boolean;
	readonly storedOfTwoEmits: number;
	readonly redriven: RedriveResult;
	readonly timesParked: number;
}

/** Uses a topic every way that leaves something on the server: a sweep that counts a gap, a repeated emit, a park, a redrive and a second park. */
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

	async use(): Promise<TopicUse> {
		await using flumes = new OpenedFlumes();
		const probe = new FakeProbe();
		const flume = this.registered(flumes, probe);

		await flume.declare();
		const gapRecorded = await this.sweptWithAGap(flumes);

		await flume.start();
		const storedOfTwoEmits = await this.emittedTwice(flume);

		await parkedTimes(1, probe, SETTLES_WITHIN_MS);
		const redriven = await flume.redrive(
			{ topic: this.topic.name, subscription: "charge" },
			{
				limit: 10,
			},
		);

		await parkedTimes(2, probe, REDRIVEN_WITHIN_MS);

		return {
			gapRecorded,
			storedOfTwoEmits,
			redriven,
			timesParked: probe.parkedCalls.length,
		};
	}

	private registered(flumes: OpenedFlumes, probe: FakeProbe): Flume {
		const flume = open(flumes, probe, new FakeClock());

		flume.topic(this.topic.name, {
			retention: RETENTION,
			deduplicationWindowMs: DEDUPLICATION_WINDOW_MS,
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

	private async sweptWithAGap(flumes: OpenedFlumes): Promise<boolean> {
		const messages = new SweptTopic(this.inspector, this.topic);
		const clock = new FakeClock();
		const probe = new FakeProbe();
		const sweeping = open(flumes, probe, clock);

		await messages.publish(1);
		await messages.publish(2);
		await messages.ageOut();
		sweeping.topic(this.topic.name, { retention: RETENTION });
		await sweeping.start();

		clock.advance(ONE_PERIOD_MS);
		await pollUntil(
			"the sweep counts the messages the MaxAge removed as a gap",
			() => probe.gapCalls.length > 0,
			SETTLES_WITHIN_MS,
			systemClock,
		);
		const record = new RecordStream(this.inspector.manager);
		const subjects = await record.subjectsOf(this.token);

		return subjects.includes(gapRecordSubject(this.topic));
	}

	private async emittedTwice(flume: Flume): Promise<number> {
		await flume.emit(this.topic.name, { order: 1 }, { id: "order-1" });
		await flume.emit(this.topic.name, { order: 1 }, { id: "order-1" });
		const { state } = await this.inspector.manager.streams.info(
			topicStreamName(this.topic),
		);

		return state.messages;
	}
}

function open(flumes: OpenedFlumes, probe: FakeProbe, clock: FakeClock): Flume {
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
