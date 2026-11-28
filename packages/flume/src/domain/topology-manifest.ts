import { validateAddressPart } from "./address-part";
import { DeliveryMode, validateDeliveryMode } from "./delivery-mode";
import {
	DeliveryExecutionOptions,
	DeliveryExecutionSettings,
	deliveryPolicyRevision,
	RetryDelayOptions,
	RetryDelaySettings,
	resolveExecution,
	resolveRetryDelay,
} from "./delivery-settings";
import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";
import { optionBag } from "./option-bag";
import {
	ParkingRetryOptions,
	ParkingRetrySettings,
	parkingRetryFields,
	resolveParkingRetry,
} from "./parking-retry";
import { checkedAttempts, DEFAULT_MAX_ATTEMPTS } from "./retry-policy";
import { StartFrom, Subscription, validateStartFrom } from "./subscription";
import { Topic } from "./topic";
import { TopologyMismatchError } from "./topology-mismatch-error";

export interface ManifestSubscriptionInput {
	readonly name: string;
	readonly namespace?: string;
	readonly delivery?: `${DeliveryMode}`;
	readonly instanceId?: string;
	readonly startFrom?: StartFrom;
	readonly maxAttempts?: number;
	readonly execution?: DeliveryExecutionOptions;
	readonly retryDelay?: RetryDelayOptions;
	readonly parkingRetry?: ParkingRetryOptions;
	readonly hookRevision?: string;
}

export interface ManifestTopicInput {
	readonly name: string;
	readonly subscriptions: readonly ManifestSubscriptionInput[];
}

export interface ManifestSubscription extends ManifestSubscriptionInput {
	readonly execution: DeliveryExecutionSettings;
	readonly retryDelay: RetryDelaySettings;
	readonly parkingRetry: ParkingRetrySettings;
	readonly manifestRevision: string;
	readonly topic: Topic;
	readonly parking: Topic;
	readonly delivery: DeliveryMode;
	readonly startFrom: StartFrom;
	readonly maxAttempts: number;
}

export interface ManifestTopic {
	readonly topic: Topic;
	readonly subscriptions: readonly ManifestSubscription[];
}

export const MAX_MANIFEST_TOPICS = 64;
const MAX_MEMBERS = 256;

function checkedList(
	value: unknown,
	path: string,
	min: number,
	max: number,
): readonly unknown[] {
	let length: number;
	try {
		length = Array.isArray(value) ? value.length : -1;
	} catch {
		throw new InvalidFlumeConfigurationError(
			path,
			"an array with a readable length",
		);
	}
	if (!Number.isSafeInteger(length) || length < min || length > max)
		throw new InvalidFlumeConfigurationError(
			path,
			`an array with ${min} through ${max} entries`,
		);
	const entries: unknown[] = [];
	for (let i = 0; i < length; i++) {
		try {
			entries.push((value as unknown[])[i]);
		} catch {
			throw new InvalidFlumeConfigurationError(
				`${path}[${i}]`,
				"a readable declaration",
			);
		}
	}
	return entries;
}

function optionalPart(value: unknown, path: string): string | undefined {
	if (value === undefined) return undefined;
	validateAddressPart(value, path);
	return value;
}

