import { describe, expect, it } from 'vitest';
import { parseClientMessage } from '../src';

describe('parseClientMessage', () => {
  it('accepts a valid ping', () => {
    expect(parseClientMessage('{"type":"ping","id":1}')).toEqual({
      ok: true,
      message: { type: 'ping', id: 1 },
    });
  });

  it('rejects malformed JSON', () => {
    expect(parseClientMessage('{nope')).toEqual({ ok: false, error: 'Invalid JSON' });
  });

  it('rejects unknown message types', () => {
    expect(parseClientMessage('{"type":"rm -rf"}').ok).toBe(false);
  });

  it('rejects out-of-range terminal sizes', () => {
    expect(parseClientMessage('{"type":"term:create","cols":0,"rows":24}').ok).toBe(false);
  });
});
