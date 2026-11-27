import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { toProviderError } from '../src/agent/anthropic';

const apiError = (status: number, message: string) =>
  Anthropic.APIError.generate(
    status,
    { type: 'error', error: { type: 'invalid_request_error', message } },
    undefined,
    new Headers(),
  );

describe('Anthropic errors as the user sees them', () => {
  it('shows the API sentence, not the JSON body', () => {
    const e = toProviderError(apiError(400, 'max_tokens: must be at most 128000'));
    expect(e.kind).toBe('fatal');
    expect(e.message).toBe('Anthropic API error 400: max_tokens: must be at most 128000');
  });

  it('says plainly when the account has no credits', () => {
    const e = toProviderError(
      apiError(
        400,
        'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing.',
      ),
    );
    expect(e.message).toMatch(/no API credits left.*Plans & Billing/);
  });

  it('a rejected key points to Settings; a dropped connection is retried; Stop is not an error', () => {
    expect(toProviderError(apiError(401, 'invalid x-api-key')).message).toMatch(
      /Settings → API keys/,
    );
    expect(
      toProviderError(new Anthropic.APIConnectionError({ message: 'socket hang up' })).kind,
    ).toBe('retry');
    expect(toProviderError(new Anthropic.APIUserAbortError()).kind).toBe('aborted');
    expect(toProviderError(new SyntaxError('Unexpected token')).kind).toBe('retry');
  });
});
