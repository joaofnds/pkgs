import { describe, expect, it } from "bun:test";
import {
	DeliveryExecution,
	InvalidDeliveryError,
	Topic,
} from "@joaofnds/flume";
import { JsMsg } from "@nats-io/jetstream";
import { NatsDeliveredMessage, Settlement } from "./nats-delivered-message";

const topic = new Topic("orders");

const settlement: Settlement = {
	park: async () => {},
	ack: async () => true,
	nack: async () => {},
};

const execution: DeliveryExecution = {
	signal: new AbortController().signal,
	now: () => 0,
	assertCanInvoke() {},
	assertCanSettle() {},
};

function delivery(seq: number) {
	return new NatsDeliveredMessage(
		{ seq, data: Uint8Array.of(1), info: { deliveryCount: 1 } } as JsMsg,
		topic,
		undefined,
		settlement,
		execution,
		"test",
	);
}

describe(NatsDeliveredMessage, () => {
	it("identifies a delivery by its stream sequence", () => {
		expect(delivery(1).id).toBe("1");
	});

	it.each([0, -1])("refuses stream sequence %p", (seq) => {
		expect(() => delivery(seq)).toThrow(InvalidDeliveryError);
	});
});
