import { describe, expect, it } from 'vitest';
import { detectLanguage } from '../src/editor/languages';

describe('detectLanguage', () => {
  it.each([
    ['package.json', 'json'],
    ['tsconfig.base.json', 'json'],
    ['src/app.tsx', 'tsx'],
    ['src/index.ts', 'typescript'],
    ['vite.config.mjs', 'javascript'],
    ['pom.xml', 'xml'],
    ['build.gradle', 'groovy'],
    ['settings.gradle.kts', 'kotlin'],
    ['Cargo.toml', 'toml'],
    ['Cargo.lock', 'toml'],
    ['pyproject.toml', 'toml'],
    ['go.mod', 'go'],
    ['Makefile', 'shell'],
    ['Dockerfile', 'dockerfile'],
    ['deploy/Dockerfile.prod', 'dockerfile'],
    ['docker-compose.yml', 'yaml'],
    ['.github/workflows/ci.yaml', 'yaml'],
    ['.env', 'properties'],
    ['.env.local', 'properties'],
    ['gradle.properties', 'properties'],
    ['CMakeLists.txt', 'cmake'],
    ['Gemfile', 'ruby'],
    ['.gitignore', 'shell'],
    ['README.md', 'markdown'],
    ['scripts/build.sh', 'shell'],
    ['LICENSE', 'plain'],
    ['notes.unknownext', 'plain'],
  ])('%s -> %s', (file, lang) => {
    expect(detectLanguage(file)).toBe(lang);
  });
});
