import { ContractCase } from "../src/contract-case";
import { Mutant } from "./mutant";

export type MutatedCase = readonly [string, Mutant, ContractCase];

export function mutated<Name extends string>(
	mutants: Record<Name, Mutant>,
	cases: Record<Name, ContractCase>,
): readonly MutatedCase[] {
	const casesByName: Readonly<Record<string, ContractCase>> = cases;

	return Object.entries<Mutant>(mutants).map(([name, mutant]) => [
		name,
		mutant,
		casesByName[name],
	]);
}
