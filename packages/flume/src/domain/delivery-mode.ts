export const DeliveryMode = {
	/** Each event goes to one instance of the service. */
	Competing: "competing",
	/**
	 * Each running instance gets every event. One that fails every attempt is
	 * dropped, not parked.
	 */
	Broadcast: "broadcast",
} as const;

export type DeliveryMode = (typeof DeliveryMode)[keyof typeof DeliveryMode];

export function isDeliveryMode(value: unknown): value is DeliveryMode {
	return value === DeliveryMode.Competing || value === DeliveryMode.Broadcast;
}
