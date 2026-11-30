import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";
import { redisDataCommands } from "../benchmark/bench-redis-user";

describe("packages/flume-redis/README.md", () => {
	it("grants the worker exactly what the qualification suites grant", async () => {
		const markdown = await readFile(
			join(__dirname, "../../flume-redis/README.md"),
			"utf8",
		);

		const granted = setUserArguments(markdown, "workerUsername");

		assert.deepEqual(
			granted.filter((argument) => argument.startsWith("+")).sort(),
			[...redisDataCommands].sort(),
		);
		assert.deepEqual(
			granted.filter((argument) => !argument.startsWith("+")),
			[
				"ACL",
				"SETUSER",
				"workerUsername",
				"reset",
				"on",
				">…",
				"addresses.aclPattern",
				"...addresses.parkingSelectors([member])",
				"(+xadd …)",
			],
		);
	});
});

function setUserArguments(markdown: string, username: string): string[] {
	const commands = markdown
		.split("```")
		.filter((_, index) => index % 2 === 1)
		.map((fence) =>
			ts.createSourceFile("fence.ts", fence, ts.ScriptTarget.ESNext, true),
		)
		.flatMap((source) => arraysNaming(source, username));
	assert.equal(
		commands.length,
		1,
		`one code block passes ${username} to Redis`,
	);

	return commands[0].elements.map(argumentText);
}

function argumentText(element: ts.Expression): string {
	if (ts.isStringLiteralLike(element)) return element.text;
	if (!ts.isTemplateExpression(element)) return element.getText();

	return [
		element.head.text,
		...element.templateSpans.map((span) => span.literal.text),
	].join("…");
}

function arraysNaming(
	node: ts.Node,
	username: string,
): ts.ArrayLiteralExpression[] {
	const nested = node
		.getChildren()
		.flatMap((child) => arraysNaming(child, username));
	const names =
		ts.isArrayLiteralExpression(node) &&
		node.elements.some(
			(element) => ts.isIdentifier(element) && element.text === username,
		);

	return names ? [node, ...nested] : nested;
}
