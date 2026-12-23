import { SetUp } from "./set-up";

export function failingClosesWith(error: unknown): SetUp {
	return (broker) => {
		broker.failClosesWith(error);
		return broker;
	};
}
