import { FlumeInstance, Subscription } from "@joaofnds/flume/adapter";

import { groupName } from "./redis-keys";

export type ConnectionRole = "control" | "publish" | "transaction";

export function connectionName(
	instance: FlumeInstance,
	role: ConnectionRole,
): string {
	return nameOf(instance, role);
}

export function deduplicationConnectionName(
	instance: FlumeInstance,
	index: number,
): string {
	return nameOf(instance, `publish:${index}`);
}

export function readingConnectionName(
	instance: FlumeInstance,
	sub: Subscription,
): string {
	return nameOf(instance, `read:${sub.topic.name}:${groupName(sub)}`);
}

function nameOf(instance: FlumeInstance, purpose: string): string {
	return `flume:${instance.id}:${purpose}`;
}
