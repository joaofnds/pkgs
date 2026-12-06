import { FlumeInstance, Subscription } from "@joaofnds/flume";
import { groupName } from "./redis-keys";

export type ConnectionRole = "control" | "publish" | "transaction";

export function connectionName(
	instance: FlumeInstance,
	role: ConnectionRole,
): string {
	return `flume:${instance.id}:${role}`;
}

export function deduplicationConnectionName(
	instance: FlumeInstance,
	index: number,
): string {
	return `flume:${instance.id}:publish:${index}`;
}

export function readingConnectionName(
	instance: FlumeInstance,
	sub: Subscription,
): string {
	return `flume:${instance.id}:read:${sub.topic.name}:${groupName(sub)}`;
}
