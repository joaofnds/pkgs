import { NatsConnection } from "@nats-io/transport-node";

export interface Listening {
	readonly heard: Promise<void>;
}

export async function listeningFor(
	text: string,
	connection: NatsConnection,
): Promise<Listening> {
	const heard = Promise.withResolvers<void>();

	connection.subscribe("_INBOX.>", {
		callback: (_, reply) => {
			if (reply.string().includes(text)) heard.resolve();
		},
	});
	await connection.flush();

	return { heard: heard.promise };
}
