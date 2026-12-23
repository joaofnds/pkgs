import { TopologyDriftObservation } from "../ports/probe";

export function chargeAttemptsDrift({
	declared,
	actual,
}: {
	readonly declared: number;
	readonly actual: number;
}): TopologyDriftObservation {
	return {
		topic: "orders",
		namespace: "billing",
		subscription: "charge",
		field: "maxAttempts",
		declared,
		actual,
	};
}
