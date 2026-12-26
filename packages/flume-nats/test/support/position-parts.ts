import { Subscription } from "@joaofnds/flume/adapter";
import { JetStreamManager } from "@nats-io/jetstream";

import { maybeMissing } from "../../src/jetstream-answers";
import {
	consumerName,
	parkingStreamName,
	parkingSubject,
	redriveStreamName,
	redriveSubject,
	topicStreamName,
} from "../../src/nats-names";

export async function positionParts(
	manager: JetStreamManager,
	subscription: Subscription,
): Promise<readonly string[]> {
	const consumer = consumerName(subscription);
	const parts = await Promise.all([
		consumerOn(manager, {
			stream: topicStreamName(subscription.topic),
			consumer,
		}),
		consumerOn(manager, {
			stream: redriveStreamName(subscription.topic),
			consumer,
		}),
		storedOn(manager, {
			stream: parkingStreamName(subscription.topic),
			subject: parkingSubject(subscription),
		}),
		storedOn(manager, {
			stream: redriveStreamName(subscription.topic),
			subject: redriveSubject(subscription),
		}),
	]);

	return parts.flat();
}

async function consumerOn(
	manager: JetStreamManager,
	{ stream, consumer }: { readonly stream: string; readonly consumer: string },
): Promise<readonly string[]> {
	const info = await maybeMissing(() =>
		manager.consumers.info(stream, consumer),
	);
	return info === undefined ? [] : [`${stream} ${consumer}`];
}

async function storedOn(
	manager: JetStreamManager,
	{ stream, subject }: { readonly stream: string; readonly subject: string },
): Promise<readonly string[]> {
	const info = await maybeMissing(() =>
		manager.streams.info(stream, { subjects_filter: subject }),
	);
	return Object.keys(info?.state.subjects ?? {});
}
