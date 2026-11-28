import { DeliveryMode } from "./delivery-mode";
import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";
import { boundedSetting, optionBag } from "./option-bag";

export const deliverySchedulingMarginMs = 5_000;
export function deliveryPullWindowMs(
	leaseMs: number,
	handlerMs: number,
	settlementMs: number,
): number {
	return Math.floor(
		(leaseMs - handlerMs - settlementMs - deliverySchedulingMarginMs) / 2,
	);
}

export interface DeliveryExecutionOptions {
	readonly workload?: "job" | "service-event";
	readonly slots?: number;
	readonly handlerDeadlineMs?: number;
	readonly leaseMs?: number;
}

export interface RetryDelayOptions {
	readonly initialMs?: number;
	readonly maximumMs?: number;
	readonly multiplier?: number;
	readonly jitterLowerFraction?: number;
}

type Resolved<T> = Readonly<Required<T>> & {
	readonly source: Readonly<Record<keyof T, "default" | "override">>;
};
export type DeliveryExecutionSettings = Resolved<DeliveryExecutionOptions>;
export type RetryDelaySettings = Resolved<RetryDelayOptions>;

export interface DeliveryBackoffContext {
	readonly owner: string;
	readonly attempt: number;
	readonly failure?: { readonly name: string; readonly message: string };
}
export type DeliveryBackoff = (
	context: DeliveryBackoffContext,
) => number | undefined;

const executionSettings = new WeakMap<object, DeliveryMode>();
const retrySettings = new WeakSet<object>();

function source(value: unknown) {
	return value === undefined ? "default" : "override";
}

export function resolveExecution(
	input: unknown,
	delivery: DeliveryMode,
	path = "subscription.execution",
): DeliveryExecutionSettings {
	if (
		typeof input === "object" &&
		input !== null &&
		executionSettings.has(input)
	) {
		const previous = input as DeliveryExecutionSettings;
		if (executionSettings.get(previous) === delivery) return previous;
		input = Object.fromEntries(
			Object.entries(previous.source)
				.filter(([, source]) => source === "override")
				.map(([key]) => [key, previous[key as keyof DeliveryExecutionOptions]]),
		);
	}

	const options = optionBag(input, path, [
		"workload",
		"slots",
		"handlerDeadlineMs",
		"leaseMs",
	]);
	const workload =
		options.workload === undefined
			? delivery === DeliveryMode.Broadcast
				? "service-event"
				: "job"
			: options.workload;
	if (workload !== "job" && workload !== "service-event")
		throw new InvalidFlumeConfigurationError(
			`${path}.workload`,
			"job or service-event",
		);

	const settings = Object.freeze({
		workload,
		slots: boundedSetting(options.slots, `${path}.slots`, 4, 1, 16, "slots"),
		handlerDeadlineMs: boundedSetting(
			options.handlerDeadlineMs,
			`${path}.handlerDeadlineMs`,
			workload === "job" ? 10000 : 3000,
			1,
			120000,
			"ms",
		),
		leaseMs: boundedSetting(
			options.leaseMs,
			`${path}.leaseMs`,
			30000,
			15000,
			120000,
			"ms",
		),
		source: Object.freeze({
			workload: source(options.workload),
			slots: source(options.slots),
			handlerDeadlineMs: source(options.handlerDeadlineMs),
			leaseMs: source(options.leaseMs),
		}),
	});
	// An adapter may supply the native lease when the declaration inherits it.
	const longestLease =
		settings.source.leaseMs === "override" ? settings.leaseMs : 120000;
	if (deliveryPullWindowMs(longestLease, settings.handlerDeadlineMs, 100) < 1)
		throw new InvalidFlumeConfigurationError(
			`${path}.handlerDeadlineMs`,
			"short enough for native polling, settlement and the 5000 ms scheduling margin",
		);
	executionSettings.set(settings, delivery);
	return settings;
}

export function resolveRetryDelay(
	input: unknown,
	path = "subscription.retryDelay",
): RetryDelaySettings {
	if (typeof input === "object" && input !== null && retrySettings.has(input))
		return input as RetryDelaySettings;

	const options = optionBag(input, path, [
		"initialMs",
		"maximumMs",
		"multiplier",
		"jitterLowerFraction",
	]);
	const initialMs = boundedSetting(
		options.initialMs,
		`${path}.initialMs`,
		1000,
		2,
		100000,
		"ms",
	);
	const maximumMs = boundedSetting(
		options.maximumMs,
		`${path}.maximumMs`,
		100000,
		initialMs,
		300000,
		"ms",
	);
	const multiplier = boundedSetting(
		options.multiplier,
		`${path}.multiplier`,
		2,
		1,
		4,
		"times the previous interval",
		false,
	);
	const jitterLowerFraction = boundedSetting(
		options.jitterLowerFraction,
		`${path}.jitterLowerFraction`,
		0.5,
		0.25,
		0.75,
		"of the nominal interval",
		false,
	);
	if (Math.ceil(initialMs * jitterLowerFraction) >= initialMs)
		throw new InvalidFlumeConfigurationError(
			`${path}.initialMs`,
			"large enough for at least two distinct jitter samples in milliseconds",
		);

	const settings = Object.freeze({
		initialMs,
		maximumMs,
		multiplier,
		jitterLowerFraction,
		source: Object.freeze({
			initialMs: source(options.initialMs),
			maximumMs: source(options.maximumMs),
			multiplier: source(options.multiplier),
			jitterLowerFraction: source(options.jitterLowerFraction),
		}),
	});
	retrySettings.add(settings);
	return settings;
}

export function deliveryPolicyRevision(
	execution: DeliveryExecutionSettings,
	retry: RetryDelaySettings,
): string {
	return JSON.stringify([
		execution.workload,
		execution.slots,
		execution.handlerDeadlineMs,
		execution.leaseMs,
		retry.initialMs,
		retry.maximumMs,
		retry.multiplier,
		retry.jitterLowerFraction,
		execution.source,
		retry.source,
	]);
}
