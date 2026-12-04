import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";

export type PortMembers<Port> = Record<keyof Port, "required" | "optional">;

export function validatePort<Port>(
	field: string,
	port: string,
	implementation: unknown,
	members: PortMembers<Port>,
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
