// Per-kilometer splits from the original FIT file. Positions are never read out.
import { unzipSync } from "fflate";

const MAX_FIT_BYTES = 20_000_000;
const ELEVATION_STEP_M = 2; // ignore altimeter jitter below this

export interface Sample {
  t: number; // seconds
  distance: number; // meters since start
  hr?: number;
  altitude?: number;
}

export type Pause = [from: number, to: number];

interface Bucket {
  seconds: number;
  meters: number;
  hrSum: number;
  hrSeconds: number;
  up: number;
  down: number;
}

const empty = (): Bucket => ({ seconds: 0, meters: 0, hrSum: 0, hrSeconds: 0, up: 0, down: 0 });

function pausedBetween(pauses: Pause[], a: number, b: number): number {
  let total = 0;
  for (const [from, to] of pauses) total += Math.max(0, Math.min(b, to) - Math.max(a, from));
  return total;
}

const clock = (seconds: number) => {
  const s = Math.round(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

export function kmSplits(samples: Sample[], pauses: Pause[] = []) {
  const buckets: Bucket[] = [];
  const at = (km: number) => (buckets[km] ??= empty());
  let reference = samples[0]?.altitude;
  let meters = samples[0]?.distance ?? 0;

  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1]!;
    const cur = samples[i]!;
    const seconds = Math.max(0, cur.t - prev.t - pausedBetween(pauses, prev.t, cur.t));
    const next = Math.max(meters, cur.distance);
    const step = next - meters;
    let from = meters;
    // A step can cross a kilometer mark: share its time and heart rate between both kilometers.
    do {
      const km = Math.floor(from / 1000);
      const to = Math.min(next, (km + 1) * 1000);
      const share = step > 0 ? (to - from) / step : 1;
      const b = at(km);
      b.meters += to - from;
      b.seconds += seconds * share;
      if (cur.hr !== undefined) {
        b.hrSum += cur.hr * seconds * share;
        b.hrSeconds += seconds * share;
      }
      from = to;
    } while (from < next);
    meters = next;

    if (cur.altitude !== undefined) {
      reference ??= cur.altitude;
      const diff = cur.altitude - reference;
      if (Math.abs(diff) >= ELEVATION_STEP_M) {
        const b = at(Math.max(0, Math.ceil(meters / 1000) - 1));
        if (diff > 0) b.up += diff;
        else b.down -= diff;
        reference = cur.altitude;
      }
    }
  }

  const hasAltitude = samples.some((s) => s.altitude !== undefined);
  const splits = buckets
    .map((b, i) => ({ b, km: i + 1 }))
    .filter(({ b }) => b && b.meters >= 10)
    .map(({ b, km }) => ({
      km,
      meters: Math.round(b.meters),
      time: clock(b.seconds),
      pacePerKm: clock((b.seconds / b.meters) * 1000),
      avgHeartRate: b.hrSeconds > 0 ? Math.round(b.hrSum / b.hrSeconds) : null,
      elevationGainM: hasAltitude ? Math.round(b.up) : null,
      elevationLossM: hasAltitude ? Math.round(b.down) : null,
    }));

  return {
    totalMeters: Math.round(meters),
    movingTime: clock(buckets.reduce((sum, b) => sum + (b?.seconds ?? 0), 0)),
    splits,
  };
}

// A small FIT reader for just the two messages needed (record = 20, timer event = 21). The full
// FIT SDK is too slow for the 10 ms CPU limit of the free Workers plan.
interface Definition {
  global: number;
  little: boolean;
  size: number;
  fields: Map<number, [offset: number, size: number]>;
}

export function parseFit(fit: Uint8Array): { samples: Sample[]; pauses: Pause[] } {
  const view = new DataView(fit.buffer, fit.byteOffset, fit.byteLength);
  const headerSize = fit[0] ?? 0;
  if (fit.length < 14 || String.fromCharCode(...fit.subarray(8, 12)) !== ".FIT") throw new Error("Not a FIT file.");
  const end = Math.min(fit.length, headerSize + view.getUint32(4, true));

  const samples: Sample[] = [];
  const pauses: Pause[] = [];
  const definitions: Definition[] = [];
  let lastTime = 0;
  let stoppedAt: number | undefined;
  let pos = headerSize;

  while (pos < end) {
    const header = fit[pos++]!;
    const compressed = (header & 0x80) !== 0;

    if (!compressed && header & 0x40) {
      const little = fit[pos + 1] === 0;
      const global = view.getUint16(pos + 2, little);
      const count = fit[pos + 4]!;
      pos += 5;
      const fields: Definition["fields"] = new Map();
      let size = 0;
      for (let i = 0; i < count; i++, pos += 3) {
        fields.set(fit[pos]!, [size, fit[pos + 1]!]);
        size += fit[pos + 1]!;
      }
      if (header & 0x20) {
        const developer = fit[pos++]!;
        for (let i = 0; i < developer; i++, pos += 3) size += fit[pos + 1]!;
      }
      definitions[header & 0x0f] = { global, little, size, fields };
      continue;
    }

    const def = definitions[compressed ? (header >> 5) & 0x03 : header & 0x0f];
    if (!def) throw new Error("Damaged FIT file.");
    const base = pos;
    pos += def.size;
    if (pos > end) break;

    // Unsigned value of a field, or undefined if absent or marked invalid.
    const read = (num: number): number | undefined => {
      const field = def.fields.get(num);
      if (!field) return undefined;
      const [offset, size] = field;
      const at = base + offset;
      const value = size === 1 ? fit[at]! : size === 2 ? view.getUint16(at, def.little) : view.getUint32(at, def.little);
      return value === (size === 1 ? 0xff : size === 2 ? 0xffff : 0xffffffff) ? undefined : value;
    };

    let time = read(253);
    if (compressed) {
      const offset = header & 0x1f;
      time = lastTime - (lastTime % 32) + offset + (offset < lastTime % 32 ? 32 : 0);
    }
    if (time === undefined) continue;
    lastTime = time;

    if (def.global === 20) {
      const distance = read(5);
      if (distance === undefined) continue;
      const altitude = read(78) ?? read(2);
      samples.push({
        t: time,
        distance: distance / 100,
        hr: read(3),
        altitude: altitude === undefined ? undefined : altitude / 5 - 500,
      });
    } else if (def.global === 21 && read(0) === 0) {
      const type = read(1);
      if (type === 0) {
        if (stoppedAt !== undefined) pauses.push([stoppedAt, time]);
        stoppedAt = undefined;
      } else if (type !== undefined) stoppedAt ??= time;
    }
  }
  return { samples, pauses };
}

export function splitsFromZip(zip: Uint8Array) {
  const files = unzipSync(zip, { filter: (f) => /\.fit$/i.test(f.name) && f.originalSize <= MAX_FIT_BYTES });
  const fit = Object.values(files)[0];
  if (!fit) throw new Error("This activity has no FIT file (it may have been entered by hand or imported).");
  const { samples, pauses } = parseFit(fit);
  if (samples.length < 2) throw new Error("This activity has no distance data, so there are no kilometer splits.");
  return kmSplits(samples, pauses);
}
