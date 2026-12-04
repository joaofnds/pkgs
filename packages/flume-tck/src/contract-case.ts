import { ContractFixture } from "./contract-fixture";

export type ContractCase = (fixture: ContractFixture) => Promise<void>;
