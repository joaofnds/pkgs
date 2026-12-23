import { Topic } from "../domain/topic";
import { PermittedSteps } from "./permitted-steps";

export class SweepPermissions {
	private readonly refused = new Map<string, Set<string>>();

	constructor(private readonly deniedPermission: (cause: unknown) => boolean) {}

	steps(topic: Topic): PermittedSteps {
		let refused = this.refused.get(topic.key());
		if (refused === undefined) {
			refused = new Set();
			this.refused.set(topic.key(), refused);
		}

		return new PermittedSteps(refused, this.deniedPermission);
	}
}
