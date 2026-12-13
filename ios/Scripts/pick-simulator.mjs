// 画面撮影に使う iOS シミュレーターの UDID を選ぶ（ios/Scripts/capture-screens.sh）。
// 使い方: xcrun simctl list devices available -j | node ios/Scripts/pick-simulator.mjs [destination]
// destination は xcodebuild の -destination の形式。id= か name=（任意で OS=）を指定できる。
// 指定しなければ、iOS 26 以降の最新ランタイムの iPhone を選ぶ（Pro・Pro Max 以外の Pro を優先）。
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const runtimeVersion = key => {
  const match = key.match(/SimRuntime\.iOS-([\d-]+)$/);
  return match ? match[1].split('-').map(Number) : null;
};
const compare = (a, b) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0);
  }
  return 0;
};

export function parseDestination(destination) {
  return Object.fromEntries((destination ?? '').split(',').filter(Boolean).map(part => {
    const index = part.indexOf('=');
    return index < 0 ? [part.trim(), ''] : [part.slice(0, index).trim(), part.slice(index + 1).trim()];
  }));
}

export function pickSimulator({ devices }, destination) {
  const runtimes = Object.keys(devices ?? {}).map(key => ({ key, version: runtimeVersion(key) }))
    .filter(({ version }) => version).sort((a, b) => compare(b.version, a.version));
  const all = runtimes.flatMap(({ key, version }) => (devices[key] ?? []).map(device => ({ ...device, runtime: key, version })));
  const fields = parseDestination(destination);
  if (fields.id) {
    const device = all.find(device => device.udid === fields.id);
    if (!device) throw new Error(`指定したシミュレーター（id=${fields.id}）がありません。`);
    return device;
  }
  if (fields.name) {
    const os = fields.OS && fields.OS !== 'latest' ? fields.OS.split('.').map(Number) : null;
    const device = all.find(device => device.name === fields.name && (!os || compare(device.version, os) === 0));
    if (!device) throw new Error(`指定したシミュレーター（name=${fields.name}${fields.OS ? `, OS=${fields.OS}` : ''}）がありません。`);
    return device;
  }
  if (destination) throw new Error(`撮影には id= か name= で端末を指定してください: ${destination}`);
  const isPhone = device => /\.iPhone-/.test(device.deviceTypeIdentifier ?? '') || /^iPhone\b/.test(device.name);
  for (const { key, version } of runtimes) {
    if (version[0] < 26) continue;
    const phones = all.filter(device => device.runtime === key && isPhone(device));
    const phone = phones.find(device => / Pro$/.test(device.name)) ?? phones[0];
    if (phone) return phone;
  }
  throw new Error('iOS 26 以降の iPhone シミュレーターがありません。');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const device = pickSimulator(JSON.parse(readFileSync(0, 'utf8')), process.argv[2]);
    console.error(`撮影する端末: ${device.name}（${device.runtime}）`);
    console.log(device.udid);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
