import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";

export interface PortContract<Port> {
	readonly name: string;
	readonly members: Readonly<Record<keyof Port, "function">>;
}

export function validatePort<Port>(
	field: string,
	implementation: unknown,
	{ name: port, members }: PortContract<Port>,
): void {
	if (typeof implementation !== "object" || implementation === null) {
		throw new InvalidFlumeConfigurationError({
			field,
			requirement: `an object implementing ${port}`,
		});
	}

	for (const member of Object.keys(members)) {
		if (typeof Reflect.get(implementation, member) === "function") continue;

		throw new InvalidFlumeConfigurationError({
			field: `${field}.${member}`,
			requirement: `a function, which ${port} declares`,
		});
	}
}
