import { Broker } from "@joaofnds/flume";
import { FakeBroker } from "@joaofnds/flume/testing";

export type SetUp = (broker: FakeBroker) => Broker;
