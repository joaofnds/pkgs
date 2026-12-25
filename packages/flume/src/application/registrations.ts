import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { Subscription } from "../domain/subscription";
import {
	SubscriptionAddress,
	subscriptionKey,
} from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { describeSubscription } from "../domain/topology-target";
import { Declaration } from "../ports/declaration";
import { TopologyEntryAddress } from "../ports/topology-store";
import { Recreation } from "./recreation";
import { RegistrationClosedError } from "./registration-closed-error";

export class Registrations {
	private readonly topics = new Map<string, TopicDeclaration>();
	private readonly subscriptions = new Map<string, Subscription>();
	private closed = false;

	requireOpen(): void {
		if (this.closed) throw new RegistrationClosedError();
	}

	close(): void {
		this.closed = true;
	}

	addTopic(declaration: TopicDeclaration): void {
		if (this.topics.has(declaration.topic.name)) {
			throw new InvalidDeclarationError({
				field: "topic",
				requirement: `declared once per instance, and "${declaration.topic.name}" already is`,
			});
		}

		this.topics.set(declaration.topic.name, declaration);
	}

	addSubscription(subscription: Subscription): void {
		if (this.subscriptions.has(subscription.key())) {
			throw new InvalidDeclarationError({
				field: "on.target",
				requirement: `registered once per instance, and ${describeSubscription(subscription)} already is`,
			});
		}

		this.subscriptions.set(subscription.key(), subscription);
	}

	declaration(): Declaration {
		return {
			topics: Array.from(this.topics.values()),
			subscriptions: Array.from(this.subscriptions.values()),
		};
	}

	recreation(addresses: readonly TopologyEntryAddress[]): Recreation {
		const topics: TopicDeclaration[] = [];
		const subscriptions: Subscription[] = [];

		for (const address of addresses) {
			if (address.kind === "topic") {
				topics.push(this.declarationOf(address.topic));
			} else {
				subscriptions.push(this.subscriptionAt(address.subscription));
			}
		}

		return { topics, subscriptions };
	}

	subscriptionsAt(address: TopologyEntryAddress): readonly Subscription[] {
		if (address.kind === "topic") {
			return Array.from(this.subscriptions.values()).filter(({ topic }) =>
				topic.equals(address.topic),
			);
		}

		const subscription = this.maybeSubscription(address.subscription);

		return subscription === undefined ? [] : [subscription];
	}

	private declarationOf(topic: Topic): TopicDeclaration {
		const declaration = this.topics.get(topic.name);
		if (declaration === undefined) {
			throw new InvalidDeclarationError({
				field: "declare.recreate",
				requirement: `topics this instance declared, and "${topic.name}" is not one`,
			});
		}

		return declaration;
	}

	private subscriptionAt(address: SubscriptionAddress): Subscription {
		const subscription = this.maybeSubscription(address);
		if (subscription === undefined) {
			throw new InvalidDeclarationError({
				field: "declare.recreate",
				requirement: `subscriptions this instance registered, and ${describeSubscription(address)} is not one`,
			});
		}

		return subscription;
	}

	private maybeSubscription(
		address: SubscriptionAddress,
	): Subscription | undefined {
		return this.subscriptions.get(subscriptionKey(address));
	}
}
