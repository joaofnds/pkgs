import { Broker } from "@joaofnds/flume/adapter";
import { FakeBroker } from "@joaofnds/flume/testing";

export type SetUp = (broker: FakeBroker) => Broker;
