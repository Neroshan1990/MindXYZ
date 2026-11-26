import type { StreamParser } from '@codemirror/language';
import type { Extension } from '@codemirror/state';

export type LanguageId =
  | 'javascript'
  | 'typescript'
  | 'jsx'
  | 'tsx'
  | 'json'
  | 'html'
  | 'css'
  | 'markdown'
  | 'python'
  | 'xml'
  | 'yaml'
  | 'java'
  | 'kotlin'
  | 'groovy'
  | 'rust'
  | 'go'
  | 'cpp'
  | 'sql'
  | 'toml'
  | 'dockerfile'
  | 'shell'
  | 'properties'
  | 'cmake'
  | 'ruby'
  | 'protobuf'
  | 'powershell'
  | 'plain';

export const LANGUAGE_LABELS: Record<LanguageId, string> = {
  javascript: 'JavaScript',
  typescript: 'TypeScript',
  jsx: 'JavaScript React',
  tsx: 'TypeScript React',
  json: 'JSON',
  html: 'HTML',
  css: 'CSS',
  markdown: 'Markdown',
  python: 'Python',
  xml: 'XML',
  yaml: 'YAML',
  java: 'Java',
  kotlin: 'Kotlin',
  groovy: 'Groovy',
  rust: 'Rust',
  go: 'Go',
  cpp: 'C/C++',
  sql: 'SQL',
  toml: 'TOML',
  dockerfile: 'Dockerfile',
  shell: 'Shell',
  properties: 'Properties',
  cmake: 'CMake',
  ruby: 'Ruby',
  protobuf: 'Protobuf',
  powershell: 'PowerShell',
  plain: 'Plain text',
};

/** Exact file names (lower-cased), mostly build and config files without a telling extension. */
const BY_NAME: Record<string, LanguageId> = {
  dockerfile: 'dockerfile',
  containerfile: 'dockerfile',
  makefile: 'shell',
  gnumakefile: 'shell',
  'cmakelists.txt': 'cmake',
  jenkinsfile: 'groovy',
  vagrantfile: 'ruby',
  gemfile: 'ruby',
  rakefile: 'ruby',
  podfile: 'ruby',
  pipfile: 'toml',
  'cargo.lock': 'toml',
  'poetry.lock': 'toml',
  'uv.lock': 'toml',
  'go.mod': 'go',
  'go.sum': 'plain',
  gradlew: 'shell',
  mvnw: 'shell',
  '.bashrc': 'shell',
  '.bash_profile': 'shell',
  '.profile': 'shell',
  '.zshrc': 'shell',
  '.gitignore': 'shell',
  '.dockerignore': 'shell',
  '.npmignore': 'shell',
  '.gitattributes': 'properties',
  '.editorconfig': 'properties',
  '.npmrc': 'properties',
  '.yarnrc': 'properties',
  '.prettierrc': 'json',
  '.eslintrc': 'json',
  '.babelrc': 'json',
  '.swcrc': 'json',
  '.nvmrc': 'plain',
};

const BY_EXT: Record<string, LanguageId> = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  webmanifest: 'json',
  html: 'html',
  htm: 'html',
  vue: 'html',
  svelte: 'html',
  css: 'css',
  scss: 'css',
  less: 'css',
  md: 'markdown',
  markdown: 'markdown',
  mdx: 'markdown',
  py: 'python',
  pyi: 'python',
  xml: 'xml',
  xsd: 'xml',
  xsl: 'xml',
  svg: 'xml',
  plist: 'xml',
  csproj: 'xml',
  fsproj: 'xml',
  props: 'xml',
  targets: 'xml',
  yml: 'yaml',
  yaml: 'yaml',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  groovy: 'groovy',
  gradle: 'groovy',
  rs: 'rust',
  go: 'go',
  c: 'cpp',
  h: 'cpp',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  sql: 'sql',
  toml: 'toml',
  dockerfile: 'dockerfile',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  mk: 'shell',
  properties: 'properties',
  ini: 'properties',
  cfg: 'properties',
  conf: 'properties',
  env: 'properties',
  cmake: 'cmake',
  rb: 'ruby',
  proto: 'protobuf',
  ps1: 'powershell',
  psm1: 'powershell',
};

