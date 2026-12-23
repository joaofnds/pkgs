import { Broker, Clock } from "@joaofnds/flume";
import { FakeBroker, FakeServer } from "@joaofnds/flume/testing";

export type Decorate = (healthy: FakeBroker) => Broker;

export interface Mutant {
	readonly decorator: () => Decorate;
	readonly server?: (clock: Clock) => FakeServer;
	readonly failsOn: string;
}
