const PREFIX = "$JS.ACK.";
const TOKENS_WITHOUT_DOMAIN = 9;
const TOKENS_WITH_DOMAIN = 11;
const WHOLE_NUMBER = /^\d+$/;

export interface AckSubject {
	readonly stream: string;
	readonly consumer: string;
	readonly deliveryCount: number;
	readonly streamSequence: number;
	readonly timestampNanos: bigint;
}

export function maybeAckSubject(subject: string): AckSubject | undefined {
	const fields = maybeFieldsOf(subject);
	if (fields === undefined) return undefined;

	const [
		stream,
		consumer,
		deliveryCount,
		streamSequence,
		_consumerSequence,
		timestampNanos,
	] = fields;
	if (![deliveryCount, streamSequence, timestampNanos].every(isWholeNumber)) {
		return undefined;
	}

	return {
		stream,
		consumer,
		deliveryCount: Number(deliveryCount),
		streamSequence: Number(streamSequence),
		timestampNanos: BigInt(timestampNanos),
	};
}

function isWholeNumber(token: string): boolean {
	return WHOLE_NUMBER.test(token);
}

function maybeFieldsOf(subject: string): readonly string[] | undefined {
	if (!subject.startsWith(PREFIX)) return undefined;

	const tokens = subject.split(".");
	if (tokens.length === TOKENS_WITHOUT_DOMAIN) return tokens.slice(2);

	if (tokens.length >= TOKENS_WITH_DOMAIN) return tokens.slice(4);

	return undefined;
}
