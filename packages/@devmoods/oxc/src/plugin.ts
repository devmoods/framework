// `import type`: with an inline `type`, `import {} from 'oxlint/plugins-dev'`
// stays in the output, and every lint run would load the RuleTester.
// oxlint-disable-next-line import/consistent-type-specifier-style
import type { RuleTester } from 'oxlint/plugins-dev';

/** A lint rule, as oxlint's JS plugins take it. */
export type Rule = Parameters<RuleTester['run']>[1];

/** An argument made only of string literals, so no outside text gets in. */
function isLiteral(node: { type: string } & Record<string, any>): boolean {
  switch (node.type) {
    case 'Literal':
      return typeof node.value === 'string';
    case 'TemplateLiteral':
      return node.expressions.length === 0;
    case 'ConditionalExpression':
      return isLiteral(node.consequent) && isLiteral(node.alternate);
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
      return isLiteral(node.expression);
    default:
      return false;
  }
}

const sqlRawLiteral: Rule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Only string literals in sql.raw(), so values from users do not end up in the SQL.',
    },
    messages: {
      literal:
        'sql.raw() puts the text in the SQL as it is. Give a string literal, or put the value in the sql`` template, or use sql.identifier() or sql.literal(). If the text is safe, disable the rule on this line and say why.',
    },
    schema: [],
  },
  create(context) {
    return {
      CallExpression(node) {
        const callee = node.callee;
        if (
          callee.type !== 'MemberExpression' ||
          callee.computed ||
          callee.object.type !== 'Identifier' ||
          callee.object.name !== 'sql' ||
          callee.property.type !== 'Identifier' ||
          callee.property.name !== 'raw'
        ) {
          return;
        }
        const [argument] = node.arguments;
        if (
          argument &&
          argument.type !== 'SpreadElement' &&
          isLiteral(argument)
        ) {
          return;
        }
        context.report({ node, messageId: 'literal' });
      },
    };
  },
};

/**
 * True if the code runs when the module is imported: it is not in a function,
 * not in the initializer of an instance field, which runs on `new`, and not
 * in a type (`typeof config`). A function that is called at once runs too.
 */
function runsAtImport(node: { parent?: unknown }): boolean {
  let current = node as { type: string; parent?: any; static?: boolean };
  let child = current;

  while (current.parent) {
    child = current;
    current = current.parent;
    switch (current.type) {
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        // Called at once: `(() => config.PORT)()`
        if (
          current.parent?.type === 'CallExpression' &&
          current.parent.callee === current
        ) {
          break;
        }
        return false;
      case 'FunctionDeclaration':
      case 'TSTypeQuery':
        return false;
      case 'PropertyDefinition':
      case 'AccessorProperty':
        if (
          !current.static &&
          (current as { value?: unknown }).value === child
        ) {
          return false;
        }
        break;
    }
  }
  return true;
}

const noConfigAtImport: Rule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'No reads of config from @devmoods/config when a module is imported, as tools import it before loadConfig().',
    },
    messages: {
      atImport:
        '`{{name}}` is read when the module is imported. Tools import it before loadConfig(), and the read throws then. Read it in a function.',
    },
    schema: [],
  },
  create(context) {
    return {
      ImportDeclaration(node) {
        if (
          node.source.value !== '@devmoods/config' ||
          node.importKind === 'type'
        ) {
          return;
        }
        for (const variable of context.sourceCode.getDeclaredVariables(node)) {
          const definition = variable.defs[0];
          if (
            definition?.node.type !== 'ImportSpecifier' ||
            definition.node.importKind === 'type' ||
            definition.node.imported.type !== 'Identifier' ||
            definition.node.imported.name !== 'config'
          ) {
            continue;
          }
          for (const reference of variable.references) {
            const identifier = reference.identifier;
            if (
              identifier.parent?.type === 'ExportSpecifier' ||
              !runsAtImport(identifier)
            ) {
              continue;
            }
            context.report({
              node: identifier,
              messageId: 'atImport',
              data: { name: variable.name },
            });
          }
        }
      },
    };
  },
};

type CreateRule = Extract<Rule, { create: unknown }>;
type Context = Parameters<CreateRule['create']>[0];
type Visitor = ReturnType<CreateRule['create']>;
type NodeOf<K extends keyof Visitor> = Parameters<NonNullable<Visitor[K]>>[0];
type Sibling =
  | NodeOf<'Program'>['body'][number]
  | NodeOf<'ClassBody'>['body'][number];

/** Calls check() with each two statements or class members in a row. */
function eachPair(check: (prev: Sibling, next: Sibling) => void): Visitor {
  const pairs = (body: readonly Sibling[]) => {
    for (let i = 1; i < body.length; i++) {
      check(body[i - 1]!, body[i]!);
    }
  };
  return {
    Program: (node) => pairs(node.body),
    BlockStatement: (node) => pairs(node.body),
    StaticBlock: (node) => pairs(node.body),
    TSModuleBlock: (node) => pairs(node.body),
    SwitchCase: (node) => pairs(node.consequent),
    ClassBody: (node) => pairs(node.body),
  };
}

/**
 * Reports `next` if there is no blank line between it and `prev`. The fix
 * only adds a blank line: after `prev` and the comments on its last line, so
 * a comment above `next` stays with it, and with the line ending of the
 * line before. If `next` starts on the line `prev` ends on, it does not fix,
 * as Oxfmt puts it on a line of its own.
 */
