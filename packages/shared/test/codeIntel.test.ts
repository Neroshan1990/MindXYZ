import { describe, expect, it } from 'vitest';
import {
  CODE_INTEL_LANGUAGES,
  CODE_INTEL_PROFILES,
  CodeIntelValues,
  DEFAULT_CODE_INTEL,
  describeSelection,
  formatMb,
  formatRange,
  memoryEstimate,
  memoryNeeded,
  profileFit,
  profileOf,
  profileValues,
  valueNote,
  type CodeIntelMachine,
  type CodeIntelValues as Values,
} from '../src/codeIntel';

const machine = (totalMb: number, cores = 8, installed = true): CodeIntelMachine => ({
  totalMb,
  cores,
  servers: Object.fromEntries(
    CODE_INTEL_LANGUAGES.map((l) => [l, installed ? `/usr/bin/${l}-server` : null]),
  ) as CodeIntelMachine['servers'],
});

const texts = (v: Values, m?: CodeIntelMachine) =>
  describeSelection(v, m).warnings.map((w) => `${w.level}: ${w.text}`);

describe('code intelligence profiles', () => {
  it('every profile is valid and recognised as itself; Balanced is the default', () => {
    for (const id of CODE_INTEL_PROFILES) {
      const v = profileValues(id);
      expect(CodeIntelValues.parse(v)).toEqual(v);
      expect(profileOf(v)).toBe(id);
    }
    expect(profileOf(DEFAULT_CODE_INTEL)).toBe('balanced');
  });

  it('any edited value makes it Custom; editing it back finds the profile again', () => {
    const v = profileValues('balanced');
    expect(profileOf({ ...v, maxServers: 4 })).toBe('custom');
    expect(profileOf({ ...v, languages: ['typescript', 'python'] })).toBe('custom');
    expect(profileOf({ ...v, idleStopMinutes: null })).toBe('custom');
    // Same languages in another order are the same selection.
    expect(profileOf({ ...v, languages: ['web', 'python', 'typescript'] })).toBe('balanced');
  });

  it('code execution is a trust choice: not part of a profile, and kept when one is chosen', () => {
    const trusted = { ...profileValues('balanced'), codeExecution: true };
    expect(profileOf(trusted)).toBe('balanced');
    expect(profileValues('maximum', trusted).codeExecution).toBe(true);
    for (const id of CODE_INTEL_PROFILES) expect(profileValues(id).codeExecution).toBe(false);
  });

  it('the schema rejects bad values and puts languages in a fixed order without repeats', () => {
    const base = profileValues('balanced');
    expect(CodeIntelValues.safeParse({ ...base, maxServers: 0 }).success).toBe(false);
    expect(CodeIntelValues.safeParse({ ...base, memoryCapMb: 100 }).success).toBe(false);
    expect(CodeIntelValues.safeParse({ ...base, engine: 'turbo' }).success).toBe(false);
    expect(CodeIntelValues.safeParse({ ...base, languages: ['cobol'] }).success).toBe(false);
    expect(CodeIntelValues.safeParse({ ...base, idleStopMinutes: 0 }).success).toBe(false);
    const parsed = CodeIntelValues.parse({ ...base, languages: ['rust', 'python', 'rust'] });
    expect(parsed.languages).toEqual(['python', 'rust']);
  });
});

describe('memory estimates', () => {
  it('grow from Off to Maximum, with the needs to match', () => {
    const rows = CODE_INTEL_PROFILES.map((id) => {
      const v = profileValues(id);
      return [id, formatRange(memoryEstimate(v)), memoryNeeded(v)];
    });
    expect(rows).toEqual([
      ['off', 'none', 0],
      ['lite', '30 MB–120 MB', 1024],
      ['balanced', '700 MB–2.3 GB', 4096],
      ['performance', '2.1 GB–10 GB', 16_384],
      ['maximum', '2.2 GB–10 GB', 16_384],
    ]);
  });

  it('count only the servers that can run at once, each held under the memory cap', () => {
    const v: Values = {
      ...profileValues('performance'),
      maxServers: 2,
      memoryCapMb: 2048,
      preciseIndex: 'off',
    };
    // The two largest (Rust, C/C++) at 2 GB each, plus the graph.
    expect(memoryEstimate(v)).toEqual({ typical: 30 + 700 + 500, worst: 120 + 2048 + 2048 });
  });

  it('formats sizes in MB below 1000 and GB above', () => {
    expect([formatMb(120), formatMb(1536), formatMb(10_400)]).toEqual([
      '120 MB',
      '1.5 GB',
      '10 GB',
    ]);
  });
});

