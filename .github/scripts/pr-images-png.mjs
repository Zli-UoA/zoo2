import {crc32, inflateSync} from 'node:zlib';

function paeth(a, b, c) {
  const p = a + b - c;
  const x = Math.abs(p - a), y = Math.abs(p - b), z = Math.abs(p - c);
  return x <= y && x <= z ? a : y <= z ? b : c;
}

// 撮影用の非インターレース RGB(A) のみ。未知の形式や破損は変更として残す。
function decode(data, budget) {
  const parts = [];
  let width, height, channels, size;
  for (let i = 8, chunks = 0; i + 12 <= data.length && ++chunks <= 4096;) {
    const length = data.readUInt32BE(i);
    const end = i + 8 + length;
    if (end + 4 > data.length || crc32(data.subarray(i + 4, end)) !== data.readUInt32BE(end)) return;
    const type = data.toString('latin1', i + 4, i + 8);
    const body = data.subarray(i + 8, end);
    if (i === 8) {
      if (type !== 'IHDR' || length !== 13 || body[8] !== 8 || body[10] || body[11] || body[12]) return;
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      channels = body[9] === 6 ? 4 : body[9] === 2 ? 3 : 0;
      if (!channels || !width || !height || width > 8192 || height > 8192 || width * height > 8_000_000) return;
      size = (width * channels + 1) * height;
      if (size > budget.remaining) return;
      budget.remaining -= size;
    } else if (type === 'IDAT') {
      parts.push(body);
    } else if (type === 'IEND') {
      if (length || end + 4 !== data.length || !parts.length) return;
      const bytes = inflateSync(Buffer.concat(parts), {maxOutputLength: size});
      if (bytes.length !== size) return;
      const stride = width * channels + 1;
      for (let row = 0; row < size; row += stride) {
        const filter = bytes[row];
        if (filter > 4) return;
        if (!filter) continue;
        for (let j = row + 1; j < row + stride; j++) {
          const left = j > row + channels ? bytes[j - channels] : 0;
          const up = row ? bytes[j - stride] : 0;
          const diagonal = row && j > row + channels ? bytes[j - stride - channels] : 0;
          bytes[j] += filter === 1 ? left : filter === 2 ? up :
            filter === 3 ? (left + up) >> 1 : paeth(left, up, diagonal);
        }
      }
      return {width, height, channels, bytes};
    } else if (type === 'tRNS' || type === 'acTL' || /^[A-Z]/.test(type)) return;
    i = end + 4;
  }
}

export function visuallyEqual(before, after, budget) {
  try {
    const a = decode(before, budget);
    if (!a) return false;
    const b = decode(after, budget);
    if (!b || a.width !== b.width || a.height !== b.height || a.channels !== b.channels) return false;
    let changed = 0, i = 0;
    for (let y = 0; y < a.height; y++) {
      i++; // 行頭のフィルター番号
      for (let x = 0; x < a.width; x++, i += a.channels) {
        for (let k = 0; k < a.channels; k++) {
          if (a.bytes[i + k] === b.bytes[i + k]) continue;
          if (++changed * 1000 >= a.width * a.height) return false;
          break;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}
