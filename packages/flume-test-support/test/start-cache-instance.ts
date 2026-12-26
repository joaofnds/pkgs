import {
	BrokerFactory,
	DeliveryMode,
	JsonCodec,
	Retention,
} from "@joaofnds/flume";

import { DeliveryLedger } from "../src/delivery-ledger";
import { LedgerDestination } from "../src/ledger-destination";
import { LedgerInstance } from "../src/ledger-instance";

const TOPIC = "orders";
export const CACHE_TOPIC_AGE_MS = 60_000;

export interface CacheInstance {
	readonly app: LedgerInstance;
	readonly destination: LedgerDestination;
}

export async function startCacheInstance(
	ledger: DeliveryLedger,
	broker: BrokerFactory,
): Promise<CacheInstance> {
	const app = ledger.instance({
		namespace: "ns",
		broker,
		codec: new JsonCodec(),
	});

	app.flume.topic(TOPIC, {
		retention: Retention.window({ maxAgeMs: CACHE_TOPIC_AGE_MS }),
	});

	const destination = app.subscribe(
		{ topic: TOPIC, name: "cache" },
		{ delivery: DeliveryMode.Broadcast },
	);

	await app.flume.start();

	return { app, destination };
}
