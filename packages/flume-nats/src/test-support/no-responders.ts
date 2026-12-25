import { jserrors } from "@nats-io/jetstream/internal";
import { NoRespondersError, RequestError } from "@nats-io/transport-node";

export function noResponders(subject: string): RequestError {
	const cause = new NoRespondersError(subject);
	return new RequestError(cause.message, { cause });
}

export function asJetStreamOff(cause: RequestError): Error {
	return new jserrors.JetStreamNotEnabled("jetstream is not enabled", {
		cause,
	});
}
