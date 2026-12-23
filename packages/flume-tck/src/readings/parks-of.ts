import { FakeProbe } from "@joaofnds/flume/testing";

export function parksOf(probe: FakeProbe): [string, number][] {
	return probe.parkedCalls.map(({ cause, msg }) => [cause, msg.deliveryCount]);
}
