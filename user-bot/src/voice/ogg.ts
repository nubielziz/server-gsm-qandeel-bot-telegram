// How long an Ogg Opus recording really is, read from its own packets. Telegram's message carries the duration the sender's app
// declared, which anyone can set; a speech service bills the audio it decodes. Pure functions: no I/O.

/** Opus always counts time in 48 kHz samples, whatever rate the audio was recorded at. */
const SAMPLES_PER_SECOND = 48_000;

/** The frame length, in 48 kHz samples, of each of the 32 Opus configurations (RFC 6716, section 3.1). */
function frameSamples(config: number): number {
  if (config < 12) return [480, 960, 1920, 2880][config % 4]!; // SILK: 10, 20, 40, 60 ms
  if (config < 16) return [480, 960][config % 2]!; // hybrid: 10, 20 ms
  return [120, 240, 480, 960][(config - 16) % 4]!; // CELT: 2.5, 5, 10, 20 ms
}

/**
 * The samples one Opus packet holds, from its table-of-contents byte (and, for a code 3 packet, its frame count byte).
 *
 * @param toc the first byte of the packet
 * @param second the second byte of the packet, when it has one
 * @returns the 48 kHz samples the packet decodes to
 */
export function opusPacketSamples(toc: number, second: number | undefined): number {
  const code = toc & 3;
  const frames = code === 0 ? 1 : code < 3 ? 2 : (second ?? 0) & 0x3f;
  return frames * frameSamples(toc >> 3);
}

/** The four bytes every Ogg page starts with. */
const CAPTURE = [0x4f, 0x67, 0x67, 0x53]; // "OggS"
/** The first bytes of the Opus identification header, the first packet of the stream. */
const OPUS_HEAD = [0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64]; // "OpusHead"

function startsWith(bytes: Uint8Array, at: number, expected: readonly number[]): boolean {
  return expected.every((value, index) => bytes[at + index] === value);
}

/**
 * Measures an Ogg Opus recording by its packets.
 *
 * Why: a voice note's `duration` is what the sender's client declared, so a scripted client can send minutes of audio that
 * claim to be five seconds, and the speech service bills by the audio. Every audio packet of Opus says how long it is in its
 * first byte, which is what a decoder plays; the page header's granule position is ignored, as the sender writes it too.
 *
 * @param audio the downloaded file
 * @returns the length in seconds, or `undefined` when the file is not a readable Ogg Opus stream (no Ogg page at the start, a
 *   broken page, or no OpusHead as its first packet)
 */
export function opusSeconds(audio: Uint8Array): number | undefined {
  let offset = 0;
  let packets = 0;
  let samples = 0;
  // The first two bytes of the packet being read (a packet may span segments and pages), and how many bytes it has so far.
  let head: number[] = [];
  let packetLength = 0;
  const firstPacketBytes: number[] = [];
  while (offset < audio.length) {
    if (offset + 27 > audio.length || !startsWith(audio, offset, CAPTURE)) return undefined;
    const segments = audio[offset + 26]!;
    const tableEnd = offset + 27 + segments;
    if (tableEnd > audio.length) return undefined;
    let body = tableEnd;
    for (let index = 0; index < segments; index += 1) {
      const lacing = audio[offset + 27 + index]!;
      if (body + lacing > audio.length) return undefined;
      for (let byte = 0; byte < lacing && head.length < 2; byte += 1) head.push(audio[body + byte]!);
      if (packets === 0) {
        for (let byte = 0; byte < lacing && firstPacketBytes.length < OPUS_HEAD.length; byte += 1) {
          firstPacketBytes.push(audio[body + byte]!);
        }
      }
      packetLength += lacing;
      body += lacing;
      // A lacing value under 255 ends the packet (RFC 3533).
      if (lacing < 255) {
        if (packets === 0 && !startsWith(Uint8Array.from(firstPacketBytes), 0, OPUS_HEAD)) return undefined;
        // The first two packets are the identification and comment headers; every later one is audio.
        if (packets >= 2 && packetLength > 0) samples += opusPacketSamples(head[0]!, head[1]);
        packets += 1;
        head = [];
        packetLength = 0;
      }
    }
    offset = body;
  }
  if (packets === 0) return undefined;
  return samples / SAMPLES_PER_SECOND;
}
