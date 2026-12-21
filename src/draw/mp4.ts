// Minimal MP4 writer: one H.264 track, index first (plays while downloading).

export interface H264Sample {
  data: Uint8Array;
  key: boolean;
  /** Presentation time, in frames. */
  frame: number;
}

const u32 = (...v: number[]) => v.flatMap((n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const u16 = (...v: number[]) => v.flatMap((n) => [(n >>> 8) & 255, n & 255]);
const str = (s: string) => [...s].map((c) => c.charCodeAt(0));

function box(type: string, ...parts: (number[] | Uint8Array)[]): Uint8Array {
  const size = 8 + parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(size);
  out.set(u32(size), 0);
  out.set(str(type), 4);
  let at = 8;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const MATRIX = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

/** `avcC` is the decoder configuration the encoder hands out; samples come in decoding order. */
export function writeMp4(samples: H264Sample[], avcC: Uint8Array, width: number, height: number, fps: number): Uint8Array {
  const SCALE = 600 * fps; // ticks per second; one frame = 600 ticks
  const dur = samples.length * 600;
  const ftyp = box("ftyp", str("isom"), u32(0x200), str("isomiso2avc1mp41"));

  // Encoders that reorder frames need decode → presentation offsets.
  const shift = Math.max(0, ...samples.map((s, i) => i - s.frame));
  const offsets = samples.map((s, i) => (s.frame - i + shift) * 600);
  const ctts = offsets.some((o) => o !== 0) ? [box("ctts", u32(0, samples.length), offsets.flatMap((o) => u32(1, o)))] : [];
  // The edit list hides the delay that reordering adds at the start.
  const edts = shift ? [box("edts", box("elst", u32(0, 1, dur, shift * 600, 0x10000)))] : [];

  const avc1 = box(
    "avc1",
    [0, 0, 0, 0, 0, 0, ...u16(1), ...new Array(16).fill(0), ...u16(width, height), ...u32(0x480000, 0x480000, 0), ...u16(1), ...new Array(32).fill(0), ...u16(24, 0xffff)],
    box("avcC", avcC),
    // Colours are BT.709, video range: without this some players guess and shift them.
    box("colr", str("nclx"), u16(1, 1, 1), [0]),
  );
  const keys = samples.flatMap((s, i) => (s.key ? [i + 1] : []));
  const moov = (first: number) =>
    box(
      "moov",
      box("mvhd", u32(0, 0, 0, SCALE, dur, 0x10000), u16(0x100, 0), u32(0, 0), MATRIX, new Array(24).fill(0), u32(2)),
      box(
        "trak",
        box("tkhd", u32(3, 0, 0, 1, 0, dur, 0, 0), u16(0, 0, 0, 0), MATRIX, u32(width * 65536, height * 65536)),
        ...edts,
        box(
          "mdia",
          box("mdhd", u32(0, 0, 0, SCALE, dur), u16(0x55c4, 0)),
          box("hdlr", u32(0, 0), str("vide"), u32(0, 0, 0), str("Video\0")),
          box(
            "minf",
            box("vmhd", u32(1, 0, 0)),
            box("dinf", box("dref", u32(0, 1), box("url ", u32(1)))),
            box(
              "stbl",
              box("stsd", u32(0, 1), avc1),
              box("stts", u32(0, 1, samples.length, 600)),
              ...ctts,
              box("stss", u32(0, keys.length, ...keys)),
              box("stsc", u32(0, 1, 1, samples.length, 1)),
              box("stsz", u32(0, 0, samples.length), samples.flatMap((s) => u32(s.data.length))),
              box("stco", u32(0, 1, first)),
            ),
          ),
        ),
      ),
    );
  const head = ftyp.length + moov(0).length;
  const index = moov(head + 8);
  const bytes = samples.reduce((n, s) => n + s.data.length, 0);
  const out = new Uint8Array(head + 8 + bytes);
  out.set(ftyp, 0);
  out.set(index, ftyp.length);
  out.set(u32(8 + bytes), head);
  out.set(str("mdat"), head + 4);
  let at = head + 8;
  for (const s of samples) {
    out.set(s.data, at);
    at += s.data.length;
  }
  return out;
}
