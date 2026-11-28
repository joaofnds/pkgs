import { MAX_LIVE_FRAME_BYTES } from "../domain/frame-limits";
import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { optionBag } from "../domain/option-bag";

export interface PublishWindowOptions {
	readonly maxCount?: number;
	readonly maxBytes?: number;
	readonly timeoutMs?: number;
}

type SettlementOptions = Pick<PublishWindowOptions, "maxCount" | "timeoutMs">;

export interface TransportOptions {
	readonly publish?: PublishWindowOptions;
	readonly settlement?: SettlementOptions;
}

interface EffectiveSetting {
	readonly value: number;
	readonly unit: "operations" | "bytes" | "ms";
	readonly source: "default" | "override";
}

export interface EffectiveTransportSettings {
	readonly publish: {
		readonly maxCount: EffectiveSetting;
		readonly maxBytes: EffectiveSetting;
		readonly timeoutMs: EffectiveSetting;
	};
	readonly settlement: {
		readonly maxCount: EffectiveSetting;
		readonly timeoutMs: EffectiveSetting;
	};
}

function setting(
	input: unknown,
	path: string,
	unit: EffectiveSetting["unit"],
	fallback: number,
	minimum: number,
	maximum: number,
): EffectiveSetting {
	const value = input === undefined ? fallback : input;
	if (
		typeof value !== "number" ||
		!Number.isSafeInteger(value) ||
		value < minimum ||
		value > maximum
	)
		throw new InvalidFlumeConfigurationError(
			path,
			`an integer from ${minimum} through ${maximum} ${unit}`,
		);
	return Object.freeze({
		value,
		unit,
		source: input === undefined ? "default" : "override",
	});
}

function deadline(input: unknown, operationPath: string): EffectiveSetting {
	return setting(input, `${operationPath}.timeoutMs`, "ms", 5000, 100, 10000);
}

export function resolvePublishSettings(
	input: unknown,
	path: string,
	scope: "transport" | "dispatcher" = "transport",
) {
	const fields =
		scope === "dispatcher"
			? ["maxCount", "maxBytes"]
			: ["maxCount", "maxBytes", "timeoutMs"];
	const options = optionBag(input, path, fields);
	const effective = Object.freeze({
		maxCount: setting(
			options.maxCount,
			`${path}.maxCount`,
			"operations",
			64,
			1,
			128,
		),
		maxBytes: setting(
			options.maxBytes,
			`${path}.maxBytes`,
			"bytes",
			2 * 1024 * 1024,
			MAX_LIVE_FRAME_BYTES,
			4 * 1024 * 1024,
		),
		timeoutMs: deadline(options.timeoutMs, path),
	});
	const limits = Object.freeze({
		maxCount: effective.maxCount.value,
		maxBytes: effective.maxBytes.value,
		timeoutMs: effective.timeoutMs.value,
	});
	return { effective, limits };
}

export class TransportSettings {
	readonly publish: Readonly<Required<PublishWindowOptions>>;
	readonly settlement: Readonly<Required<SettlementOptions>>;
	readonly effective: EffectiveTransportSettings;

	constructor(input: TransportOptions = {}, path = "transport") {
		const options = optionBag(input, path, ["publish", "settlement"]);
		const publish = resolvePublishSettings(options.publish, `${path}.publish`);
		const settlementPath = `${path}.settlement`;
		const optionsForSettlement = optionBag(options.settlement, settlementPath, [
			"maxCount",
			"timeoutMs",
		]);
		const settlement = Object.freeze({
			maxCount: setting(
				optionsForSettlement.maxCount,
				`${settlementPath}.maxCount`,
				"operations",
				16,
				1,
				32,
			),
			timeoutMs: deadline(optionsForSettlement.timeoutMs, settlementPath),
		});
		this.publish = publish.limits;
		this.settlement = Object.freeze({
			maxCount: settlement.maxCount.value,
			timeoutMs: settlement.timeoutMs.value,
		});
		this.effective = Object.freeze({ publish: publish.effective, settlement });
		Object.freeze(this);
	}
}