describe('describeSelection', () => {
  it('lists the drawbacks of each profile', () => {
    expect(describeSelection(profileValues('off')).drawbacks[0]).toMatch(/searches by text/);
    expect(describeSelection(profileValues('lite')).drawbacks[0]).toMatch(/matched by name/);
    expect(describeSelection(profileValues('balanced')).drawbacks).toEqual([
      'First use of a language waits for its server.',
      'Bash, Go, Rust and C/C++ off.',
    ]);
    expect(describeSelection(profileValues('maximum')).drawbacks).toEqual(
      expect.arrayContaining([
        'Servers for every language start at project open.',
        'Rust or C/C++ alone can use 2–4 GB.',
        'Indexing on every save slows builds.',
        'Servers never stop.',
      ]),
    );
    const custom = { ...profileValues('balanced'), maxServers: 2 };
    expect(describeSelection(custom).runs).toBe(
      'Graph + servers for TypeScript, Python and web files',
    );
    expect(describeSelection(custom).drawbacks).toContain('A 3rd language stops one.');
  });

  it('warns about rust-analyzer under a 2 GB cap and about code execution', () => {
    const v: Values = {
      ...profileValues('balanced'),
      languages: ['rust'],
      maxServers: 1,
      codeExecution: true,
    };
    expect(texts(v)).toEqual([
      expect.stringMatching(/^warn: rust-analyzer usually needs 2 GB.*1\.5 GB cap/),
      expect.stringMatching(/^warn: Language servers may run project code/),
    ]);
    expect(texts({ ...v, memoryCapMb: 2048, codeExecution: false })).toEqual([]);
  });

  it('says which options have no effect', () => {
    const lite = { ...profileValues('lite'), languages: ['python' as const], agentErrors: true };
    expect(texts(lite)).toEqual([
      'info: Without language servers, languages and errors for the agent have no effect.',
    ]);
    expect(texts({ ...profileValues('balanced'), languages: [] })[0]).toMatch(/^warn: No language/);
    expect(texts({ ...profileValues('balanced'), maxServers: 5 })[0]).toMatch(
      /^info: Only 3 languages.*limit of 5/,
    );
    const webOnly: Values = { ...profileValues('balanced'), languages: ['web'], maxServers: 1 };
    expect(texts({ ...webOnly, preciseIndex: 'idle' })).toEqual([
      expect.stringMatching(/^info: None of the selected languages has a precise indexer/),
    ]);
  });

  it('checks the worst case against the machine: over half warns, over three quarters is danger', () => {
    const balanced = profileValues('balanced'); // worst 2400 MB
    expect(texts(balanced, machine(8192))).toEqual([]);
    expect(texts(balanced, machine(4096))).toEqual([
      expect.stringMatching(/^warn: The worst case, 2\.3 GB, is over half of the 4 GB/),
    ]);
    expect(texts(balanced, machine(3000))[0]).toMatch(/^danger: .*three quarters/);
    // Danger sorts first.
    const r = describeSelection({ ...balanced, codeExecution: true }, machine(2048));
    expect(r.warnings.map((w) => w.level)).toEqual(['danger', 'warn']);
  });

  it('warns about indexing on 2 cores or fewer and about servers that are not installed', () => {
    const perf = profileValues('performance');
    expect(texts(perf, machine(65_536, 2))).toEqual([
      expect.stringMatching(/^warn: Precise indexing on 2 cores/),
    ]);
    const max = profileValues('maximum');
    expect(texts(max, machine(65_536, 1))).toEqual([
      expect.stringMatching(/^warn: Precise indexing on 1 core /),
      expect.stringMatching(/^warn: With 1 core, servers at normal priority/),
    ]);
    const m = machine(65_536);
    m.servers.go = null;
    m.servers.rust = null;
    expect(texts(perf, m)).toEqual([
      'info: Not installed: Go (gopls), Rust (rust-analyzer). Until one is, those languages stay on the code graph.',
    ]);
    // Lite starts no servers, so missing ones do not matter.
    expect(texts(profileValues('lite'), machine(4096, 1, false))).toEqual([]);
  });
});

describe('profileFit and notes', () => {
  it('greys out profiles too big for the machine, with the reason', () => {
    const m = machine(7800);
    const fits = CODE_INTEL_PROFILES.map((id) => profileFit(id, m).fits);
    expect(fits).toEqual([true, true, true, false, false]);
    expect(profileFit('performance', m).reason).toBe('Needs about 16 GB; this machine has 7.6 GB.');
    expect(profileFit('off', machine(256)).fits).toBe(true);
    // A 16 GB machine that reports 15.5 GB still fits.
    expect(profileFit('maximum', machine(15_872)).fits).toBe(true);
    expect(profileFit('balanced', machine(3500)).fits).toBe(false);
  });

  it('has a gives and costs note for every field', () => {
    for (const id of CODE_INTEL_PROFILES) {
      const v = { ...profileValues(id), codeExecution: id === 'maximum' };
      for (const field of Object.keys(v) as (keyof Values)[]) {
        const note = valueNote(field, v);
        expect(note.gives.length, `${id}.${field}`).toBeGreaterThan(5);
        expect(note.costs.length, `${id}.${field}`).toBeGreaterThan(3);
      }
    }
    expect(valueNote('memoryCapMb', profileValues('balanced')).costs).toMatch(/restart often/);
  });
});
