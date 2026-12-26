const BOOLEAN =
	":matches(TSBooleanKeyword, TSLiteralType[literal.raw=/^(true|false)$/])";
const NOTHING = ":matches(TSUndefinedKeyword, TSNullKeyword)";
const KEYED_ENTRY =
	':matches(MemberExpression[computed=true][property.type!="Literal"], CallExpression[callee.property.name="get"][arguments.length=1][arguments.0.type!="Literal"])';
const LOADED_MODULE =
	':matches([init.callee.name=/^(require|consumerRequire)$/], [init.argument.type="ImportExpression"])';
const AMBIENT_MODULE = "/^(node:)?(timers(\\/promises)?|perf_hooks|crypto)$/";
const NEVER_AN_ERROR =
	':matches(Literal, TemplateLiteral, TaggedTemplateExpression, ObjectExpression, ArrayExpression, ArrowFunctionExpression, FunctionExpression, BinaryExpression, UnaryExpression, UpdateExpression, Identifier[name="undefined"])';
const TEST_CALL =
	"CallExpression:matches([callee.name=/^(test|it)$/], [callee.object.name=/^(test|it)$/], [callee.callee.object.name=/^(test|it)$/], [callee.callee.object.object.name=/^(test|it)$/])";
const BRANCH =
	":matches(IfStatement, SwitchStatement, TryStatement, ConditionalExpression, ForStatement, ForOfStatement, ForInStatement, WhileStatement, DoWhileStatement)";
const ONE_PATH =
	"Give each path a test or a table row of its own, and put a repeated step behind a named helper.";

function refuses(message, ...selectors) {
	return {
		meta: { type: "suggestion", schema: [] },
		create: (context) =>
			Object.fromEntries(
				selectors.map((selector) => [
					selector,
					(node) => context.report({ node, message }),
				]),
			),
	};
}

function returnsNothingOrValue(declaration) {
	return [
		`${declaration} > .returnType > TSUnionType > ${NOTHING}`,
		`${declaration} > .returnType > TSTypeReference[typeName.name="Promise"] > TSTypeParameterInstantiation > TSUnionType > ${NOTHING}`,
	];
}

