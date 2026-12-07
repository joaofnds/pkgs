import { describe, expect, it } from "bun:test";
import {
	MAX_LIVE_FRAME_BYTES,
	MAX_PARKING_FRAME_BYTES,
	MAX_PAYLOAD_BYTES,
} from "./frame-limits";

describe("frame limits", () => {
	it("sizes a payload, a live frame and a parking frame at doc-55's 60 KiB, 64 KiB and 80 KiB", () => {
		const limits = {
			payload: MAX_PAYLOAD_BYTES,
			liveFrame: MAX_LIVE_FRAME_BYTES,
			parkingFrame: MAX_PARKING_FRAME_BYTES,
		};

		expect(limits).toEqual({
			payload: 60 * 1024,
			liveFrame: 64 * 1024,
			parkingFrame: 80 * 1024,
		});
	});
});
