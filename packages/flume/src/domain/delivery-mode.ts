export const DeliveryMode = {
	Competing: "competing",
	Broadcast: "broadcast",
} as const;

export type DeliveryMode = (typeof DeliveryMode)[keyof typeof DeliveryMode];

export function isDeliveryMode(value: unknown): value is DeliveryMode {
	return value === DeliveryMode.Competing || value === DeliveryMode.Broadcast;
}
