import { Auth, Authenticator } from "@nats-io/transport-node";
import { GuardedBrokerProbe } from "./guarded-broker-probe";

export function withLastCredentials(
	authenticator: Authenticator,
	probe: GuardedBrokerProbe,
): Authenticator {
	let last: Auth | undefined;

	return (nonce) => {
		try {
			last = authenticator(nonce);
		} catch (cause) {
			if (last === undefined) throw cause;

			probe.authenticatorFailed(cause);
		}

		return last;
	};
}
