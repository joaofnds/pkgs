import { ParkedExpiryTotals } from "@joaofnds/flume";
import { StoredMsg } from "@nats-io/jetstream";
import { GapRecordInvalidError } from "./gap-record-invalid-error";

export interface Totals {
	readonly neverDelivered: number;
	readonly removedWhilePending: number;
	readonly unknown: number;
}

export interface GapRecord {
	readonly totals: Readonly<Record<string, Totals>>;
	readonly parked: Readonly<Record<string, ParkedExpiryTotals>> | undefined;
	readonly intent: Intent | undefined;
	/** Server time of the last sweep that purged the topic, written by a sweep that purged only parkings, since the record's own time then tells when that sweep ran. */
	readonly sweptAtMs: number | undefined;
}

/** What a sweep records before it purges, so a sweep that finds it dead can complete it. */
export interface Intent {
	readonly purgeBelow: number;
	readonly counts: Readonly<Record<string, Totals>>;
	readonly parkings?: Readonly<Record<string, number>>;
}

/** What each subscription lost with a stream, a position or a parking deleted outside flume. */
export interface Losses {
	readonly unknown: number;
	readonly parkedUnknown: number;
}

/** What the reader needs of a stored message. */
export type RecordMessage = Pick<StoredMsg, "subject" | "json">;

export type LossRecord = Readonly<Record<string, Losses>>;

/**
 * Any credential that may run flume may write the record, so the sweep reads
 * it as untrusted and acts on no value outside its shape. The fields it does
 * not know stay on the value returned, since a sweep that rewrote the record
 * without them would erase what a newer version keeps there.
 */
export function gapRecordOf(message: RecordMessage): GapRecord {
	const value = jsonOf(message);
	if (!isObject(value)) throw new GapRecordInvalidError(message.subject);

	const { totals, parked, intent, sweptAtMs } = value;
	if (
		!recordOf(totals, isTotals) ||
		(parked !== undefined && !recordOf(parked, isParked)) ||
		(intent !== undefined && !isIntent(intent)) ||
		(sweptAtMs !== undefined && !isCount(sweptAtMs))
	)
		throw new GapRecordInvalidError(message.subject);

	return { ...value, totals, parked, intent, sweptAtMs };
}

export function lossRecordOf(message: RecordMessage): LossRecord {
	const value = jsonOf(message);
	if (!recordOf(value, isLosses))
		throw new GapRecordInvalidError(message.subject);

	return value;
}

function jsonOf(message: RecordMessage): unknown {
	try {
		return message.json<unknown>();
	} catch (cause) {
		throw new GapRecordInvalidError(message.subject, cause);
	}
}

function isIntent(value: unknown): value is Intent {
	if (!isObject(value)) return false;

	const { purgeBelow, counts, parkings } = value;

	return (
		isCount(purgeBelow) &&
		recordOf(counts, isTotals) &&
		(parkings === undefined || recordOf(parkings, isCount))
	);
}

function isTotals(value: unknown): value is Totals {
	return (
		isObject(value) &&
		isCount(value.neverDelivered) &&
		isCount(value.removedWhilePending) &&
		isCount(value.unknown)
	);
}

function isParked(value: unknown): value is ParkedExpiryTotals {
	return isObject(value) && isCount(value.expired) && isCount(value.unknown);
}

function isLosses(value: unknown): value is Losses {
	return (
		isObject(value) && isCount(value.unknown) && isCount(value.parkedUnknown)
	);
}

function recordOf<T>(
	value: unknown,
	isEntry: (entry: unknown) => entry is T,
): value is Record<string, T> {
	return isObject(value) && Object.values(value).every(isEntry);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