function memberFor(
	manifest: TopologyManifest,
	topic: Topic,
	input: unknown,
	path: string,
): ManifestSubscription {
	const options = optionBag(input, path, [
		"name",
		"namespace",
		"delivery",
		"instanceId",
		"startFrom",
		"maxAttempts",
		"hookRevision",
		"execution",
		"retryDelay",
		"parkingRetry",
	]);
	const {
		name,
		delivery = DeliveryMode.Competing,
		startFrom = "new",
		maxAttempts: attempts = DEFAULT_MAX_ATTEMPTS,
	} = options;
	validateAddressPart(name, `${path}.name`);
	validateDeliveryMode(delivery, `${path}.delivery`);
	validateStartFrom(startFrom, `${path}.startFrom`);
	const namespace = optionalPart(options.namespace, `${path}.namespace`);
	const instanceId = optionalPart(options.instanceId, `${path}.instanceId`);
	const hookRevision = optionalPart(
		options.hookRevision,
		`${path}.hookRevision`,
	);
	if ((delivery === DeliveryMode.Broadcast) !== (instanceId !== undefined))
		throw new InvalidFlumeConfigurationError(
			`${path}.instanceId`,
			"a stable identifier supplied exactly for broadcast membership",
		);
	const maxAttempts = checkedAttempts(attempts, `${path}.maxAttempts`);
	const parking = new Topic(topic.name, {
		namespace,
		subscription: name,
		delivery,
		instanceId,
	});
	return Object.freeze({
		get manifestRevision() {
			return manifest.revision;
		},
		topic,
		parking,
		name,
		namespace,
		delivery,
		instanceId,
		startFrom,
		execution: resolveExecution(
			options.execution,
			delivery,
			`${path}.execution`,
		),
		retryDelay: resolveRetryDelay(options.retryDelay, `${path}.retryDelay`),
		parkingRetry: resolveParkingRetry(
			options.parkingRetry,
			`${path}.parkingRetry`,
		),
		maxAttempts,
		hookRevision,
	});
}

