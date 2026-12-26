import { EventEmitter2 } from "@nestjs/event-emitter";
import { RedisClientOptions } from "redis";

import { ReceivableEvent, SendableEvent } from "../src";

export type FakeSettings = ReturnType<typeof fakeSettings>;

export function fakeSettings({
	name,
	send,
	receive,
	eventEmitter,
	reconnectStrategy,
}: {
	name: string;
	send: string;
	receive: string;
	eventEmitter: EventEmitter2;
	reconnectStrategy: (retries: number) => number;
}) {
	const redis: RedisClientOptions = {
		name,
		url: process.env.WORKSPACE_TEST_BROKER_URLS,
		socket: { reconnectStrategy },
	};
	const sendEvents: SendableEvent[] = [
		{ name: send, serialize: (event) => String(event) },
	];
	const receiveEvents: ReceivableEvent[] = [
		{ name: receive, deserialize: (event) => event },
	];

	return {
		eventEmitter,
		redis,
		stream: {
			group: `fake-app-${name}`,
			consumer: `fake-app-consumer-${name}`,
			readTimeout: 100,
			maxLen: 1,
			deadMaxLen: 1,
		},
		reclaim: {
			interval: 60_000,
			count: 10,
			throughputThreshold: 10,
			minIdleTime: 0,
			maxDeliveries: 10,
		},
		sendEvents,
		receiveEvents,
	};
}
