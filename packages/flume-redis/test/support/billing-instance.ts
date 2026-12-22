import { Flume } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { redisBroker } from "../../src/index";
import { RecordingBrokerProbe } from "../../src/test-support/recording-broker-probe";

/** An instance on `topic` that reaches its server through `url`, not started yet. */
export function billingInstance(props: {
	readonly topic: string;
	readonly url: string;
	readonly probe: FakeProbe;
}): Flume {
	const flume = new Flume({
		namespace: "billing",
		broker: redisBroker({ url: props.url, probe: new RecordingBrokerProbe() }),
		probe: props.probe,
	});
	flume.topic(props.topic);
	return flume;
}
