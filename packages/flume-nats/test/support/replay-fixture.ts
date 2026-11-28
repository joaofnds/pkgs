import { Subscription } from "@joaofnds/flume";
import { NatsRegistration } from "../../src";
import { parkingSubscription } from "./parking-subscription";
export function replayMembers(topic: string) {
	const target = parkingSubscription(topic);
	return [target, new Subscription({ ...target, name: "sibling" })] as const;
}

export interface RelayFixture {
	readonly generation: string;
	readonly topic: string;
	readonly registration: NatsRegistration;
	readonly directory: string;
	readonly intentId: string;
	readonly url: string;
}

export const replayLogin = {
	user: "tck-replay",
	pass: "test",
	inboxPrefix: "_INBOX.replay",
};
