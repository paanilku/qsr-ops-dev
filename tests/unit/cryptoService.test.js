'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = 'test';

const {
  hashPassword,
  verifyPassword,
  hashPin,
  verifyPin,
  validatePasswordStrength,
  validatePinFormat,
  timingSafeEqualStr,
  slugify,
} = require('../../src/services/cryptoService');

test('validatePasswordStrength enforces strong password rules', () => {
  assert.equal(validatePasswordStrength('short').valid, false);
  assert.equal(validatePasswordStrength('alllowercase123!').valid, false);
  assert.equal(validatePasswordStrength('ALLUPPERCASE123!').valid, false);
  assert.equal(validatePasswordStrength('NoNumbersHere!!').valid, false);
  assert.equal(validatePasswordStrength('NoSpecialChar123').valid, false);
  assert.equal(validatePasswordStrength('StrongPass123!@#').valid, true);
});

test('hashPassword and verifyPassword work with bcryptjs', async () => {
  const hash = await hashPassword('StrongPass123!@#');
  assert.ok(hash.startsWith('$2'));
  assert.equal(await verifyPassword('StrongPass123!@#', hash), true);
  assert.equal(await verifyPassword('WrongPass123!@#', hash), false);
});

test('validatePinFormat enforces strictly 4 digits', () => {
  assert.equal(validatePinFormat('123').valid, false);
  assert.equal(validatePinFormat('12345').valid, false);
  assert.equal(validatePinFormat('12ab').valid, false);
  assert.equal(validatePinFormat('0429').valid, true);
});

test('hashPin and verifyPin work securely', async () => {
  const hash = await hashPin('4821');
  assert.ok(hash.startsWith('$2'));
  assert.equal(await verifyPin('4821', hash), true);
  assert.equal(await verifyPin('9999', hash), false);
});

test('timingSafeEqualStr compares strings safely', () => {
  assert.equal(timingSafeEqualStr('secret-123', 'secret-123'), true);
  assert.equal(timingSafeEqualStr('secret-123', 'secret-124'), false);
  assert.equal(timingSafeEqualStr('short', 'much-longer'), false);
});

test('slugify produces URL-safe organization slugs', () => {
  assert.equal(slugify('Acme Burger Co.!'), 'acme-burger-co');
});
