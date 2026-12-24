import { TopicDeclaration } from "../domain/topic-declaration";
import { FakeTopologyStore } from "../testing/fake-topology-store";

export class InterruptedTopologyStore extends FakeTopologyStore {
	private interruption = () => {};

	interruptTopicChange(interruption: () => void): void {
		this.interruption = interruption;
	}

	override async reconcileTopic(declaration: TopicDeclaration): Promise<void> {
		this.interruption();

		await super.reconcileTopic(declaration);
	}
}
