import { DeniedError } from "./denied-error";

export function deniedStep(): Promise<never> {
	return Promise.reject(new DeniedError("denied"));
}
