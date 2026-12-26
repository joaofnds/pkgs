import { ApiError, ConsumerInfo, JetStreamApiError } from "@nats-io/jetstream";
import { NatsConnection } from "@nats-io/transport-node";

import { ConsumerListIncompleteError } from "./consumer-list-incomplete-error";

/** At 4 s or less, a list that lacks a slow server's consumers goes unanswered, since the server waits that long for them. */
const LIST_TIMEOUT_MS = 10_000;

interface ConsumerPage {
	readonly total: number;
	readonly consumers?: readonly ConsumerInfo[] | null;
	readonly missing?: readonly string[];
	readonly error?: ApiError;
}

export async function listedConsumers(
	connection: Pick<NatsConnection, "request">,
	stream: string,
): Promise<readonly ConsumerInfo[]> {
	const listed: ConsumerInfo[] = [];
	for (;;) {
		const last = listed.pop();
		const { total, consumers } = await page(connection, stream, listed.length);
		if (last !== undefined && consumers[0]?.name !== last.name) {
			throw new ConsumerListIncompleteError(stream, []);
		}

		listed.push(...consumers);

		if (listed.length >= total) return listed;

		if (consumers.length < 2) throw new ConsumerListIncompleteError(stream, []);
	}
}

async function page(
	connection: Pick<NatsConnection, "request">,
	stream: string,
	offset: number,
): Promise<{
	readonly total: number;
	readonly consumers: readonly ConsumerInfo[];
}> {
	const reply = await connection.request(
		`$JS.API.CONSUMER.LIST.${stream}`,
		JSON.stringify({ offset }),
		{ timeout: LIST_TIMEOUT_MS },
	);
	const { total, consumers, missing, error } = reply.json<ConsumerPage>();
	if (error) throw new JetStreamApiError(error);

	if (missing && missing.length > 0) {
		throw new ConsumerListIncompleteError(stream, missing);
	}

	return { total, consumers: consumers ?? [] };
}
