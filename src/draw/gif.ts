// Animated GIF writer. One palette for the whole film (built from a few sample
// frames); each frame stores only the rectangle that changed, with unchanged
// pixels transparent, which keeps diagrams small.

const CLEAR_ALPHA = 255; // palette slot used for "same as before"
const MAX_COLOURS = 255;

/** Palette (r, g, b triples) for the given RGBA pictures: median cut over a 15-bit histogram. */
export function buildPalette(pictures: Uint8ClampedArray[]): Uint8Array {
  const n = new Float64Array(32768),
    r = new Float64Array(32768),
    g = new Float64Array(32768),
    b = new Float64Array(32768);
  for (const p of pictures)
    for (let i = 0; i < p.length; i += 4) {
      const k = ((p[i] >> 3) << 10) | ((p[i + 1] >> 3) << 5) | (p[i + 2] >> 3);
      n[k]++;
      r[k] += p[i];
      g[k] += p[i + 1];
      b[k] += p[i + 2];
    }
  type Bin = { c: [number, number, number]; n: number };
  const bins: Bin[] = [];
  for (let k = 0; k < 32768; k++) if (n[k]) bins.push({ c: [r[k] / n[k], g[k] / n[k], b[k] / n[k]], n: n[k] });
  const measure = (list: Bin[]) => {
    let axis = 0,
      range = -1,
      count = 0;
    for (let a = 0; a < 3; a++) {
      let lo = 255,
        hi = 0;
      for (const x of list) {
        if (x.c[a] < lo) lo = x.c[a];
        if (x.c[a] > hi) hi = x.c[a];
      }
      if (hi - lo > range) [range, axis] = [hi - lo, a];
    }
    for (const x of list) count += x.n;
    // Small areas (an envelope, a thin line) must not lose their colour to the background.
    return { list, axis, score: list.length > 1 ? range * Math.pow(count, 0.25) : -1 };
  };
  const boxes = [measure(bins)];
  while (boxes.length < MAX_COLOURS) {
    let best = 0;
    for (let i = 1; i < boxes.length; i++) if (boxes[i].score > boxes[best].score) best = i;
    const { list, axis, score } = boxes[best];
    if (score <= 0) break;
    list.sort((p, q) => p.c[axis] - q.c[axis]);
    const mid = (list[0].c[axis] + list[list.length - 1].c[axis]) / 2;
    const cut = Math.max(1, Math.min(list.length - 1, list.findIndex((x) => x.c[axis] > mid)));
    boxes[best] = measure(list.slice(0, cut));
    boxes.push(measure(list.slice(cut)));
  }
  const out = new Uint8Array(768);
  boxes.forEach(({ list }, i) => {
    let w = 0;
    const s = [0, 0, 0];
    // The commonest colour of a box counts for more: large flat areas stay exact.
    for (const x of list) {
      const q = x.n * x.n;
      w += q;
      for (let a = 0; a < 3; a++) s[a] += x.c[a] * q;
    }
    for (let a = 0; a < 3; a++) out[i * 3 + a] = Math.round(s[a] / (w || 1));
  });
  return out;
}

export class GifWriter {
  private out: Uint8Array = new Uint8Array(1 << 20);
  private len = 0;
  private near = new Int16Array(1 << 18).fill(-1);
  private prev: Uint8Array | null = null;
  // LZW dictionary: code of (prefix, pixel); only touched entries are reset.
  private dict = new Uint16Array(4096 * 256);
  private used = new Int32Array(4096);

