import {
	PositionSource,
	PresentPosition,
	UNREAD_POSITION,
} from "./position-source";

export class UnreadPositionSource implements PositionSource {
	async recorded(): Promise<PresentPosition> {
		return UNREAD_POSITION;
	}

	async unrecorded(): Promise<PresentPosition> {
		return UNREAD_POSITION;
	}
}
