// Builds Ogg Opus files for the tests: real Ogg pages (capture pattern, header, segment table) holding an OpusHead and an OpusTags
// packet and then audio packets of 20 ms each. The audio bytes are filler: only the packets' first byte (their length) matters to
// the bot. The CRC is left at zero (the bot does not check it; a speech service would).

const SAMPLES_PER_PACKET = 960; // 20 ms at 48 kHz
const CELT_20_MS = 19 << 3; // configuration 19 (CELT, 20 ms), code 0: one frame

function page(packets: readonly Uint8Array[], granule: bigint, flags: number, sequence: number): Uint8Array {
  const lacing: number[] = [];
  for (const packet of packets) {
    let left = packet.length;
    while (left >= 255) {
      lacing.push(255);
      left -= 255;
    }
    lacing.push(left);
  }
  if (lacing.length > 255) throw new Error('Too many segments for one page.');
  const bodyLength = packets.reduce((sum, packet) => sum + packet.length, 0);
  const out = new Uint8Array(27 + lacing.length + bodyLength);
  const view = new DataView(out.buffer);
  out.set([0x4f, 0x67, 0x67, 0x53], 0); // "OggS"
  out[4] = 0; // version
  out[5] = flags;
  view.setBigInt64(6, granule, true);
  view.setUint32(14, 1, true); // serial number
  view.setUint32(18, sequence, true);
  out[26] = lacing.length;
  out.set(lacing, 27);
  let at = 27 + lacing.length;
  for (const packet of packets) {
    out.set(packet, at);
    at += packet.length;
  }
  return out;
}

function opusHead(): Uint8Array {
  const head = new Uint8Array(19);
  const view = new DataView(head.buffer);
  head.set(new TextEncoder().encode('OpusHead'), 0);
  head[8] = 1; // version
  head[9] = 1; // channels
  view.setUint16(10, 312, true); // pre-skip
  view.setUint32(12, 48_000, true); // input sample rate
  return head;
}

function opusTags(): Uint8Array {
  const vendor = new TextEncoder().encode('test');
  const tags = new Uint8Array(8 + 4 + vendor.length + 4);
  tags.set(new TextEncoder().encode('OpusTags'), 0);
  new DataView(tags.buffer).setUint32(8, vendor.length, true);
  tags.set(vendor, 12);
  return tags;
}

/**
 * An Ogg Opus file whose audio lasts `seconds`, padded to `size` bytes when that is larger.
 *
 * @param seconds the audio length (a multiple of 20 ms)
 * @param size the file size to reach with filler in the last audio packet, when larger than the plain file
 * @param claimedGranule a granule position to write on the last page instead of the true one (a lying header)
 */
export function oggOpus(seconds: number, size = 0, claimedGranule?: bigint): Uint8Array {
  const count = Math.round(seconds * 50);
  const build = (padding: number): Uint8Array => {
    const audio: Uint8Array[] = [];
    for (let index = 0; index < count; index += 1) {
      const filler = index === count - 1 ? padding : 0;
      const packet = new Uint8Array(2 + filler);
      packet[0] = CELT_20_MS;
      packet[1] = index & 0xff;
      audio.push(packet);
    }
    const pages = [page([opusHead()], 0n, 0x02, 0), page([opusTags()], 0n, 0, 1)];
    let granule = 312n;
    for (let start = 0, sequence = 2; start < audio.length; start += 50, sequence += 1) {
      const chunk = audio.slice(start, start + 50);
      granule += BigInt(chunk.length * SAMPLES_PER_PACKET);
      const last = start + 50 >= audio.length;
      pages.push(
        page(chunk, last && claimedGranule !== undefined ? claimedGranule : granule, last ? 0x04 : 0, sequence),
      );
    }
    const total = pages.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(total);
    let at = 0;
    for (const part of pages) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  };
  let padding = 0;
  let file = build(0);
  if (file.length >= size) return file;
  // The filler grows the last packet; its lacing grows by one byte every 255, so a few rounds either way reach the exact size.
  for (let round = 0; round < 8 && file.length !== size; round += 1) {
    padding = Math.max(0, padding + size - file.length);
    file = build(padding);
  }
  return file;
}
