// ESLint flat config for the whole monorepo.
// Lint rules catch bugs; formatting is Prettier's job, so formatting rules are turned off last.
import path from 'node:path';
import js from '@eslint/js';
import { defineConfig, globalIgnores, includeIgnoreFile } from 'eslint/config';
import prettier from 'eslint-config-prettier/flat';
import tseslint from 'typescript-eslint';

const gitignorePath = path.join(import.meta.dirname, '.gitignore');

export default defineConfig(
  // Never lint what git ignores (node_modules, build output, coverage...).
  includeIgnoreFile(gitignorePath, 'Files ignored by git'),
  globalIgnores(['pnpm-lock.yaml'], 'Generated files'),

  js.configs.recommended,

  // Type-aware rules: they use the TypeScript compiler, so they can catch things like
  // a promise that is never awaited, or a condition that is always true.
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        // Find the right tsconfig.json for each file automatically.
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Allow numbers in template strings: `${count} items` is clear and safe.
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
    },
  },

  // Plain JavaScript files (like this config) are not in any tsconfig, so skip type-aware rules.
  {
    files: ['**/*.js', '**/*.mjs', '**/*.cjs'],
    extends: [tseslint.configs.disableTypeChecked],
  },

  // Scripts run by mongosh (the MongoDB shell) inside Docker, which provides these globals.
  {
    files: ['docker/mongo/**/*.js'],
    languageOptions: {
      globals: { rs: 'readonly', db: 'readonly', print: 'readonly', sleep: 'readonly' },
    },
  },

  // The load test's runner, a Node script outside every package.
  {
    files: ['load/run.mjs'],
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
        fetch: 'readonly',
        setTimeout: 'readonly',
      },
    },
  },

  // Load test scenarios, run by k6 in its own JavaScript engine, which provides these.
  {
    files: ['load/scenarios/**/*.js'],
    languageOptions: {
      globals: {
        __ENV: 'readonly',
        __VU: 'readonly',
        __ITER: 'readonly',
        open: 'readonly',
        console: 'readonly',
      },
    },
  },

  // Mongoose declares plain option objects (SchemaTypeOptions) as classes, and aliases Date
  // as NativeDate, so this rule flags every schema field and even `new Date()` passed to a
  // model. Every hit in the API was a false positive caused by those declarations.
  {
    files: ['apps/api/**/*.ts'],
    rules: { '@typescript-eslint/no-unsafe-class-instance-assignment': 'off' },
  },

  // Raw MongoDB driver access skips Mongoose middleware, and with it the tenantScoped
  // plugin (ADR 0012). Only the database setup code in src/db/ may touch it.
  {
    files: ['apps/api/src/**/*.ts'],
    ignores: ['apps/api/src/db/**'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "MemberExpression[property.name='db'][object.property.name='connection']",
          message: 'Raw driver access bypasses tenant scoping (ADR 0012). Use a Mongoose model.',
        },
        {
          selector: "MemberExpression[property.name='collection']",
          message:
            'Raw collection access bypasses tenant scoping (ADR 0012). Use a Mongoose model.',
        },
      ],
    },
  },

  // Must come last: turns off every rule that would fight with Prettier's formatting.
  prettier,
);
