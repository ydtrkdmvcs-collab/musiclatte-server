import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createAutomationHTTPClient } from '../../tools/verification/automation-http-client.js';

afterEach(() => vi.unstubAllGlobals());

it('retries a briefly held file as the same submission', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'musiclatte-automation-client-')));
  const credentialPath = join(root, 'credential.json');
  writeFileSync(credentialPath, '{"username":"demo-user","password":"synthetic"}', { mode: 0o600 });
  const submitted: string[] = [];
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    if (input.endsWith('/session'))
      return Response.json(
        { csrfToken: 'synthetic' },
        { status: 201, headers: { 'set-cookie': 'session=synthetic' } },
      );
    submitted.push(String(init.body));
    return submitted.length === 1
      ? Response.json(
          {
            schemaVersion: 1,
            job: null,
            admissionResults: [
              { trackId: 'track-1', status: 'rejected', jobItemId: null, reason: 'file_busy' },
            ],
          },
          { status: 422 },
        )
      : Response.json({ accepted: true }, { status: 202 });
  });
  const client = await createAutomationHTTPClient({
    api: 'https://music.example/api/v1',
    origin: 'https://music.example',
    upstream: 'https://upstream.example',
    credentialPath,
    libraryId: 'music',
    fixtureTitle: 'Synthetic title',
  });
  await expect(
    client.json('/metadata-jobs', { operationId: 'stable-operation' }, 202),
  ).resolves.toEqual({ accepted: true });
  expect(submitted).toEqual([submitted[0], submitted[0]]);
  expect(JSON.parse(submitted[0]!)).toEqual({ operationId: 'stable-operation' });
});
