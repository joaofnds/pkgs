import { Flume } from "../application/flume";
import { SubscriptionEndObservation } from "../ports/probe";
import { FakeProbe } from "../testing/fake-probe";

export class StoppingProbe extends FakeProbe {
	private readonly stopping = Promise.withResolvers<void>();
	private instance?: Flume;
	readonly stopped = this.stopping.promise;

	stopWhenEnded(instance: Flume): void {
		this.instance = instance;
	}

	override subscriptionEnded(event: SubscriptionEndObservation): void {
		super.subscriptionEnded(event);
		this.instance?.stop().then(this.stopping.resolve, this.stopping.reject);
	}
}
