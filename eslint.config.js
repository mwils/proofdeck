import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/node_modules/**', '**/dist/**', 'eslint.config.js'] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    // Example apps are plain browser JavaScript served to a sandboxed frame, outside any TypeScript project.
    files: ['examples/apps/**/*.js'],
    ...tseslint.configs.disableTypeChecked,
    languageOptions: {
      ...tseslint.configs.disableTypeChecked.languageOptions,
      sourceType: 'module',
      globals: { window: 'readonly', document: 'readonly', setTimeout: 'readonly', console: 'readonly' },
    },
  },
  {
    // The daemon is headless and the web app holds no source of truth:
    // neither may reach into the other, and vendor agent SDKs stay behind AgentRunner.
    files: ['packages/daemon/src/**'],
    rules: {
      'no-restricted-imports': ['error', { patterns: ['react', 'react-dom', '@proofdeck/web*'] }],
    },
  },
);
