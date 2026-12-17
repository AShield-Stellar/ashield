import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gleif } from '../src/gleif.ts';

test('live GLEIF lookups', { skip: process.env.LIVE !== '1' }, async () => {
  const g = gleif();
  assert.equal((await g.lookupLei('506700GE1G29325QX363')).status, 'FOUND_ACTIVE');
  assert.equal((await g.directParent('7ZW8QJWVPR4P1J1KQY45')).kind, 'parent');
});
