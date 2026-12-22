import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";
import {
	DeliveryMode,
	EventHandler,
	Flume,
	PermanentFailure,
	Retention,
	SubscriptionHealth,
	SystemClock,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import {
	FakeClock,
	FakeProbe,
	FakeRandom,
	RecordingHandler,
} from "@joaofnds/flume/testing";
import { pollUntil } from "@joaofnds/flume-test-support";
import {
	JetStreamManager,
	jetstream,
	jetstreamManager,
} from "@nats-io/jetstream";
import { connect, NatsConnection, nanos } from "@nats-io/transport-node";
import { natsBroker } from "../src/index";
import { MAX_PULL_EXPIRY_MS } from "../src/nats-consumer";
import {
	gapRecordSubject,
	TOPOLOGY_STREAM,
	topicStreamName,
	topicSubject,
} from "../src/nats-names";
import { brokerUrl } from "./broker-url";

const MAX_AGE_MS = 60_000;
/** The delay of each sweep under `FakeRandom(0)`: the shortest share of the period, 80%, where the period is a tenth of the age. */
const ONE_PERIOD_MS = 0.8 * (MAX_AGE_MS / 10);
/** The age of a MaxAge set outside flume, as long as the topic's deduplication window, which a MaxAge may not undercut. */
const SERVER_MAX_AGE_MS = 1_000;
/** A sweep and a park each settle well within this, as does a MaxAge of `SERVER_MAX_AGE_MS`. */
const SETTLES_WITHIN_MS = 5_000;
/** A consumer pulls its redrive route after its topic pull, which waits up to `MAX_PULL_EXPIRY_MS` when the topic holds nothing new. */
const REDRIVEN_WITHIN_MS = MAX_PULL_EXPIRY_MS + SETTLES_WITHIN_MS;

const systemClock = new SystemClock();
const random = new SystemRandom();

class ParkingHandler implements EventHandler {
	async handle(): Promise<void> {
		throw new PermanentFailure("the order cannot be charged");
	}
}

describe("NatsBroker", () => {
	let inspector: NatsConnection;
	let manager: JetStreamManager;
	const flumes: Flume[] = [];
	/** One source for every instance a test builds, so each draws its own instance id. */
	let randomness: FakeRandom;

	beforeEach(() => {
		randomness = new FakeRandom(0);
	});

	beforeAll(async () => {
		inspector = await connect({ servers: brokerUrl() });
		manager = await jetstreamManager(inspector);
	});

	afterEach(async () => {
		await Promise.all(flumes.splice(0).map((flume) => flume.stop()));
	});

	afterAll(() => inspector.close());

	function instance({
		clock = new FakeClock(),
		probe = new FakeProbe(),
	}: { readonly clock?: FakeClock; readonly probe?: FakeProbe } = {}): Flume {
		const flume = new Flume({
			namespace: "billing",
			broker: natsBroker({
				servers: [brokerUrl()],
				replicas: 1,
				deduplication: true,
			}),
			probe,
			clock,
			random: randomness,
		});
		flumes.push(flume);
		return flume;
	}

	describe("when a topic used every way is retired with its subscriptions", () => {
		const retention = Retention.window({ maxAgeMs: MAX_AGE_MS });
		let topic: Topic;
		let token: string;

		beforeEach(async () => {
			const id = random.id();
			topic = new Topic(`orders.${id}`);
			token = `orders_${id}`;
			await used();
			await retired();
		}, 30_000);

		function currentVersion(probe: FakeProbe): Flume {
			const flume = instance({ probe });
			flume.topic(topic.name, {
				retention,
				deduplicationWindowMs: SERVER_MAX_AGE_MS,
			});
			flume.on(topic.name, "charge", new ParkingHandler(), {
				from: "retained",
			});
			flume.on(topic.name, "refresh-cache", new RecordingHandler(), {
				delivery: DeliveryMode.Broadcast,
			});
			return flume;
		}

		/** Lets a MaxAge set outside flume remove every message of the topic stream, none of which the charge received, and lifts it. */
		async function serverAgedOut(): Promise<void> {
			const js = jetstream(inspector);
			for (const order of [1, 2])
				await js.publish(topicSubject(topic), `${order}`);
			const stream = topicStreamName(topic);
			const config = { subjects: [topicSubject(topic)] };
			await manager.streams.update(stream, {
				...config,
				max_age: nanos(SERVER_MAX_AGE_MS),
			});
			await pollUntil(
				"the MaxAge removes every message",
				async () => (await manager.streams.info(stream)).state.messages === 0,
				SETTLES_WITHIN_MS,
				systemClock,
			);
			await manager.streams.update(stream, { ...config, max_age: 0 });
		}

		async function sweptWithAGap(): Promise<void> {
			await serverAgedOut();
			const clock = new FakeClock();
			const probe = new FakeProbe();
			const sweeping = instance({ clock, probe });
			sweeping.topic(topic.name, { retention });
			await sweeping.start();

			clock.advance(ONE_PERIOD_MS);
			await pollUntil(
				"the sweep counts the messages the MaxAge removed as a gap",
				() => probe.gapCalls.length > 0,
				SETTLES_WITHIN_MS,
				systemClock,
			);
			expect(await recordOf()).toContain(gapRecordSubject(topic));
		}

		async function parkedRedrivenAndParkedAgain(
			current: Flume,
			probe: FakeProbe,
		): Promise<void> {
			await current.emit(topic.name, { order: 1 }, { id: "order-1" });
			await current.emit(topic.name, { order: 1 }, { id: "order-1" });
			const { state } = await manager.streams.info(topicStreamName(topic));
			expect(state.messages).toBe(1);
			await pollUntil(
				"the charge parks the event",
				() => probe.parkedCalls.length === 1,
				SETTLES_WITHIN_MS,
				systemClock,
			);

			expect(
				await current.redrive(topic.name, "charge", { limit: 10 }),
			).toEqual({ moved: 1, skipped: [] });
			await pollUntil(
				"the charge parks the redriven event again",
				() => probe.parkedCalls.length === 2,
				REDRIVEN_WITHIN_MS,
				systemClock,
			);
		}

		async function used(): Promise<void> {
			const probe = new FakeProbe();
			const current = currentVersion(probe);
			await current.declare();
			await sweptWithAGap();
			await current.start();
			await parkedRedrivenAndParkedAgain(current, probe);
			await Promise.all(flumes.splice(0).map((flume) => flume.stop()));
		}

		async function retired(): Promise<void> {
			await instance().retire([
				{ topic: topic.name, subscription: "charge" },
				{ topic: topic.name, subscription: "refresh-cache" },
				{ topic: topic.name },
			]);
		}

		function previousVersion(): {
			readonly flume: Flume;
			readonly subscriptions: readonly SubscriptionHealth[];
		} {
			const flume = instance();
			flume.topic(topic.name, { retention });
			const subscriptions = [
				flume.on(topic.name, "charge", new RecordingHandler()),
				flume.on(topic.name, "refresh-cache", new RecordingHandler(), {
					delivery: DeliveryMode.Broadcast,
				}),
			];
			return { flume, subscriptions };
		}

		async function streamsOf(): Promise<string[]> {
			const names: string[] = [];
			for await (const name of manager.streams.names())
				if (name === `flume__${token}` || name.startsWith(`flume__${token}__`))
					names.push(name);
			return names.sort();
		}

		/** The subjects the record holds for the topic. */
		async function recordOf(): Promise<string[]> {
			const { state } = await manager.streams.info(TOPOLOGY_STREAM, {
				subjects_filter: ">",
			});
			return Object.keys(state.subjects ?? {})
				.filter((subject) => subject.split(".")[2] === token)
				.sort();
		}

		async function stateOf(subject: string): Promise<unknown> {
			const stored = await manager.streams.getMessage(TOPOLOGY_STREAM, {
				last_by_subj: subject,
			});
			if (stored === null) throw new Error(`no record entry on ${subject}`);
			return stored.json<{ state: unknown }>().state;
		}

		function entrySubjects(): string[] {
			return [
				`${TOPOLOGY_STREAM}.sub.${token}.billing.charge`,
				`${TOPOLOGY_STREAM}.sub.${token}.billing.refresh-cache`,
				`${TOPOLOGY_STREAM}.topic.${token}`,
			];
		}

		async function leftBehind() {
			return {
				streams: await streamsOf(),
				record: await recordOf(),
				states: await Promise.all(entrySubjects().map(stateOf)),
			};
		}

		function onlyRetiredEntries() {
			return {
				streams: [],
				record: entrySubjects(),
				states: ["retired", "retired", "retired"],
			};
		}

		it("deletes its topic, redrive and parking streams and keeps only its entries in the record, each retired", async () => {
			expect(await leftBehind()).toEqual(onlyRetiredEntries());
		});

		it("ends each subscription of an instance of the previous version as retired", async () => {
			const previous = previousVersion();

			await previous.flume.start();

			expect(
				await Promise.all(
					previous.subscriptions.map((health) => health.terminal),
				),
			).toMatchObject([
				{ status: "terminal", reason: "retired" },
				{ status: "terminal", reason: "retired" },
			]);
		});

		it("lets an instance of the previous version create nothing", async () => {
			const previous = previousVersion();

			await previous.flume.start();
			await Promise.all(
				previous.subscriptions.map((health) => health.terminal),
			);

			expect(await leftBehind()).toEqual(onlyRetiredEntries());
		});
	});
});
