import { usernamePasswordAuthenticator } from "@nats-io/transport-node";

export function asUser(user: string) {
	return usernamePasswordAuthenticator(user, user);
}
