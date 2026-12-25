import antfu from '@antfu/eslint-config'

export default antfu(
  {
    typescript: true,
    ignores: ['docs/**', 'dist/**', 'macos/**'],
  },
  {
    name: 'sayori/effect-boundaries',
    rules: {
      // Schema.TaggedError<...>()(...) is a class factory, not construction or throwing.
      'unicorn/throw-new-error': 'off',
      // TypeScript checks real value redeclarations; allow Effect companion `const X = Schema...` + `type X` pairs.
      'ts/no-redeclare': 'off',
      'test/no-import-node-test': 'error',
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'node:test', message: 'Use @effect/vitest for Effect-aware tests.' },
            { name: 'vitest', message: 'Use @effect/vitest for Effect-aware tests.' },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'MemberExpression[object.name="Context"][property.name="Tag"]',
          message: 'Use Context.Service for Effect v4 service definitions.',
        },
        {
          selector: 'MemberExpression[object.name="Effect"][property.name=/^(asVoid|catchAllCause|ignore|serviceOption)$/]',
          message: 'Use the Effect-native safer pattern instead of this obsolete Effect member.',
        },
      ],
    },
  },
)
