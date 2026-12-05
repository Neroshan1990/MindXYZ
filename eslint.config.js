import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/coverage/**',
      'test-results/**',
      'playwright-report/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: [
      'packages/server/**/*.ts',
      '*.{js,ts}',
      'packages/*/*.config.ts',
      'packages/web/pwa/*.ts',
      'packages/web/scripts/*.mjs',
      'packages/server/trace/*.mjs',
      'packages/server/test/fixtures/**/*.mjs',
      'e2e/**/*.{ts,mjs}',
    ],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['packages/web/pwa/sw.js'],
    languageOptions: { globals: globals.serviceworker },
  },
  {
    files: ['packages/web/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', ignoreRestSiblings: true },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
);
