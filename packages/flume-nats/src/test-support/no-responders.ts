import { NoRespondersError, RequestError } from "@nats-io/transport-node";

export function noResponders(subject: string): RequestError {
	const cause = new NoRespondersError(subject);
	return new RequestError(cause.message, { cause });
}

export function asJetStreamOff(cause: RequestError): Error {
	return new Error("jetstream is not enabled", { cause });
}
