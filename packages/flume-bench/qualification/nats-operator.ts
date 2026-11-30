import type { NatsConsumerReceipt } from "@joaofnds/flume-nats";
import type { NatsSettlementEvidence } from "@joaofnds/flume-nats/operator";
import {
	type JetStreamClient,
	type JetStreamManager,
	jetstream,
	jetstreamManager,
} from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { eventually, type LocalBrokerLab } from "./local-broker-lab";

export interface NatsOperator {
	readonly credentials: {
		readonly servers: string[];
		readonly user: string;
		readonly pass: string;
	};
	readonly jsm: JetStreamManager;
	readonly js: JetStreamClient;
}

export async function natsOperator(
	lab: LocalBrokerLab,
	cleanup: AsyncDisposableStack,
): Promise<NatsOperator> {
	const servers = await Promise.all(
		["nats-a", "nats-b", "nats-c"].map((node) =>
			lab.compose("port", node, "4222"),
		),
	);
	const credentials = { servers, user: "operator", pass: lab.password };

	const nc = await connect({
		...credentials,
		ignoreClusterUpdates: true,
		timeout: 2000,
	});
	cleanup.defer(() => nc.close());
	const jsm = await eventually(() => jetstreamManager(nc, { timeout: 2000 }));

	return { credentials, jsm, js: jetstream(nc) };
}

export function membershipOf(consumer: NatsConsumerReceipt) {
	return JSON.stringify([
		consumer.stream.created,
		consumer.created,
		consumer.operationId,
	]);
}

export function effectEvidence(
	settled: (membership: string, sequence: number) => boolean,
): NatsSettlementEvidence {
	return {
		async confirmedThrough({ consumer, firstSequence, lastSequence }) {
			const membership = membershipOf(consumer);
			for (let sequence = firstSequence; sequence <= lastSequence; sequence++)
				if (!settled(membership, sequence)) return sequence - 1;

			return lastSequence;
		},
	};
}
