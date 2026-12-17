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

/**
 * Lint rules for code on express-extras. The shared config loads them as the
 * `devmoods` plugin.
 */
export const plugin: {
  meta: { name: string };
  rules: Record<'sql-raw-literal' | 'no-config-at-import', Rule>;
} = {
  meta: { name: 'devmoods' },
  rules: {
    'sql-raw-literal': sqlRawLiteral,
    'no-config-at-import': noConfigAtImport,
  },
};

// oxlint loads a plugin from its default export.
// oxlint-disable-next-line import/no-default-export
export default plugin;
