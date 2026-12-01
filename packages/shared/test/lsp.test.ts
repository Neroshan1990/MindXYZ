import { describe, expect, it } from 'vitest';
import { CodeTrustRequest, lspFileType, lspPath, lspUri } from '../src/lsp';

describe('language server file types', () => {
  it('finds the server by extension, and by name for Dockerfiles and shell profiles', () => {
    const server = (p: string) => lspFileType(p)?.server ?? null;
    expect(server('src/a.ts')).toBe('typescript');
    expect(server('types/x.d.ts')).toBe('typescript');
    expect(server('App.JSX')).toBe('typescript');
    expect(server('tool/run.py')).toBe('python');
    expect(server('ci.yml')).toBe('yaml');
    expect(server('deploy/Dockerfile')).toBe('dockerfile');
    expect(server('Dockerfile.dev')).toBe('dockerfile');
    expect(server('Containerfile')).toBe('dockerfile');
    expect(server('home/.bashrc')).toBe('bash');
    expect(server('README.md')).toBeNull();
    expect(server('Makefile')).toBeNull();
    expect(server('.ts')).toBeNull();
  });

  it('gives each file type its Settings language and LSP language ID', () => {
    expect(lspFileType('a.tsx')).toEqual({
      server: 'typescript',
      language: 'typescript',
      languageId: 'typescriptreact',
    });
    expect(lspFileType('a.scss')).toEqual({ server: 'css', language: 'web', languageId: 'scss' });
    expect(lspFileType('a.sh')).toEqual({
      server: 'bash',
      language: 'bash',
      languageId: 'shellscript',
    });
  });
});

describe('browser URIs', () => {
  it('round-trip workspace paths, special characters included', () => {
    for (const p of ['a.ts', 'my dir/b c.ts', 'x/#y?.ts', 'ü/ñ.py', '']) {
      expect(lspPath(lspUri(p))).toBe(p);
    }
    expect(lspUri('my dir/b.ts')).toBe('file:///my%20dir/b.ts');
  });

  it('refuse anything that is not a workspace path', () => {
    expect(lspPath('file:///a/../../etc/passwd')).toBeNull();
    expect(lspPath('http://example.com/a.ts')).toBeNull();
    expect(lspPath('file:///%E0%A4%A')).toBeNull();
  });
});

describe('trust requests', () => {
  it('accept workspace-relative folders only', () => {
    const ok = (project: string) => CodeTrustRequest.safeParse({ project, trusted: true }).success;
    expect(['', 'proj', 'a/b'].map(ok)).toEqual([true, true, true]);
    expect(['/abs', '../up', 'a/../b', 'a\\b', 'a/'].map(ok)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
  });
});
