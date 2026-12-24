import { LostResources } from "../ports/retention-sweep";
import { TopologyLostError } from "../ports/topology-lost-error";
import { PresentPosition, PresentTopic } from "../ports/topology-store";
import { FakeTopologyStore } from "../testing/fake-topology-store";

export class VanishingTopologyStore extends FakeTopologyStore {
	private lostWithPosition: LostResources = ["messages"];

	losePositionCreates(lost: LostResources): void {
		this.lostWithPosition = lost;
	}

	override async createTopic(): Promise<PresentTopic> {
		throw new TopologyLostError({ lost: ["messages"] });
	}

	override async createPosition(): Promise<PresentPosition> {
		throw new TopologyLostError({ lost: this.lostWithPosition });
	}
}
