import { DeadLetter } from "../domain/dead-letter";
import { Flume, Retention } from "../index";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { Deployment } from "./deployment";
import { ordersSubscription } from "./orders-subscription";

export class AgedOrders {
	static readonly RETENTION = Retention.untilAcknowledged({ maxAgeMs: 60_000 });
	readonly serverClock: FakeClock;
	readonly handler = new RecordingHandler();
	readonly deployment: Deployment;
	readonly flume: Flume;
	readonly broker: FakeBroker;

	constructor(clock: FakeClock) {
		this.serverClock = new FakeClock(clock.now());

		const server = new FakeServer({ clock: this.serverClock });

		this.deployment = new Deployment(server);
		this.flume = this.deployment.instance({
			clock,
			random: new FakeRandom(0),
		});
		this.broker = server.broker(this.flume.instanceId);
		this.handler.shouldFail = true;
		this.flume.on({ topic: "orders", subscription: "charge" }, this.handler, {
			leaseMs: 5_000,
		});
	}

	async declareAndStart(): Promise<void> {
		this.flume.topic("orders", { retention: AgedOrders.RETENTION });
		await this.flume.start();
	}

	async emitAndFail(): Promise<void> {
		await this.flume.emit("orders", "one");
		await this.broker.idle();
	}

	parkedCauses(): unknown[] {
		return this.broker
			.publishedTo(ordersSubscription("charge").parkingAddress())
			.map((record) => DeadLetter.parse(record.body).details.source);
	}
}