function requireBlankLine(
  context: Context,
  prev: Sibling,
  next: Sibling,
  messageId: string,
) {
  const { sourceCode } = context;
  // The comments after `prev`.
  const comments = sourceCode.getCommentsBefore(next);
  // The last line with code or a comment on it, with no blank line before.
  let line = prev.loc.end.line;

  for (const comment of comments) {
    if (comment.loc.start.line > line + 1) {
      return;
    }
    line = Math.max(line, comment.loc.end.line);
  }
  if (next.loc.start.line > line + 1) {
    return;
  }

  let end = prev.loc.end.line;

  for (const comment of comments) {
    if (comment.loc.start.line !== end) {
      break;
    }
    end = comment.loc.end.line;
  }
  context.report({
    node: next,
    messageId,
    fix:
      next.loc.start.line > end
        ? (fixer) => {
            const index = sourceCode.getIndexFromLoc({
              line: end + 1,
              column: 0,
            });
            const text = sourceCode.text;
            const eol =
              text.slice(index - 2, index) === '\r\n'
                ? '\r\n'
                : text.charAt(index - 1);
            return fixer.insertTextBeforeRange([index, index], eol);
          }
        : undefined,
  });
}

/** The declaration in `export` and `export default`. */
function unexported(node: Sibling) {
  return (node.type === 'ExportNamedDeclaration' ||
    node.type === 'ExportDefaultDeclaration') &&
    node.declaration
    ? node.declaration
    : node;
}

type Expression = NodeOf<'ExpressionStatement'>['expression'];

// These use `if`, not `switch`: switch-exhaustiveness-check wants a case for
// each type of node.
function isFunction(node: Expression | null | undefined): boolean {
  while (
    node?.type === 'TSAsExpression' ||
    node?.type === 'TSSatisfiesExpression' ||
    node?.type === 'TSNonNullExpression' ||
    node?.type === 'ParenthesizedExpression'
  ) {
    node = node.expression;
  }
  return (
    node?.type === 'ArrowFunctionExpression' ||
    node?.type === 'FunctionExpression'
  );
}

/** The name of a class member, as it is in the code. */
function memberName(
  context: Context,
  member: NodeOf<'MethodDefinition'>,
): string {
  const key = context.sourceCode.getText(member.key);
  return `${member.static ? 'static ' : ''}${member.computed ? `[${key}]` : key}`;
}

/**
 * For a function, the name it shares with the overloads or the getter or
 * setter that go with it, or null. Undefined if it is not a function.
 */
function functionGroup(
  context: Context,
  node: Sibling,
): string | null | undefined {
  const inner = unexported(node);
  if (
    inner.type === 'FunctionDeclaration' ||
    inner.type === 'TSDeclareFunction'
  ) {
    return inner.id ? inner.id.name : null;
  }
  if (
    inner.type === 'ArrowFunctionExpression' ||
    inner.type === 'FunctionExpression'
  ) {
    return null;
  }
  if (inner.type === 'VariableDeclaration') {
    return inner.declarations.length === 1 &&
      isFunction(inner.declarations[0]!.init)
      ? null
      : undefined;
  }
  if (
    inner.type === 'MethodDefinition' ||
    inner.type === 'TSAbstractMethodDefinition'
  ) {
    return memberName(context, inner);
  }
  if (
    inner.type === 'PropertyDefinition' ||
    inner.type === 'TSAbstractPropertyDefinition' ||
    inner.type === 'AccessorProperty' ||
    inner.type === 'TSAbstractAccessorProperty'
  ) {
    return isFunction(inner.value) ? null : undefined;
  }
  return undefined;
}

const isMultiline = (node: Sibling) => node.loc.start.line < node.loc.end.line;

const paddingBetweenFunctions: Rule = {
  meta: {
    type: 'layout',
    docs: {
      description:
        'A blank line between two functions or methods when one of them has more than one line.',
    },
    fixable: 'whitespace',
    messages: {
      blankLine: 'Put a blank line between these functions.',
    },
    schema: [],
  },
  create(context) {
    return eachPair((prev, next) => {
      const prevGroup = functionGroup(context, prev);
      const nextGroup = functionGroup(context, next);
      if (
        prevGroup === undefined ||
        nextGroup === undefined ||
        (prevGroup !== null && prevGroup === nextGroup) ||
        (!isMultiline(prev) && !isMultiline(next))
      ) {
        return;
      }
      requireBlankLine(context, prev, next, 'blankLine');
    });
  },
};

function isLoop(node: Sibling): boolean {
  while (node.type === 'LabeledStatement') {
    node = node.body;
  }
  return (
    node.type === 'ForStatement' ||
    node.type === 'ForInStatement' ||
    node.type === 'ForOfStatement' ||
    node.type === 'WhileStatement' ||
    node.type === 'DoWhileStatement'
  );
}

const paddingBeforeLoops: Rule = {
  meta: {
    type: 'layout',
    docs: {
      description: 'A blank line between variable declarations and a loop.',
    },
    fixable: 'whitespace',
    messages: {
      blankLine: 'Put a blank line between the declarations and the loop.',
    },
    schema: [],
  },
  create(context) {
    return eachPair((prev, next) => {
      if (unexported(prev).type === 'VariableDeclaration' && isLoop(next)) {
        requireBlankLine(context, prev, next, 'blankLine');
      }
    });
  },
};

/**
 * Lint rules of our own. The shared config loads them as the `devmoods`
 * plugin.
 */
export const plugin: {
  meta: { name: string };
  rules: Record<
    | 'sql-raw-literal'
    | 'no-config-at-import'
    | 'padding-between-functions'
    | 'padding-before-loops',
    Rule
  >;
} = {
  meta: { name: 'devmoods' },
  rules: {
    'sql-raw-literal': sqlRawLiteral,
    'no-config-at-import': noConfigAtImport,
    'padding-between-functions': paddingBetweenFunctions,
    'padding-before-loops': paddingBeforeLoops,
  },
};

// oxlint loads a plugin from its default export.
// oxlint-disable-next-line import/no-default-export
export default plugin;
