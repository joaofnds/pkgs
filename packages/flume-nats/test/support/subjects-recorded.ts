import { NatsConnection } from "@nats-io/transport-node";

export function subjectsRecorded(
	connection: Pick<NatsConnection, "request">,
	subjects: string[],
): Pick<NatsConnection, "request"> {
	return {
		request: (subject, payload, options) => {
			subjects.push(subject);
			return connection.request(subject, payload, options);
		},
	};
}
