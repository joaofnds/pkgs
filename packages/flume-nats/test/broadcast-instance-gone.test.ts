import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	EventHandler,
	Flume,
	Retention,
	RetryPolicy,
	Subscription,
	SystemClock,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import {
	FakeProbe,
	MIN_LEASE_MS,
	RecordingHandler,
} from "@joaofnds/flume/testing";
import { HeldHandler, pollUntil } from "@joaofnds/flume-test-support";
import {
	JetStreamManager,
	JsMsg,
	jetstream,
	jetstreamManager,
} from "@nats-io/jetstream";
import { connect, NatsConnection } from "@nats-io/transport-node";
import { natsBroker } from "../src/index";
import { instancePositionName, topicStreamName } from "../src/nats-names";
import { NatsTopologyStore } from "../src/nats-topology-store";
import { brokerUrl } from "./broker-url";
import { asUser } from "./support/as-user";
import { uniqueTestTopic } from "./support/unique-test-topic";

/** A topic age of a minute sweeps it every 6 s at most, and the shortest lease puts the broadcast threshold at 15 s. */
const AGE_MS = 60_000;
const THRESHOLD_MS = 3 * MIN_LEASE_MS;
/** The held delivery's ack wait, then the threshold, then the server's check, which ran within 12 s of the threshold in probes. */
const REMOVED_WITHIN_MS = MIN_LEASE_MS + THRESHOLD_MS + 20_000;
const GONE_INSTANCE = "00000000deadbeef";
const IDLE_INSTANCE = "00000000ceadbeef";

const systemClock = new SystemClock();
const random = new SystemRandom();

