import { deliveryCases } from "./cases/delivery-cases";
import { lifecycleCases } from "./cases/lifecycle-cases";
import { redeliveryCases } from "./cases/redelivery-cases";
import { routingCases } from "./cases/routing-cases";

export const contractCases = {
	...deliveryCases,
	...lifecycleCases,
	...redeliveryCases,
	...routingCases,
};

export type ContractCaseName = keyof typeof contractCases;
