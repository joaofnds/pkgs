import { StreamCheck } from "../stream-groups";

export class StubStreamCheck implements StreamCheck {
	constructor(readonly exists: () => Promise<number>) {}
}
