import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { TopicSettings } from "../domain/topic-entry";

export function requireRetainingTopic({
	strategy,
}: Pick<TopicSettings, "strategy">): void {
	if (strategy !== "window") {
		throw new InvalidDeclarationError({
			field: "from",
			requirement:
				"new, or retained on a topic whose record entry holds the window strategy",
		});
	}
}
