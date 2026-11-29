import { ConsumerBindingError } from "@joaofnds/flume";

/** Invalid evidence in one registered physical slot. Other slots retain their own authority. */
export class RedisParkingRowError extends ConsumerBindingError {
	constructor(readonly slot: number) {
		super(
			"refused",
			new Error(`Incompatible Redis parking record at slot ${slot}`),
		);
	}
}
