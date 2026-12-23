import { UndeclaredTarget } from "./declaration-incomplete-error";
import { DeclarationReport } from "./declaration-outcome";

export function undeclaredTargets({
	endedTopics,
	ended,
	waiting,
}: DeclarationReport): readonly UndeclaredTarget[] {
	return [
		...endedTopics.map(({ topic, reason }) => ({ topic: topic.name, reason })),
		...ended.map(({ subscription, reason }) => ({
			topic: subscription.topic.name,
			subscription: subscription.name,
			reason,
		})),
		...waiting.map((subscription) => ({
			topic: subscription.topic.name,
			subscription: subscription.name,
			reason: "not-declared" as const,
		})),
	];
}
