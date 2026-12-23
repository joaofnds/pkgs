import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { Subscription } from "../domain/subscription";
import { subscriptionKey } from "../domain/subscription-address";
import { TopicDeclaration } from "../domain/topic-declaration";
import { Declaration } from "../ports/declaration";
import { TopologyEntryAddress } from "../ports/topology-store";
import { RecreateTarget } from "./declare-options";
import { Recreation } from "./recreation";
import { RegistrationClosedError } from "./registration-closed-error";

/** The topics and subscriptions an instance registers before its first start, declaration, retirement or stop. */
export class Registrations {
	private readonly topics = new Map<string, TopicDeclaration>();
	private readonly subscriptions: Subscription[] = [];
	private closed = false;

	requireOpen(): void {
		if (this.closed) throw new RegistrationClosedError();
	}

	close(): void {
		this.closed = true;
	}

	addTopic(declaration: TopicDeclaration): void {
		const { topic } = declaration;
		if (this.topics.has(topic.key()))
			throw new InvalidDeclarationError({
				field: "topic",
				requirement: `declared once per instance, and ${topic.name} already is`,
			});

		this.topics.set(topic.key(), declaration);
	}

	addSubscription(subscription: Subscription): void {
		this.subscriptions.push(subscription);
	}

	declaration(): Declaration {
		return {
			topics: [...this.topics.values()],
			subscriptions: [...this.subscriptions],
		};
	}

	recreation(targets: readonly RecreateTarget[]): Recreation {
		const topics: TopicDeclaration[] = [];
		const subscriptions: Subscription[] = [];

		for (const { topic, subscription } of targets) {
			if (subscription === undefined) topics.push(this.topicNamed(topic));
			else subscriptions.push(this.subscriptionNamed({ topic, subscription }));
		}

		return { topics, subscriptions };
	}

	subscriptionsAt(address: TopologyEntryAddress): readonly Subscription[] {
		if (address.kind === "topic")
			return this.subscriptions.filter(({ topic }) =>
				topic.equals(address.topic),
			);

		const key = subscriptionKey(address.subscription);

		return this.subscriptions.filter(
			(subscription) => subscription.key() === key,
		);
	}

	private topicNamed(name: string): TopicDeclaration {
		const declaration = [...this.topics.values()].find(
			({ topic }) => topic.name === name,
		);
		if (declaration === undefined)
			throw new InvalidDeclarationError({
				field: "recreate",
				requirement: `topics this instance declared, and ${name} is not one`,
			});

		return declaration;
	}

	private subscriptionNamed(target: Required<RecreateTarget>): Subscription {
		const subscription = this.subscriptions.find(
			(registered) =>
				registered.topic.name === target.topic &&
				registered.name === target.subscription,
		);
		if (subscription === undefined)
			throw new InvalidDeclarationError({
				field: "recreate",
				requirement: `subscriptions this instance registered, and ${target.topic} ${target.subscription} is not one`,
			});

		return subscription;
	}
}
