import { DeliveryObservation, SubscriptionObservation } from "../ports/probe";
import { FakeProbe } from "../testing/fake-probe";

export class MeddlingProbe extends FakeProbe {
	override failed(
		_sub: SubscriptionObservation,
		msg: DeliveryObservation,
	): void {
		Reflect.get(msg, "ack")?.call(msg);
		Reflect.get(msg, "body")?.fill(0);
	}
}
