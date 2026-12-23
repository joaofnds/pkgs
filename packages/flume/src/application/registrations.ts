import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { Subscription } from "../domain/subscription";
import {
	SubscriptionAddress,
	subscriptionKey,
} from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { Declaration } from "../ports/declaration";
import { TopologyEntryAddress } from "../ports/topology-store";
import { Recreation } from "./recreation";
import { RegistrationClosedError } from "./registration-closed-error";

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

	recreation(addresses: readonly TopologyEntryAddress[]): Recreation {
		const topics: TopicDeclaration[] = [];
		const subscriptions: Subscription[] = [];

		for (const address of addresses) {
			if (address.kind === "topic") topics.push(this.declared(address.topic));
			else subscriptions.push(this.registered(address.subscription));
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

	private declared(topic: Topic): TopicDeclaration {
		const declaration = this.topics.get(topic.key());
		if (declaration === undefined)
			throw new InvalidDeclarationError({
				field: "recreate",
				requirement: `topics this instance declared, and ${topic.name} is not one`,
			});

		return declaration;
	}

	private registered({ topic, name }: SubscriptionAddress): Subscription {
		const subscription = this.subscriptions.find(
			(candidate) => candidate.topic.equals(topic) && candidate.name === name,
		);
		if (subscription === undefined)
			throw new InvalidDeclarationError({
				field: "recreate",
				requirement: `subscriptions this instance registered, and ${topic.name} ${name} is not one`,
			});

		return subscription;
	}
}
