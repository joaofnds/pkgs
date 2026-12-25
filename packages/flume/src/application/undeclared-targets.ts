import { UndeclaredTarget } from "./declaration-incomplete-error";
import { DeclarationReport } from "./declaration-outcome";

export function undeclaredTargets({
	endedTopics,
	ended,
}: DeclarationReport): readonly UndeclaredTarget[] {
	return [
		...endedTopics.map(({ topic, reason }) => ({ topic: topic.name, reason })),
		...ended.map(({ subscription, ending }) => ({
			topic: subscription.topic.name,
			subscription: subscription.name,
			reason: ending.reason,
		})),
	];
}
