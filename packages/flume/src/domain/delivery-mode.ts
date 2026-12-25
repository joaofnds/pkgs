export const DeliveryMode = {
	/** Each event goes to one instance of the service. */
	Competing: "competing",
	/**
	 * Each running instance gets every event. One that would be parked is dropped
	 * instead.
	 */
	Broadcast: "broadcast",
} as const;

export type DeliveryMode = (typeof DeliveryMode)[keyof typeof DeliveryMode];

export function isDeliveryMode(value: unknown): value is DeliveryMode {
	return value === DeliveryMode.Competing || value === DeliveryMode.Broadcast;
}
