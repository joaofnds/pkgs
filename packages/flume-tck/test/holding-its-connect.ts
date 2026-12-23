import { SetUp } from "./set-up";

export const holdingItsConnect: SetUp = (broker) => {
	broker.holdConnects();

	return broker;
};
