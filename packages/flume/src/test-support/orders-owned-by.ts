import { TopicDeclaration } from "../adapter";
import { Declaration } from "../application/declaration";
import { Retention, Topic } from "../index";

export function ordersOwnedBy(owner: string, maxAgeMs: number): Declaration {
	return {
		topics: [
			new TopicDeclaration({
				topic: new Topic("orders"),
				owner,
				retention: Retention.untilAcknowledged({ maxAgeMs }),
			}),
		],
		subscriptions: [],
	};
}
