interface Share {
	readonly upTo: number;
	readonly value: number;
}

const PAYLOAD_BYTES: readonly Share[] = [
	{ upTo: 90, value: 512 },
	{ upTo: 99, value: 4 * 1024 },
	{ upTo: 100, value: 59 * 1024 },
];
const HANDLER_MS: readonly Share[] = [
	{ upTo: 90, value: 5 },
	{ upTo: 99, value: 20 },
	{ upTo: 100, value: 100 },
];

/** Spreads each hundred events' rare sizes and durations over the hundred. */
const STRIDE = 37;

export function payloadOf(index: number): string {
	return "x".repeat(shareOf(PAYLOAD_BYTES, index));
}

export function handlerMsOf(index: number): number {
	return shareOf(HANDLER_MS, index + 50);
}

function shareOf(shares: readonly Share[], index: number): number {
	const place = (index * STRIDE) % 100;

	return shares.find(({ upTo }) => place < upTo)?.value ?? 0;
}
