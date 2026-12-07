import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";

export type PortMembers<Port> = Record<keyof Port, "required" | "optional">;

/** A port as configuration validation names it, with the presence of each of its members. */
export interface PortContract<Port> {
	readonly name: string;
	readonly members: PortMembers<Port>;
}

export function validatePort<Port>(
	field: string,
	implementation: unknown,
	{ name: port, members }: PortContract<Port>,
): void {
	if (typeof implementation !== "object" || implementation === null)
		throw new InvalidFlumeConfigurationError({
			field,
			requirement: `an object implementing ${port}`,
		});
	for (const [member, presence] of Object.entries(members)) {
		const value: unknown = Reflect.get(implementation, member);
		if (typeof value === "function") continue;
		if (presence === "optional" && value === undefined) continue;

		throw new InvalidFlumeConfigurationError({
			field: `${field}.${member}`,
			requirement: `a function, since ${port} declares it ${presence}`,
		});
	}
}
