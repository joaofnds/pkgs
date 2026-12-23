import { FlumeOptions } from "../application/flume-options";
import { Flume } from "../index";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";
import { ordersWith } from "./orders-with";

export function chargingAndRefunding(
	server: FakeServer,
	clock: FakeClock,
	options: Partial<FlumeOptions> = {},
): Flume {
	const instance = new Flume({
		namespace: "billing",
		broker: server.connect,
		clock,
		probe: new FakeProbe(),
		...options,
	});

	ordersWith(["charge", "refund"])(instance);

	return instance;
}
