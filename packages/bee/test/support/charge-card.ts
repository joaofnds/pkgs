import { Injectable } from "@nestjs/common";

import { OnBackgroundEvent } from "../../src";
import { ORDER_PLACED } from "./order-placed";
import { RecordingListener } from "./recording-listener";

@Injectable()
export class ChargeCard extends RecordingListener {
	@OnBackgroundEvent(ORDER_PLACED, { job: { attempts: 2, backoff: 0 } })
	charge(event: unknown) {
		this.record(event);
	}
}