function compare(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

export class TopologyManifest {
	readonly generation: string;
	readonly topics: readonly ManifestTopic[];
	readonly revision: string;
	readonly #routes = new Map<string, ManifestTopic>();
	readonly #members = new Map<string, ManifestSubscription>();

	constructor(input: {
		readonly generation: string;
		readonly topics: readonly ManifestTopicInput[];
	}) {
		const { generation, topics: inputTopics } = optionBag(input, "manifest", [
			"generation",
			"topics",
		]);
		validateAddressPart(generation, "manifest.generation");
		this.generation = generation;
		const list = checkedList(
			inputTopics,
			"manifest.topics",
			1,
			MAX_MANIFEST_TOPICS,
		);
		const topics: ManifestTopic[] = [];
		for (let i = 0, length = list.length; i < length; i++) {
			const path = `manifest.topics[${i}]`;
			const row = optionBag(list[i], path, ["name", "subscriptions"]);
			validateAddressPart(row.name, `${path}.name`);
			const topic = new Topic(row.name);
			topic.requirePublishable(`${path}.name`);
			if (this.#routes.has(topic.key()))
				throw new InvalidFlumeConfigurationError(
					`${path}.name`,
					"unique within the generation",
				);
			const rows = checkedList(
				row.subscriptions,
				`${path}.subscriptions`,
				0,
				MAX_MEMBERS - this.#members.size,
			);
			const members: ManifestSubscription[] = [];
			for (let j = 0, size = rows.length; j < size; j++) {
				const member = memberFor(
					this,
					topic,
					rows[j],
					`${path}.subscriptions[${j}]`,
				);
				const key = member.parking.key();
				if (this.#members.has(key))
					throw new InvalidFlumeConfigurationError(
						`${path}.subscriptions[${j}]`,
						"a unique subscription member",
					);
				this.#members.set(key, member);
				members.push(member);
			}
			members.sort((a, b) => compare(a.parking.key(), b.parking.key()));
			const partition = Object.freeze({
				topic,
				subscriptions: Object.freeze(members),
			});
			this.#routes.set(topic.key(), partition);
			for (const member of members)
				this.#routes.set(member.parking.key(), partition);
			topics.push(partition);
		}
		this.topics = Object.freeze(
			topics.sort((a, b) => compare(a.topic.name, b.topic.name)),
		);
		this.revision = JSON.stringify([
			1,
			generation,
			this.topics.map(({ topic, subscriptions }) => [
				topic.name,
				subscriptions.map((member) => [
					member.parking.key(),
					member.startFrom,
					member.maxAttempts,
					member.hookRevision,
					deliveryPolicyRevision(member.execution, member.retryDelay),
					member.parkingRetry,
				]),
			]),
		]);
		Object.freeze(this);
	}

	partition(topic: Topic): ManifestTopic {
		const partition = this.#routes.get(topic.key());
		if (!partition)
			throw new TopologyMismatchError(
				"manifest.topics",
				"a live or parking address declared in this generation",
			);
		return partition;
	}

	member(
		topic: Topic,
		identity: Pick<
			ManifestSubscriptionInput,
			"namespace" | "name" | "delivery" | "instanceId"
		>,
	): ManifestSubscription {
		if (topic.parking !== undefined)
			throw new TopologyMismatchError(
				"subscription.topic",
				"a declared live topic",
			);
		this.partition(topic);
		const { delivery = DeliveryMode.Competing } = identity;
		validateDeliveryMode(delivery, "subscription.delivery");
		const parking = new Topic(topic.name, {
			namespace: identity.namespace,
			subscription: identity.name,
			delivery,
			instanceId: identity.instanceId,
		});
		const member = this.#members.get(parking.key());
		if (!member)
			throw new TopologyMismatchError(
				"subscription",
				"a member declared for this live topic and instance",
			);
		return member;
	}

	requireSubscription(
		sub: Subscription,
		instanceId?: string,
	): ManifestSubscription {
		if (
			sub.manifestRevision !== undefined &&
			sub.manifestRevision !== this.revision
		)
			throw new TopologyMismatchError(
				"subscription.manifestRevision",
				"the registered topology revision",
			);
		let identity: string | undefined;
		if (sub.delivery === DeliveryMode.Broadcast) {
			if (
				instanceId !== undefined &&
				sub.instanceId !== undefined &&
				instanceId !== sub.instanceId
			)
				throw new TopologyMismatchError(
					"subscription.instanceId",
					"the declared broadcast member",
				);
			identity = instanceId ?? sub.instanceId;
			if (!identity)
				throw new TopologyMismatchError(
					"subscription.instanceId",
					"the declared broadcast member",
				);
		}
		const declared = this.member(sub.topic, {
			namespace: sub.namespace,
			name: sub.name,
			delivery: sub.delivery,
			instanceId: identity,
		});
		if (declared.startFrom !== sub.startFrom)
			throw new TopologyMismatchError(
				"subscription.startFrom",
				declared.startFrom,
			);
		if (declared.maxAttempts !== sub.retry.maxAttempts)
			throw new TopologyMismatchError(
				"subscription.maxAttempts",
				`${declared.maxAttempts} attempts`,
			);
		if (declared.hookRevision !== sub.hookRevision)
			throw new TopologyMismatchError(
				"subscription.hookRevision",
				"the revision declared for this member",
			);
		for (const field of [
			"workload",
			"slots",
			"handlerDeadlineMs",
			"leaseMs",
		] as const)
			if (
				declared.execution[field] !== sub.execution[field] ||
				declared.execution.source[field] !== sub.execution.source[field]
			)
				throw new TopologyMismatchError(
					`subscription.execution.${field}`,
					`the declared ${declared.execution.source[field]} value ${declared.execution[field]}`,
				);
		for (const field of [
			"initialMs",
			"maximumMs",
			"multiplier",
			"jitterLowerFraction",
		] as const)
			if (
				declared.retryDelay[field] !== sub.retryDelay[field] ||
				declared.retryDelay.source[field] !== sub.retryDelay.source[field]
			)
				throw new TopologyMismatchError(
					`subscription.retryDelay.${field}`,
					`the declared ${declared.retryDelay.source[field]} value ${declared.retryDelay[field]}`,
				);
		for (const field of parkingRetryFields)
			if (
				declared.parkingRetry[field] !== sub.parkingRetry[field] ||
				declared.parkingRetry.source[field] !== sub.parkingRetry.source[field]
			)
				throw new TopologyMismatchError(
					`subscription.parkingRetry.${field}`,
					`the declared value ${declared.parkingRetry[field]}`,
				);
		return declared;
	}
}