describe.concurrent(
	"NatsBroker when a broadcast instance is gone without stopping",
	() => {
		let inspector: NatsConnection;
		let manager: JetStreamManager;

		beforeAll(async () => {
			inspector = await connect({ servers: brokerUrl() });
			manager = await jetstreamManager(inspector);
		});

		afterAll(() => inspector.close());

		function billingInstance(probe = new FakeProbe()): Flume {
			return new Flume({
				namespace: "billing",
				broker: natsBroker({
					servers: [brokerUrl()],
					replicas: 1,
					authenticator: asUser("billing"),
				}),
				probe,
			});
		}

		function refreshingCache({
			topic,
			handler = new RecordingHandler(),
			probe,
			slots,
			retention = Retention.window({ maxAgeMs: AGE_MS }),
		}: {
			readonly topic: Topic;
			readonly handler?: EventHandler;
			readonly probe?: FakeProbe;
			readonly slots?: number;
			readonly retention?: Retention;
		}): Flume {
			const flume = billingInstance(probe);

			flume.topic(topic.name, { retention });
			flume.on(topic.name, "refresh-cache", handler, {
				delivery: DeliveryMode.Broadcast,
				leaseMs: MIN_LEASE_MS,
				slots,
			});

			return flume;
		}

		/** The consumer a broadcast instance left behind, created as that instance created it. */
		async function leftBehind(
			topic: Topic,
			instanceId: string,
		): Promise<string> {
			const session = {
				connection: inspector,
				manager,
				client: jetstream(inspector),
				state: { connected: true },
			};
			const subscription = new Subscription({
				topic,
				namespace: "billing",
				name: "refresh-cache",
				handler: new RecordingHandler(),
				retry: new RetryPolicy({ maxAttempts: 3 }),
				delivery: DeliveryMode.Broadcast,
				leaseMs: MIN_LEASE_MS,
			});

			await new NatsTopologyStore({
				session: () => session,
				replicas: 1,
				instance: { id: instanceId, clock: systemClock, random },
			}).createPosition(subscription, "new");

			return instancePositionName({ subscription, instanceId });
		}

		async function heldBy(
			topic: Topic,
			consumer: string,
		): Promise<JsMsg | null> {
			const client = jetstream(inspector);
			const gone = await client.consumers.get(topicStreamName(topic), consumer);

			return gone.next({ expires: 5_000 });
		}

		async function consumerNames(topic: Topic): Promise<string[]> {
			const names: string[] = [];

			for await (const { name } of manager.consumers.list(
				topicStreamName(topic),
			))
				names.push(name);

			return names.sort();
		}

		function consumerOf(flume: Flume): string {
			return `billing__refresh-cache__b__${flume.instanceId}`;
		}

		it("leaves the server to remove the consumer of a gone instance once the threshold passes, after the ack wait of a delivery it held, and keeps the consumers of live quiet instances", async () => {
			await using running = new AsyncDisposableStack();
			const { topic } = uniqueTestTopic();
			const probes = [new FakeProbe(), new FakeProbe()];
			const live = probes.map((probe) =>
				running.adopt(refreshingCache({ topic, probe }), (flume) =>
					flume.stop(),
				),
			);
			await Promise.all(live.map((flume) => flume.start()));
			const holding = await leftBehind(topic, GONE_INSTANCE);
			const holdingNothing = await leftBehind(topic, IDLE_INSTANCE);
			await live[0].emit(topic.name, "refresh");
			const held = await heldBy(topic, holding);
			const gone = systemClock.monotonicNow();

			await pollUntil(
				"the consumers of the gone instances are deleted",
				async () => {
					const names = await consumerNames(topic);
					return !names.includes(holding) && !names.includes(holdingNothing);
				},
				REMOVED_WITHIN_MS,
				systemClock,
			);

			expect({
				held: held !== null,
				waitedAThreshold: systemClock.monotonicNow() - gone >= THRESHOLD_MS,
				consumers: await consumerNames(topic),
				liveGaps: probes.flatMap((probe) => probe.gapCalls),
			}).toEqual({
				held: true,
				waitedAThreshold: true,
				consumers: live.map(consumerOf).sort(),
				liveGaps: [],
			});
		}, 90_000);

		it("deletes the consumer of every instance of a retired broadcast subscription, a gone instance's included", async () => {
			await using running = new AsyncDisposableStack();
			const { topic } = uniqueTestTopic();
			const live = running.adopt(refreshingCache({ topic }), (flume) =>
				flume.stop(),
			);
			await live.start();
			await leftBehind(topic, GONE_INSTANCE);
			const retiring = running.adopt(billingInstance(), (flume) =>
				flume.stop(),
			);

			await retiring.retire([
				{ topic: topic.name, subscription: "refresh-cache" },
			]);

			expect(await consumerNames(topic)).toEqual([]);
		});

		it("keeps the consumer of a live instance whose one slot stays busy until the gone instance's is deleted, and it delivers again once the slot frees", async () => {
			await using running = new AsyncDisposableStack();
			const { topic } = uniqueTestTopic();
			const stream = topicStreamName(topic);
			const handler = new HeldHandler();
			const probe = new FakeProbe();
			const busy = running.adopt(
				refreshingCache({
					topic,
					handler,
					probe,
					slots: 1,
					retention: Retention.DEFAULT,
				}),
				(flume) => flume.stop(),
			);
			await busy.start();
			const { created } = await manager.consumers.info(
				stream,
				consumerOf(busy),
			);
			const gone = await leftBehind(topic, GONE_INSTANCE);
			await busy.emit(topic.name, "refresh");
			await pollUntil(
				"the slot is held",
				() => handler.running === 1,
				5_000,
				systemClock,
			);
			await heldBy(topic, gone);

			await pollUntil(
				"the consumer of the gone instance is deleted",
				async () => !(await consumerNames(topic)).includes(gone),
				REMOVED_WITHIN_MS,
				systemClock,
			);
			const kept = await manager.consumers.info(stream, consumerOf(busy));
			handler.release();
			await busy.emit(topic.name, "refresh again");

			await pollUntil(
				"the next message is delivered",
				() => handler.running === 2,
				10_000,
				systemClock,
			);

			expect({ created: kept.created, gaps: probe.gapCalls }).toEqual({
				created,
				gaps: [],
			});
		}, 90_000);
	},
);