/** Pick a language from a file path. Pure, so it is unit-tested without loading CodeMirror. */
export function detectLanguage(filePath: string): LanguageId {
  const name = (filePath.split('/').pop() ?? '').toLowerCase();
  const exact = BY_NAME[name];
  if (exact) return exact;
  // Variants such as Dockerfile.dev, .env.local, Makefile.am
  if (name.startsWith('dockerfile') || name.startsWith('containerfile')) return 'dockerfile';
  if (name === '.env' || name.startsWith('.env.')) return 'properties';
  if (name.startsWith('makefile')) return 'shell';
  if (name.startsWith('tsconfig') && name.endsWith('.json')) return 'json';
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? (BY_EXT[name.slice(dot + 1)] ?? 'plain') : 'plain';
}

/** Lazily load the CodeMirror support for a language, so each one is its own chunk. */
export async function loadLanguage(id: LanguageId): Promise<Extension> {
  const legacy = async (load: () => Promise<StreamParser<unknown>>) => {
    const [{ StreamLanguage }, mode] = await Promise.all([import('@codemirror/language'), load()]);
    return StreamLanguage.define(mode);
  };
  switch (id) {
    case 'javascript':
      return (await import('@codemirror/lang-javascript')).javascript();
    case 'typescript':
      return (await import('@codemirror/lang-javascript')).javascript({ typescript: true });
    case 'jsx':
      return (await import('@codemirror/lang-javascript')).javascript({ jsx: true });
    case 'tsx':
      return (await import('@codemirror/lang-javascript')).javascript({
        jsx: true,
        typescript: true,
      });
    case 'json':
      return (await import('@codemirror/lang-json')).json();
    case 'html':
      return (await import('@codemirror/lang-html')).html();
    case 'css':
      return (await import('@codemirror/lang-css')).css();
    case 'markdown':
      return (await import('@codemirror/lang-markdown')).markdown();
    case 'python':
      return (await import('@codemirror/lang-python')).python();
    case 'xml':
      return (await import('@codemirror/lang-xml')).xml();
    case 'yaml':
      return (await import('@codemirror/lang-yaml')).yaml();
    case 'java':
      return (await import('@codemirror/lang-java')).java();
    case 'rust':
      return (await import('@codemirror/lang-rust')).rust();
    case 'go':
      return (await import('@codemirror/lang-go')).go();
    case 'cpp':
      return (await import('@codemirror/lang-cpp')).cpp();
    case 'sql':
      return (await import('@codemirror/lang-sql')).sql();
    case 'kotlin':
      return legacy(async () => (await import('@codemirror/legacy-modes/mode/clike')).kotlin);
    case 'groovy':
      return legacy(async () => (await import('@codemirror/legacy-modes/mode/groovy')).groovy);
    case 'toml':
      return legacy(async () => (await import('@codemirror/legacy-modes/mode/toml')).toml);
    case 'dockerfile':
      return legacy(
        async () => (await import('@codemirror/legacy-modes/mode/dockerfile')).dockerFile,
      );
    case 'shell':
      return legacy(async () => (await import('@codemirror/legacy-modes/mode/shell')).shell);
    case 'properties':
      return legacy(
        async () => (await import('@codemirror/legacy-modes/mode/properties')).properties,
      );
    case 'cmake':
      return legacy(async () => (await import('@codemirror/legacy-modes/mode/cmake')).cmake);
    case 'ruby':
      return legacy(async () => (await import('@codemirror/legacy-modes/mode/ruby')).ruby);
    case 'protobuf':
      return legacy(async () => (await import('@codemirror/legacy-modes/mode/protobuf')).protobuf);
    case 'powershell':
      return legacy(
        async () => (await import('@codemirror/legacy-modes/mode/powershell')).powerShell,
      );
    case 'plain':
      return [];
  }
}
