import { TopicDeclaration } from "../adapter";
import { Retention, Topic } from "../index";
import { Declaration } from "../ports/declaration";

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
