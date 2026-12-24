import { Auth, Authenticator } from "@nats-io/transport-node";
import { GuardedBrokerProbe } from "./guarded-broker-probe";

export function withLastCredentials(
	authenticator: Authenticator,
	probe: GuardedBrokerProbe,
): Authenticator {
	let last: Auth | undefined;

	function remember(auth: Auth): Auth {
		last = auth;
		return auth;
	}

	function lastAfter(cause: unknown): Auth {
		if (last === undefined) throw cause;

		probe.authenticatorFailed(cause);
		return last;
	}

	return (nonce, signal) => {
		try {
			const answer = authenticator(nonce, signal);

			return isPromised(answer)
				? answer.then(remember, lastAfter)
				: remember(answer);
		} catch (cause) {
			return lastAfter(cause);
		}
	};
}

function isPromised(answer: Auth | Promise<Auth>): answer is Promise<Auth> {
	return typeof answer === "object" && "then" in answer;
}
