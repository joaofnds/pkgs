import { OnBackgroundEvent } from "../../src";

export const PASSWORD_RESET = "password.reset";

/** Listens for an event, but no module provides it. */
export class UnprovidedListener {
	@OnBackgroundEvent(PASSWORD_RESET, { job: { attempts: 1 } })
	sendEmail() {}
}
