import { afterEach, describe, expect, it } from 'vitest';
import { defaultIsDangerousTool } from '@bantoh/gateway';
import { createBuiltinToolsFromEnv } from '../src/tools.js';

const ENV_KEYS = ['BANTOH_TOOLS', 'BANTOH_REA', 'BANTOH_REA_BIN', 'BANTOH_XPOST'] as const;
const saved = new Map<string, string | undefined>();
for (const k of ENV_KEYS) saved.set(k, process.env[k]);

afterEach(() => {
  for (const k of ENV_KEYS) {
    const v = saved.get(k);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('REA ツールの承認分類と Gateway 配線', () => {
  it('rea.* は全件承認制（REA 自体に承認機構が無いため）', () => {
    expect(defaultIsDangerousTool('rea.analyze_javascript')).toBe(true);
    expect(defaultIsDangerousTool('rea.open_binary')).toBe(true);
    expect(defaultIsDangerousTool('rea.inspect_artifact')).toBe(true);
    expect(defaultIsDangerousTool('rea.result_view')).toBe(true);
    expect(defaultIsDangerousTool('rea.list_tools')).toBe(true);
  });

  it('BANTOH_REA=1 で BANTOH_TOOLS なしでも rea ツールが配線される', () => {
    delete process.env.BANTOH_TOOLS;
    process.env.BANTOH_REA = '1';
    process.env.BANTOH_REA_BIN = '/bin/true';
    const tools = createBuiltinToolsFromEnv();
    expect(tools).toBeDefined();
    expect(Object.keys(tools ?? {})).toContain('rea.analyze_javascript');
    expect(Object.keys(tools ?? {})).not.toContain('shell.run');
  });

  it('BANTOH_XPOST=1 のみで xpost.* の実行器が返る', () => {
    delete process.env.BANTOH_TOOLS;
    delete process.env.BANTOH_REA;
    process.env.BANTOH_XPOST = '1';
    const tools = createBuiltinToolsFromEnv();
    expect(typeof tools?.['xpost.tweet']).toBe('function');
    expect(typeof tools?.['xpost.replies']).toBe('function');
    expect(Object.keys(tools ?? {}).every((name) => name.startsWith('xpost.'))).toBe(true);
  });

  it('3つのフラグがすべて無ければ従来どおり undefined', () => {
    delete process.env.BANTOH_TOOLS;
    delete process.env.BANTOH_REA;
    delete process.env.BANTOH_XPOST;
    expect(createBuiltinToolsFromEnv()).toBeUndefined();
  });
});
