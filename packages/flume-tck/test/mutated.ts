import { ContractCase } from "../src/contract-case";
import { Mutant } from "./mutant";

export type MutatedCase = readonly [string, Mutant, ContractCase];

export function mutated<Name extends string>(
	mutants: Record<Name, Mutant>,
	cases: Record<Name, ContractCase>,
): readonly MutatedCase[] {
	return (Object.keys(mutants) as Name[]).map((name) => [
		name,
		mutants[name],
		cases[name],
	]);
}
