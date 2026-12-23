import { Flume, SystemClock } from "@joaofnds/flume";
import { FakeClock, FakeProbe } from "@joaofnds/flume/testing";
import {
	emitEachSecond,
	FaultProxy,
	HeldHandler,
	pollUntil,
} from "@joaofnds/flume-test-support";
import { NatsBroker } from "../../src/nats-broker";
import { topicStreamName } from "../../src/nats-names";
import { RecordingBrokerProbe } from "../../src/test-support/recording-broker-probe";
import { brokerUrl } from "../broker-url";
import { JetStreamInspector } from "./jetstream-inspector";
import { OpenedFlumes } from "./opened-flumes";
import { outBytesAcrossOutage } from "./out-bytes-across-outage";
import { RecordedDials } from "./recorded-dials";
import { uniqueTestTopic } from "./unique-test-topic";

const systemClock = new SystemClock();

export interface OutageUnderLoad {
	readonly outcomes: readonly string[];
	readonly storedDuringOutage: number;
	readonly bytesSentDuringOutage: number;
}

export async function outageUnderLoad(
	inspector: JetStreamInspector,
	{ slots, seconds }: { readonly slots: number; readonly seconds: number },
): Promise<OutageUnderLoad> {
	using proxy = await FaultProxy.start(brokerUrl());
	await using flumes = new OpenedFlumes();
	using handler = new HeldHandler();
	const clock = new FakeClock();
	const dials = new RecordedDials();
	const { topic } = uniqueTestTopic();
	const flume = flumes.adopt(
		new Flume({
			namespace: "billing",
			clock,
			broker: (instance) =>
				new NatsBroker(
					instance,
					{
						servers: [proxy.url],
						replicas: 1,
						probe: new RecordingBrokerProbe(),
					},
					dials.dial,
				),
			probe: new FakeProbe(),
		}),
	);

	flume.topic(topic.name);
	flume.on({ topic: topic.name, subscription: "charge" }, handler, { slots });
	await flume.start();
	await Promise.all(
		Array.from({ length: slots }, (_, order) =>
			flume.emit(topic.name, { order }),
		),
	);
	await pollUntil(
		"every slot is held",
		() => handler.running === slots,
		5_000,
		systemClock,
	);

	const outage = outBytesAcrossOutage(dials.connections[0]);

	proxy.refuseNew();
	proxy.sever();

	const bytesAtDisconnect = await outage.disconnected;
	const outcomes = await emitEachSecond({ flume, topic, clock, seconds });

	proxy.acceptNew();

	const bytesAtReconnect = await outage.reconnected;
	const { state } = await inspector.manager.streams.info(
		topicStreamName(topic),
	);

	return {
		outcomes,
		storedDuringOutage: state.messages - slots,
		bytesSentDuringOutage: bytesAtReconnect - bytesAtDisconnect,
	};
}
