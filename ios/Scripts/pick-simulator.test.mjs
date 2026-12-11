import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDestination, pickSimulator } from './pick-simulator.mjs';

const type = name => `com.apple.CoreSimulator.SimDeviceType.${name.replace(/[ ()]+/g, '-').replace(/-$/, '')}`;
const device = (name, udid) => ({ name, udid, deviceTypeIdentifier: type(name) });
const list = {
  devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-18-5': [device('iPhone 16 Pro', 'OLD')],
    'com.apple.CoreSimulator.SimRuntime.iOS-26-0': [device('iPhone 17', 'A'), device('iPhone 17 Pro', 'B')],
    'com.apple.CoreSimulator.SimRuntime.iOS-26-2': [
      device('iPad Pro 13-inch (M5)', 'I'), device('iPhone 17 Pro Max', 'C'), device('iPhone 17 Pro', 'D')],
    'com.apple.CoreSimulator.SimRuntime.watchOS-26-0': [device('Apple Watch Series 11 (46mm)', 'W')],
  },
};

test('自動選択では最新の iOS ランタイムの iPhone を選び、Pro を優先する', () => {
  assert.equal(pickSimulator(list).udid, 'D');
});

test('名前が数字で始まらない iPhone も、端末の種類で選べる', () => {
  const se = { devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-0': [
    device('iPad Air 11-inch (M3)', 'I'), { name: 'iPhone SE (3rd generation)', udid: 'SE', deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-SE-3rd-generation' }] } };
  assert.equal(pickSimulator(se).udid, 'SE');
});

test('id= と name=（OS= 付きを含む）で指定した端末の UDID を返す', () => {
  assert.equal(pickSimulator(list, 'platform=iOS Simulator,id=B').udid, 'B');
  assert.equal(pickSimulator(list, 'platform=iOS Simulator,name=iPhone 17 Pro').udid, 'D');
  assert.equal(pickSimulator(list, 'platform=iOS Simulator,name=iPhone 17 Pro,OS=26.0').udid, 'B');
  assert.equal(pickSimulator(list, 'platform=iOS Simulator,name=iPhone 17 Pro,OS=latest').udid, 'D');
});

test('見つからない端末や、端末を特定できない指定はエラーにする', () => {
  assert.throws(() => pickSimulator(list, 'platform=iOS Simulator,id=NONE'), /id=NONE/);
  assert.throws(() => pickSimulator(list, 'platform=iOS Simulator,name=iPhone 99'), /iPhone 99/);
  assert.throws(() => pickSimulator(list, 'generic/platform=iOS Simulator'), /id= か name=/);
  assert.throws(() => pickSimulator({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-18-5': [device('iPhone 16', 'X')] } }), /iOS 26/);
});

test('destination の値に = を含んでも分けられる', () => {
  assert.deepEqual(parseDestination('platform=iOS Simulator,name=a=b'), { platform: 'iOS Simulator', name: 'a=b' });
});
