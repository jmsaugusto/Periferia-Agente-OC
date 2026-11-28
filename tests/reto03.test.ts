import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

test('demo.ts ejecuta los 6 casos reales con idempotencia y confirmaciones', () => {
  const out = execFileSync('npx', ['tsx', 'demo.ts'], { encoding: 'utf8', shell: true });
  assert.match(out, /\[OK\] sol-001 crea OC/);
  assert.match(out, /\[OK\] sol-001 idempotente/);
  assert.match(out, /\[OK\] sol-002 bloqueada por RC1/);
  assert.match(out, /\[OK\] sol-003 bloqueada por RC2/);
  assert.match(out, /\[OK\] sol-004 pide confirmacion/);
  assert.match(out, /\[OK\] sol-005 retroactiva/);
  assert.match(out, /\[OK\] sol-006 requiere confirmacion/);
});
