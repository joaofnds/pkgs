import { DeliveryMode, isDeliveryMode } from "./delivery-mode";
import { EventHandler } from "./event-handler";
import { InvalidDeclarationError } from "./invalid-declaration-error";
import { isIntegerWithin } from "./is-integer-within";
import { validateName } from "./name";
import { RetryPolicy } from "./retry-policy";
import { subscriptionKey } from "./subscription-address";
import { isSubscriptionStart, SubscriptionStart } from "./subscription-start";
import { Topic } from "./topic";

export const MIN_LEASE_MS = 5_000;
export const MAX_LEASE_MS = 300_000;
export const DEFAULT_LEASE_MS = 30_000;
export const DEFAULT_SLOTS = 4;
const MIN_HANDLER_DEADLINE_MS = 1;
const MAX_HANDLER_DEADLINE_MS = 3_600_000;
const DEFAULT_HANDLER_DEADLINE_MS = 300_000;
const MIN_PARKING_AGE_MS = 3_600_000;
const MAX_PARKING_AGE_MS = 365 * 24 * 3_600_000;
export const DEFAULT_PARKING_AGE_MS = 14 * 24 * 3_600_000;

export class Subscription {
	readonly topic: Topic;
	readonly namespace: string;
	readonly name: string;
	readonly handler: EventHandler;
	readonly retry: RetryPolicy;
	readonly delivery: DeliveryMode;
	readonly from: SubscriptionStart;
	readonly leaseMs: number;
	readonly handlerDeadlineMs: number;
	readonly parkingAgeMs: number;
	readonly slots: number;

	constructor(props: {
		readonly topic: Topic;
		readonly namespace: string;
		readonly name: string;
		readonly handler: EventHandler;
		readonly retry: RetryPolicy;
		readonly delivery: DeliveryMode;
		readonly from?: SubscriptionStart;
		readonly slots?: number;
		readonly leaseMs?: number;
		readonly handlerDeadlineMs?: number;
		readonly parkingAgeMs?: number;
	}) {
		validateName(props.name, "subscription");
		validateName(props.namespace, "namespace");

		this.topic = props.topic;
		this.namespace = props.namespace;
		this.name = props.name;
		this.delivery = validDelivery(props.delivery);
		this.from = validStart(props.from ?? "new", this.delivery);
		this.retry = validRetry(props.retry);
		this.handler = validHandler(props.handler);
		this.slots = validSlots(props.slots ?? DEFAULT_SLOTS);
		this.leaseMs = validLease(props.leaseMs ?? DEFAULT_LEASE_MS);
		this.handlerDeadlineMs = validHandlerDeadline(
			props.handlerDeadlineMs ?? DEFAULT_HANDLER_DEADLINE_MS,
		);
		this.parkingAgeMs = validParkingAge(
			props.parkingAgeMs ?? DEFAULT_PARKING_AGE_MS,
		);
	}

	key(): string {
		return subscriptionKey(this);
	}
}

function validDelivery(delivery: DeliveryMode): DeliveryMode {
	if (!isDeliveryMode(delivery)) {
		throw new InvalidDeclarationError({
			field: "subscription.delivery",
			requirement: "competing or broadcast",
		});
	}

	return delivery;
}

function validStart(
	from: SubscriptionStart,
	delivery: DeliveryMode,
): SubscriptionStart {
	if (!isSubscriptionStart(from)) {
		throw new InvalidDeclarationError({
			field: "subscription.from",
			requirement: "new or retained",
		});
	}

	if (from === "retained" && delivery === DeliveryMode.Broadcast) {
		throw new InvalidDeclarationError({
			field: "subscription.from",
			requirement: "new on a broadcast subscription",
		});
	}

	return from;
}

function validRetry(retry: RetryPolicy): RetryPolicy {
	if (!(retry instanceof RetryPolicy)) {
		throw new InvalidDeclarationError({
			field: "subscription.retry",
			requirement: "a RetryPolicy",
		});
	}

	return retry;
}

function validHandler(handler: EventHandler): EventHandler {
	if (
		typeof handler !== "object" ||
		handler === null ||
		typeof handler.handle !== "function"
	) {
		throw new InvalidDeclarationError({
			field: "subscription.handler",
			requirement: "an object with a handle method",
		});
	}

	return handler;
}

function validSlots(slots: number): number {
	if (!Number.isSafeInteger(slots) || slots < 1) {
		throw new InvalidDeclarationError({
			field: "subscription.slots",
			requirement: "an integer of at least 1",
		});
	}

	return slots;
}

function validLease(leaseMs: number): number {
	if (!isLeaseMs(leaseMs)) {
		throw new InvalidDeclarationError({
			field: "subscription.leaseMs",
			requirement: `an integer from ${MIN_LEASE_MS} through ${MAX_LEASE_MS} ms`,
		});
	}

	return leaseMs;
}

export function isLeaseMs(value: unknown): value is number {
	return isIntegerWithin(value, MIN_LEASE_MS, MAX_LEASE_MS);
}

function validHandlerDeadline(handlerDeadlineMs: number): number {
	if (
		!isIntegerWithin(
			handlerDeadlineMs,
			MIN_HANDLER_DEADLINE_MS,
			MAX_HANDLER_DEADLINE_MS,
		)
	) {
		throw new InvalidDeclarationError({
			field: "subscription.handlerDeadlineMs",
			requirement: `an integer from ${MIN_HANDLER_DEADLINE_MS} through ${MAX_HANDLER_DEADLINE_MS} ms`,
		});
	}

	return handlerDeadlineMs;
}

function validParkingAge(parkingAgeMs: number): number {
	if (!isParkingAgeMs(parkingAgeMs)) {
		throw new InvalidDeclarationError({
			field: "subscription.parkingAgeMs",
			requirement: `an integer from ${MIN_PARKING_AGE_MS} through ${MAX_PARKING_AGE_MS} ms`,
		});
	}

	return parkingAgeMs;
}

export function isParkingAgeMs(value: unknown): value is number {
	return isIntegerWithin(value, MIN_PARKING_AGE_MS, MAX_PARKING_AGE_MS);
}
