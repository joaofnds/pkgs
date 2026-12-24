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
			const auth = authenticator(nonce, signal);

			return auth instanceof Promise
				? auth.then(remember, lastAfter)
				: remember(auth);
		} catch (cause) {
			return lastAfter(cause);
		}
	};
}
