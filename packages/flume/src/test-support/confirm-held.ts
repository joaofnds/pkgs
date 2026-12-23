import { FakeBroker } from "../testing/fake-broker";

export function confirmHeld(broker: FakeBroker): void {
	for (const held of broker.heldPublishes) held.confirm();
}
