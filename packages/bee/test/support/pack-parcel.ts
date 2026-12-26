import { setTimeout } from "node:timers/promises";

import { BeforeApplicationShutdown, Injectable } from "@nestjs/common";

import { OnBackgroundEvent } from "../../src";

export const PARCEL_ORDERED = "parcel.ordered";

/** Takes longer to pack than an app that doesn't wait takes to stop. */
@Injectable()
export class PackParcel implements BeforeApplicationShutdown {
	readonly started = Promise.withResolvers<void>();
	packedBeforeShutdown = false;
	private packed = false;

	@OnBackgroundEvent(PARCEL_ORDERED)
	async pack() {
		this.started.resolve();
		await setTimeout(100);
		this.packed = true;
	}

	beforeApplicationShutdown() {
		this.packedBeforeShutdown = this.packed;
	}
}