  constructor(
    private width: number,
    private height: number,
    private palette: Uint8Array,
    /** Hundredths of a second per frame. */
    private delay: number,
  ) {
    this.bytes([...[..."GIF89a"].map((c) => c.charCodeAt(0)), ...this.le(width), ...this.le(height), 0xf7, 0, 0]);
    this.bytes(palette);
    // Loop forever.
    this.bytes([0x21, 0xff, 11, ...[..."NETSCAPE2.0"].map((c) => c.charCodeAt(0)), 3, 1, 0, 0, 0]);
  }
  private le(v: number) {
    return [v & 255, (v >> 8) & 255];
  }
  private room(n: number) {
    if (this.len + n <= this.out.length) return;
    const next = new Uint8Array(Math.max(this.out.length * 2, this.len + n));
    next.set(this.out.subarray(0, this.len));
    this.out = next;
  }
  private bytes(b: ArrayLike<number>) {
    this.room(b.length);
    this.out.set(b, this.len);
    this.len += b.length;
  }
  private index(r: number, g: number, b: number) {
    const k = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
    let v = this.near[k];
    if (v >= 0) return v;
    let best = Infinity;
    const p = this.palette;
    for (let i = 0; i < MAX_COLOURS; i++) {
      const dr = p[i * 3] - r,
        dg = p[i * 3 + 1] - g,
        db = p[i * 3 + 2] - b;
      const d = dr * dr * 2 + dg * dg * 4 + db * db * 3;
      if (d < best) [best, v] = [d, i];
    }
    return (this.near[k] = v);
  }

  add(rgba: Uint8ClampedArray) {
    const { width: W, height: H } = this;
    const px = new Uint8Array(W * H);
    for (let i = 0, j = 0; i < px.length; i++, j += 4) px[i] = this.index(rgba[j], rgba[j + 1], rgba[j + 2]);
    let x0 = 0,
      y0 = 0,
      x1 = W - 1,
      y1 = H - 1;
    const prev = this.prev;
    if (prev) {
      x0 = W;
      y0 = H;
      x1 = y1 = -1;
      for (let y = 0, i = 0; y < H; y++)
        for (let x = 0; x < W; x++, i++)
          if (px[i] !== prev[i]) {
            if (x < x0) x0 = x;
            if (x > x1) x1 = x;
            if (y < y0) y0 = y;
            y1 = y;
          }
      if (x1 < 0) x0 = y0 = x1 = y1 = 0;
    }
    const w = x1 - x0 + 1,
      h = y1 - y0 + 1;
    const part = new Uint8Array(w * h);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = (y + y0) * W + x + x0;
        part[y * w + x] = prev && prev[i] === px[i] ? CLEAR_ALPHA : px[i];
      }
    this.prev = px;
    this.bytes([0x21, 0xf9, 4, prev ? 0x05 : 0x04, ...this.le(this.delay), CLEAR_ALPHA, 0]);
    this.bytes([0x2c, ...this.le(x0), ...this.le(y0), ...this.le(w), ...this.le(h), 0]);
    this.lzw(part);
  }

  private lzw(px: Uint8Array) {
    const { dict, used } = this;
    this.bytes([8]);
    const CLEAR = 256;
    let size = 9,
      next = 258,
      nUsed = 0,
      acc = 0,
      bits = 0;
    // Data goes out in blocks of up to 255 bytes, each led by its length.
    this.room(256);
    let block = this.len++;
    const byte = (v: number) => {
      if (this.len - block > 255) {
        this.out[block] = 255;
        this.room(256);
        block = this.len++;
      }
      this.out[this.len++] = v;
    };
    const emit = (code: number) => {
      acc |= code << bits;
      bits += size;
      while (bits >= 8) {
        byte(acc & 255);
        acc >>>= 8;
        bits -= 8;
      }
    };
    const reset = () => {
      for (let i = 0; i < nUsed; i++) dict[used[i]] = 0;
      nUsed = 0;
      next = 258;
    };
    emit(CLEAR);
    let cur = px[0];
    for (let i = 1; i < px.length; i++) {
      const k = (cur << 8) | px[i];
      if (dict[k]) {
        cur = dict[k];
        continue;
      }
      emit(cur);
      if (next < 4096) {
        dict[k] = next++;
        used[nUsed++] = k;
        if (next - 1 === 1 << size && size < 12) size++;
      } else {
        emit(CLEAR);
        reset();
        size = 9;
      }
      cur = px[i];
    }
    emit(cur);
    // The decoder has added one more entry by now and may have widened its codes.
    if (next === 1 << size && size < 12) size++;
    emit(257);
    if (bits) byte(acc & 255);
    reset();
    this.out[block] = this.len - block - 1;
    if (this.len - block > 1) this.bytes([0]);
  }

  finish(): Uint8Array {
    this.bytes([0x3b]);
    return this.out.slice(0, this.len);
  }
}
