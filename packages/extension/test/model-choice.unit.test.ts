import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadRoleConfiguration, resolveProfileModel } from '@dokana/extension';

await test('an unavailable explicit profile model must not fall back to the host', () => {
  const profile = {
    ...loadRoleConfiguration().root,
    model: { provider: 'missing', id: 'requested' },
  };
  assert.throws(
    () => resolveProfileModel(profile, { id: 'foreground' }, () => undefined),
    /model not found: missing\/requested/u,
  );
});
