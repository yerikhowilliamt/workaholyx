// @ts-check
import eslint from '@eslint/js';
import next from '@next/eslint-plugin-next';
import { defineConfig } from 'eslint/config';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export default defineConfig(
  {
    ignores: [
      '**/node_modules/',
      '**/dist/',
      '**/build/',
      '**/coverage/',
      'docs/',
      // Generated Prisma client (apps/api/prisma/schema.prisma, generator output).
      'apps/api/src/generated/',
      // Next.js output, and the declaration file it writes beside the sources.
      '**/.next/',
      '**/next-env.d.ts',
      // Playwright output.
      '**/test-results/',
      '**/playwright-report/',
    ],
  },
  eslint.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // NestJS modules are empty classes carrying a decorator.
      '@typescript-eslint/no-extraneous-class': ['error', { allowWithDecorator: true }],
    },
  },
  {
    files: ['apps/web/src/**/*.{ts,tsx}'],
    extends: [next.configs['core-web-vitals'], reactHooks.configs.flat.recommended],
    settings: { next: { rootDir: 'apps/web' } },
  },
  {
    // The API client sends the version, reads the answer's code and drops late answers.
    files: ['apps/web/src/**/*.{ts,tsx}'],
    ignores: ['apps/web/src/lib/api/client.ts'],
    rules: {
      'no-restricted-globals': [
        'error',
        { name: 'fetch', message: 'Use request() of src/lib/api/client.ts.' },
      ],
      'no-restricted-properties': [
        'error',
        ...['window', 'globalThis', 'self'].map((object) => ({
          object,
          property: 'fetch',
          message: 'Use request() of src/lib/api/client.ts.',
        })),
      ],
    },
  },
  {
    // Another tab can have signed in somebody else, and a change would be made in their name.
    files: ['apps/web/src/**/*.{ts,tsx}'],
    ignores: [
      // Each of these signs a person in or out, checks the account itself, or sends at most an email
      // again. Name a file, never a folder: a new file in it must meet this rule.
      'apps/web/src/lib/session/session.ts',
      'apps/web/src/components/google-button.tsx',
      'apps/web/src/app/(auth)/check-email/check-email.tsx',
      'apps/web/src/app/(auth)/forgot-password/forgot-password-form.tsx',
      'apps/web/src/app/(auth)/register/register-form.tsx',
      'apps/web/src/app/(auth)/reset-password/reset-password.tsx',
      'apps/web/src/app/(auth)/sign-in/sign-in-form.tsx',
      'apps/web/src/app/(auth)/verify-email/verify-email.tsx',
      'apps/web/src/app/(app)/settings/password-form.tsx',
      'apps/web/src/app/(app)/settings/google/google-link.tsx',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "CallExpression[callee.name=/^request(Answer)?$/][arguments.0.value!='GET']:not(CallExpression[callee.name='change'] *)",
          message: 'Send a change inside change(…) of useChange() (src/lib/session/change.ts).',
        },
      ],
    },
  },
  {
    // Config files are not part of any tsconfig, so type-aware rules cannot run on them.
    files: ['**/*.{js,mjs,cjs}'],
    extends: [tseslint.configs.disableTypeChecked],
  },
);
