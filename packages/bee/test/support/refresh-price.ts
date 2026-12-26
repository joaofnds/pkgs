import { Injectable } from "@nestjs/common";

import { OnBackgroundEvent } from "../../src";
import { Price } from "./price";
import { RecordingListener } from "./recording-listener";

export const PRICE_CHANGED = "price.changed";

@Injectable()
export class RefreshPrice extends RecordingListener {
	@OnBackgroundEvent(PRICE_CHANGED, { job: { attempts: 1 } })
	refresh(price: Price) {
		this.record(price);
	}
}