export default {
	meta: { name: "house" },
	rules: {
		"ambient-module": refuses(
			"Reach time and randomness through an injected port.",
			`ImportExpression[source.value=${AMBIENT_MODULE}]`,
			`CallExpression[callee.name="require"][arguments.0.value=${AMBIENT_MODULE}]`,
		),
		"ambient-time-and-randomness": refuses(
			"Reach time and randomness through an injected port.",
			'MemberExpression[object.name="Date"][property.name="now"]',
			'NewExpression[callee.name="Date"][arguments.length=0]',
			'CallExpression[callee.name="Date"]',
			'MemberExpression[object.name="AbortSignal"][property.name="timeout"]',
			'MemberExpression[object.name="Math"][property.name="random"]',
		),
		"awaited-value-has-a-name": refuses(
			"Name the awaited value first, so the wait and the use are read one at a time.",
			":matches(AwaitExpression.object, AwaitExpression.callee, AwaitExpression.tag)",
			"ConditionalExpression > AwaitExpression.test",
			":matches(BinaryExpression, LogicalExpression, UnaryExpression, SpreadElement, TSAsExpression, TSSatisfiesExpression, TSNonNullExpression) > AwaitExpression",
		),
		"boolean-parameter": refuses(
			"Take a named mode or a labeled option instead of a boolean, so the call site says which path it takes.",
			`:matches(.params, .parameter) > TSTypeAnnotation > ${BOOLEAN}`,
			`:matches(.params, .parameter) > TSTypeAnnotation > TSUnionType > ${BOOLEAN}`,
			`:matches(AssignmentPattern.params, AssignmentPattern.parameter) > .left > TSTypeAnnotation > ${BOOLEAN}`,
			`:matches(AssignmentPattern.params, AssignmentPattern.parameter) > .left > TSTypeAnnotation > TSUnionType > ${BOOLEAN}`,
			":matches(AssignmentPattern.params, AssignmentPattern.parameter) > Literal.right[raw=/^(true|false)$/]",
		),
		"copy-with-array-from": refuses(
			"Copy or convert with Array.from, since a reader has to work out what a lone spread is for.",
			"ArrayExpression[elements.length=1] > SpreadElement",
		),
		"evolving-type": refuses(
			"Give the variable a type, since without one its type changes with each assignment.",
			"VariableDeclaration:not(.left):not([declare=true]) > VariableDeclarator[init=null]:not([id.typeAnnotation])",
			'VariableDeclarator[init.type="ArrayExpression"][init.elements.length=0]:not([id.typeAnnotation])',
			'VariableDeclarator[init.type="Literal"][init.raw="null"]:not([id.typeAnnotation])',
		),
		"if-with-an-else-has-braces": refuses(
			"Put braces on both branches, since a statement added below one without them looks conditional and always runs.",
			"IfStatement[alternate] > :not(BlockStatement).consequent",
			"IfStatement > :not(BlockStatement, IfStatement).alternate",
		),
		"import-shows-its-cycle": refuses(
			"Import the type without the type keyword, since import/no-cycle doesn't follow an import that holds only types.",
			`ImportDeclaration[importKind="type"][source.value=/^\\./]`,
			`ImportDeclaration[source.value=/^\\./]:has(> ImportSpecifier[importKind="type"]):not(:has(> :matches(ImportDefaultSpecifier, ImportSpecifier[importKind!="type"])))`,
		),
		"maybe-names-what-may-be-missing": refuses(
			"Name what may be missing with maybe, such as maybeEntry, or return a named outcome when undefined stands for one.",
			...returnsNothingOrValue("FunctionDeclaration[id.name!=/^maybe[A-Z]/]"),
			...returnsNothingOrValue(
				'MethodDefinition[kind="method"][key.name!=/^maybe[A-Z]/] > FunctionExpression',
			),
		),
		"one-field-is-read-from-its-object": refuses(
			"Read the one field from its object, such as log.type, so each use shows where the value comes from.",
			`VariableDeclarator:not(${LOADED_MODULE}) > ObjectPattern.id[properties.length=1] > Property`,
			`VariableDeclarator:not(${LOADED_MODULE}) > .id ObjectPattern[properties.length=1] > Property`,
			"AssignmentExpression > ObjectPattern.left[properties.length=1] > Property",
			"AssignmentExpression > .left ObjectPattern[properties.length=1] > Property",
		),
		"table-entry-has-no-default": refuses(
			"Read the entry into a constant and return early when it is undefined, since a default hides that the table lacks the key.",
			`LogicalExpression[operator!="&&"] > ${KEYED_ENTRY}.left`,
			`LogicalExpression[operator!="&&"] > ChainExpression.left > ${KEYED_ENTRY}`,
			`LogicalExpression[operator="??"] > :not(CallExpression).left ${KEYED_ENTRY}`,
			`LogicalExpression[operator="??"] > CallExpression.left > .callee ${KEYED_ENTRY}`,
		),
		"throw-is-an-error": refuses(
			"Throw an Error, since any other value reaches its catch without a stack.",
			`ThrowStatement > ${NEVER_AN_ERROR}`,
			`ThrowStatement > LogicalExpression > ${NEVER_AN_ERROR}`,
		),
		"void-is-only-returned": refuses(
			"Write undefined, since void only says that nobody reads what a function returns.",
			":not(.returnType) > TSUnionType > TSVoidKeyword",
			"TSTypeAnnotation:not(.returnType) > TSVoidKeyword",
		),
		"case-has-one-path": refuses(ONE_PATH, BRANCH),
		"test-body-has-one-path": refuses(ONE_PATH, `${TEST_CALL} ${BRANCH}`),
		"test-file-holds-only-tests": refuses(
			"Declare the helper or the double in a file of its own among the package's test utilities, or inline the call in the assertion, so the test file holds only its tests.",
			":matches(FunctionDeclaration, ClassDeclaration)",
			"VariableDeclarator > :matches(ArrowFunctionExpression, FunctionExpression, ClassExpression).init",
			"ObjectExpression > Property[method=true]",
		),
	},
};
