import { ContractCase } from "../src/contract-case";
import { Mutant } from "./mutant";

export function mutated<Name extends string>(
	registry: Record<Name, Mutant>,
	cases: Record<Name, ContractCase>,
): [Name, Mutant, ContractCase][] {
	return (Object.keys(registry) as Name[]).map((name) => [
		name,
		registry[name],
		cases[name],
	]);
}
