import { PresentPosition } from "../ports/topology-store";
import { PositionSource } from "./position-source";

const UNREAD_POSITION: PresentPosition = Object.freeze({
	kind: "present",
	settings: [],
});

export class UnreadPositionSource implements PositionSource {
	async recorded(): Promise<PresentPosition> {
		return UNREAD_POSITION;
	}

	async unrecorded(): Promise<PresentPosition> {
		return UNREAD_POSITION;
	}
}
