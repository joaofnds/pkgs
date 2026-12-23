import { Topic } from "../domain/topic";
import { PermittedSteps } from "./permitted-steps";

/** The sweep steps the broker refused this instance for permission, by topic, held until the instance restarts. */
export class SweepPermissions {
	private readonly refused = new Map<string, Set<string>>();

	/** `deniedPermission` tells the broker's refusal for permission from its other failures. */
	constructor(private readonly deniedPermission: (cause: unknown) => boolean) {}

	/** The steps of one sweep of `topic`. */
	steps(topic: Topic): PermittedSteps {
		let refused = this.refused.get(topic.key());
		if (refused === undefined) {
			refused = new Set();
			this.refused.set(topic.key(), refused);
		}

		return new PermittedSteps(refused, this.deniedPermission);
	}
}
