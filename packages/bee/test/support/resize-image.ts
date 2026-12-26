import { Injectable } from "@nestjs/common";

import { OnBackgroundEvent } from "../../src";

export const IMAGE_UPLOADED = "image.uploaded";

/** Finishes each image only once another is being resized too. */
@Injectable()
export class ResizeImage {
	private readonly together = Promise.withResolvers<void>();
	private running = 0;

	@OnBackgroundEvent(IMAGE_UPLOADED)
	async resize() {
		this.running++;
		if (this.running === 2) this.together.resolve();

		await this.together.promise;
	}
}
