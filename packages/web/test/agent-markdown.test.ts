import { describe, expect, it } from 'vitest';
import { fenceLanguage, hostOf, safeHref, workspacePathOf } from '../src/agent/markdownUtil';

describe('fenceLanguage', () => {
  it.each([
    ['ts', 'typescript'],
    ['TypeScript', 'typescript'],
    ['tsx', 'tsx'],
    ['js', 'javascript'],
    ['bash', 'shell'],
    ['sh', 'shell'],
    ['console', 'shell'],
    ['py', 'python'],
    ['python', 'python'],
    ['json', 'json'],
    ['yml', 'yaml'],
    ['dockerfile', 'dockerfile'],
    ['Dockerfile', 'dockerfile'],
    ['golang', 'go'],
    ['c++', 'cpp'],
    ['pwsh', 'powershell'],
    ['ts {1,3}', 'typescript'],
    ['diff', 'plain'],
    ['text', 'plain'],
    ['', 'plain'],
    [undefined, 'plain'],
    ['nonsense', 'plain'],
  ])('%s -> %s', (tag, lang) => {
    expect(fenceLanguage(tag)).toBe(lang);
  });
});

describe('workspacePathOf', () => {
  it.each([
    ['src/a.ts', { path: 'src/a.ts' }],
    ['./src/a.ts', { path: 'src/a.ts' }],
    ['package.json', { path: 'package.json' }],
    ['agent.txt', { path: 'agent.txt' }],
    ['README.md', { path: 'README.md' }],
    ['Dockerfile', { path: 'Dockerfile' }],
    ['.env.example', { path: '.env.example' }],
    ['.gitignore', { path: '.gitignore' }],
    [
      'packages/server/src/agent/service.ts:42',
      { path: 'packages/server/src/agent/service.ts', line: 42 },
    ],
    ['src/a.ts:12:5', { path: 'src/a.ts', line: 12 }],
    ['src/a.ts#L7', { path: 'src/a.ts', line: 7 }],
    ['src/a.ts#L7-L9', { path: 'src/a.ts', line: 7 }],
    ['deploy/x.conf', { path: 'deploy/x.conf' }],
  ])('%s is a file', (text, ref) => {
    expect(workspacePathOf(text)).toEqual(ref);
  });

  it.each([
    'git status',
    'npm',
    'pnpm',
    'useState',
    'a b.ts',
    'https://example.com/a.ts',
    '1.14.0',
    'e.g.',
    'packages/server/src/',
    '../etc/passwd.txt',
    'src/../a.ts',
    '/etc/hosts.conf',
    '@mindxyz/shared',
    'foo()',
    '--force',
    '',
  ])('%j is not a file', (text) => {
    expect(workspacePathOf(text)).toBeNull();
  });
});

describe('safeHref', () => {
  it('opens web and mail links in a new tab', () => {
    expect(safeHref('https://example.com/a?b=1')).toEqual({
      kind: 'external',
      url: 'https://example.com/a?b=1',
    });
    expect(safeHref('http://localhost:3000/')).toEqual({
      kind: 'external',
      url: 'http://localhost:3000/',
    });
    expect(safeHref('mailto:a@example.com')).toEqual({
      kind: 'external',
      url: 'mailto:a@example.com',
    });
  });

  it('opens relative workspace paths in the editor', () => {
    expect(safeHref('src/a.ts')).toEqual({ kind: 'path', path: 'src/a.ts' });
    expect(safeHref('./src/a.ts#L3')).toEqual({ kind: 'path', path: 'src/a.ts', line: 3 });
    expect(safeHref('my%20file.ts')).toBeNull();
  });

  it.each([
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    ' javascript:alert(1)',
    'data:text/html,<b>x</b>',
    'file:///etc/passwd',
    'vbscript:x',
    '//evil.example/a.ts',
    '#section',
    'https://',
    '',
    null,
    undefined,
  ])('refuses %j', (href) => {
    expect(safeHref(href)).toBeNull();
  });
});

describe('hostOf', () => {
  it('names the host, or nothing', () => {
    expect(hostOf('https://img.example.com/x.png?leak=1')).toBe('img.example.com');
    expect(hostOf('not a url')).toBe('');
    expect(hostOf(undefined)).toBe('');
  });
});
