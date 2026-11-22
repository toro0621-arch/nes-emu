// MDEC：ムービー（JPEG に近い圧縮の絵）をほどく計算機。ほどいた絵は DMA で取り出して VRAM へ送られる

const ZIGZAG = [
  0, 1, 5, 6, 14, 15, 27, 28, 2, 4, 7, 13, 16, 26, 29, 42, 3, 8, 12, 17, 25, 30, 41, 43, 9, 11, 18, 24, 31, 40, 44, 53, 10, 19,
  23, 32, 39, 45, 52, 54, 20, 22, 33, 38, 46, 51, 55, 60, 21, 34, 37, 47, 50, 56, 59, 61, 35, 36, 48, 49, 57, 58, 62, 63,
];
/** zigzag の逆（並んだ順 → 8×8 の位置） */
const ZAGZIG = new Uint8Array(64);
for (let i = 0; i < 64; i++) ZAGZIG[ZIGZAG[i]] = i;

const P32 = 4294967296;
// 色の変換の表（-128〜127 の値に 128 を足した位置）。本物と同じ丸めを前もって計算しておく
const RT = new Int16Array(256);
const BT = new Int16Array(256);
const GT = new Int16Array(65536);
for (let i = 0; i < 256; i++) {
  RT[i] = Math.round(1.402 * (i - 128));
  BT[i] = Math.round(1.772 * (i - 128));
}
for (let b = 0; b < 256; b++) for (let r = 0; r < 256; r++) GT[(b << 8) | r] = Math.round(-0.3437 * (b - 128) - 0.7143 * (r - 128));
/** Y（+512）に色を足した値を -128〜127 に収めてバイトに（符号なしのときは 0x80 を反転） */
const CLAMP_S = new Uint8Array(1024);
const CLAMP_U = new Uint8Array(1024);
for (let i = 0; i < 1024; i++) {
  const v = Math.max(-128, Math.min(127, i - 512));
  CLAMP_S[i] = v & 0xff;
  CLAMP_U[i] = (v ^ 0x80) & 0xff;
}
const P31 = 2147483648;

export class Mdec {
  private qtY = new Uint8Array(64);
  private qtC = new Uint8Array(64);
  private scale = new Int16Array(64);
  /** 受け取り中のコマンド */
  private cmd = 0;
  private need = 0;
  private input: number[] = [];
  /** 出てきたデータ（ワード） */
  private out = new Uint32Array(0);
  private outPos = 0;
  private outLen = 0;
  enableIn = false;
  enableOut = false;
  private blk = Array.from({ length: 6 }, () => new Int16Array(64));
  private tmp = new Float64Array(64);
  private block = 0;

  get status(): number {
    let s = 0;
    if (this.outPos >= this.outLen) s |= 1 << 31;
    if (this.need > 0 || this.outPos < this.outLen) s |= 1 << 29;
    if (this.enableIn && this.need > 0) s |= 1 << 28;
    if (this.enableOut && this.outPos < this.outLen) s |= 1 << 27;
    s |= ((this.cmd >> 25) & 0xf) << 23;
    s |= (this.block & 7) << 16;
    s |= (this.need - 1) & 0xffff;
    return s >>> 0;
  }

  control(v: number): void {
    if (v & 0x80000000) {
      this.need = 0;
      this.input = [];
      this.outPos = this.outLen = 0;
      this.cmd = 0;
      this.block = 4;
    }
    this.enableIn = (v & 0x40000000) !== 0;
    this.enableOut = (v & 0x20000000) !== 0;
  }

  write(v: number): void {
    if (this.need === 0) {
      this.cmd = v;
      this.input = [];
      switch (v >>> 29) {
        case 1:
          this.need = v & 0xffff;
          break;
        case 2:
          this.need = v & 1 ? 32 : 16;
          break;
        case 3:
          this.need = 32;
          break;
        default:
          this.need = 0;
      }
      return;
    }
    this.input.push(v);
    this.need--;
    if (this.need === 0) this.finish();
  }

  read(): number {
    if (this.outPos < this.outLen) return this.out[this.outPos++];
    return 0;
  }

  private finish(): void {
    const d = this.input;
    switch (this.cmd >>> 29) {
      case 2: {
        for (let i = 0; i < 64; i++) this.qtY[i] = (d[i >> 2] >>> ((i & 3) * 8)) & 0xff;
        if (this.cmd & 1) for (let i = 0; i < 64; i++) this.qtC[i] = (d[16 + (i >> 2)] >>> ((i & 3) * 8)) & 0xff;
        return;
      }
      case 3:
        for (let i = 0; i < 64; i++) this.scale[i] = (d[i >> 1] >>> ((i & 1) * 16)) & 0xffff;
        return;
      case 1:
        this.decode();
    }
  }

  private emit(w: number): void {
    this.reserve(1);
    this.out[this.outLen++] = w;
  }

  /** 出口の入れ物に n ワードぶんの空きを作る */
  private reserve(n: number): void {
    if (this.outLen + n <= this.out.length) return;
    const left = this.outLen - this.outPos;
    if (left + n <= this.out.length) {
      // 読み終わった頭のぶんを詰める
      this.out.copyWithin(0, this.outPos, this.outLen);
    } else {
      const next = new Uint32Array(Math.max(4096, (left + n) * 2, this.out.length * 2));
      next.set(this.out.subarray(this.outPos, this.outLen));
      this.out = next;
    }
    this.outLen = left;
    this.outPos = 0;
  }

  private decode(): void {
    // ハーフワードの並びにする
    const words = this.input;
    const n = words.length * 2;
    const src = new Uint16Array(n);
    for (let i = 0; i < words.length; i++) {
      src[i * 2] = words[i] & 0xffff;
      src[i * 2 + 1] = words[i] >>> 16;
    }
    if (this.outPos >= this.outLen) this.outPos = this.outLen = 0;
    const depth = (this.cmd >> 27) & 3;
    const signed = (this.cmd & (1 << 26)) !== 0;
    const bit15 = this.cmd & (1 << 25) ? 0x8000 : 0;
    let p = 0;
    if (depth < 2) {
      // 白黒：Y のブロック 1 つずつ
      while (p < n) {
        const np = this.rle(src, p, this.blk[0], this.qtY);
        if (np < 0) break;
        p = np;
        this.idct(this.blk[0]);
        const b = this.blk[0];
        if (depth === 1) {
          for (let i = 0; i < 64; i += 4) {
            let w = 0;
            for (let k = 0; k < 4; k++) w |= ((b[i + k] ^ (signed ? 0 : 0x80)) & 0xff) << (k * 8);
            this.emit(w >>> 0);
          }
        } else {
          for (let i = 0; i < 64; i += 8) {
            let w = 0;
            for (let k = 0; k < 8; k++) w |= (((b[i + k] ^ (signed ? 0 : 0x80)) & 0xff) >> 4) << (k * 4);
            this.emit(w >>> 0);
          }
        }
      }
      return;
    }
    // カラー：Cr Cb Y1 Y2 Y3 Y4 で 16×16
    const rgb = this.rgb;
    const clamp = signed ? CLAMP_S : CLAMP_U;
    while (p < n) {
      let ok = true;
      for (let k = 0; k < 6; k++) {
        this.block = k;
        const np = this.rle(src, p, this.blk[k], k < 2 ? this.qtC : this.qtY);
        if (np < 0) {
          ok = false;
          break;
        }
        p = np;
        this.idct(this.blk[k]);
      }
      if (!ok) break;
      const cr = this.blk[0];
      const cb = this.blk[1];
      for (let k = 0; k < 4; k++) {
        const yb = this.blk[2 + k];
        const xx = (k & 1) * 8;
        const yy = (k >> 1) * 8;
        for (let y = 0; y < 8; y++)
          for (let x = 0; x < 8; x++) {
            const ci = ((x + xx) >> 1) + ((y + yy) >> 1) * 8;
            const R = cr[ci] + 128;
            const B = cb[ci] + 128;
            const Y = yb[x + y * 8] + 512;
            const o = (x + xx + (y + yy) * 16) * 3;
            rgb[o] = clamp[Y + RT[R]];
            rgb[o + 1] = clamp[Y + GT[(B << 8) | R]];
            rgb[o + 2] = clamp[Y + BT[B]];
          }
      }
      if (depth === 2) {
        // 24 ビット：R G B の順にバイトを詰める
        this.reserve(192);
        const out = this.out;
        let o = this.outLen;
        for (let i = 0; i < 768; i += 4) out[o++] = (rgb[i] | (rgb[i + 1] << 8) | (rgb[i + 2] << 16) | (rgb[i + 3] << 24)) >>> 0;
        this.outLen = o;
      } else {
        this.reserve(128);
        const out = this.out;
        let o = this.outLen;
        for (let i = 0; i < 768; i += 6) {
          const a = (rgb[i] >> 3) | ((rgb[i + 1] >> 3) << 5) | ((rgb[i + 2] >> 3) << 10) | bit15;
          const b = (rgb[i + 3] >> 3) | ((rgb[i + 4] >> 3) << 5) | ((rgb[i + 5] >> 3) << 10) | bit15;
          out[o++] = (a | (b << 16)) >>> 0;
        }
        this.outLen = o;
      }
    }
    this.block = 4;
  }

  private rgb = new Uint8Array(256 * 3);

  /** ランレングスと量子化をほどく。読み終わった位置（足りなければ -1） */
  private rle(src: Uint16Array, p: number, blk: Int16Array, qt: Uint8Array): number {
    blk.fill(0);
    const n = src.length;
    let v: number;
    do {
      if (p >= n) return -1;
      v = src[p++];
    } while (v === 0xfe00);
    let k = 0;
    const q = (v >> 10) & 0x3f;
    let val = ((v << 22) >> 22) * qt[0];
    for (;;) {
      if (q === 0) val = ((v << 22) >> 22) * 2;
      val = val < -0x400 ? -0x400 : val > 0x3ff ? 0x3ff : val;
      if (q > 0) blk[ZAGZIG[k]] = val;
      else blk[k] = val;
      if (p >= n) return p;
      v = src[p++];
      k += ((v >> 10) & 0x3f) + 1;
      if (k > 63) break;
      val = Math.trunc((((v << 22) >> 22) * qt[k] * q + 4) / 8);
    }
    return p;
  }

  /**
   * 逆 DCT（本物と同じ、整数の掛け算の和）。
   * 1 回目は 0 でない係数だけ足す（ムービーのブロックはほとんど 0）
   */
  private idct(b: Int16Array): void {
    const s = this.scale;
    const t = this.tmp;
    t.fill(0);
    for (let u = 0; u < 8; u++) {
      const su = u * 8;
      for (let x = 0; x < 8; x++) {
        const c = b[su + x];
        if (c === 0) continue;
        for (let y = 0; y < 8; y++) t[x + y * 8] += c * s[su + y];
      }
    }
    for (let y = 0; y < 8; y++) {
      const ty = y * 8;
      const t0 = t[ty],
        t1 = t[ty + 1],
        t2 = t[ty + 2],
        t3 = t[ty + 3],
        t4 = t[ty + 4],
        t5 = t[ty + 5],
        t6 = t[ty + 6],
        t7 = t[ty + 7];
      for (let x = 0; x < 8; x++) {
        const sum =
          t0 * s[x] + t1 * s[8 + x] + t2 * s[16 + x] + t3 * s[24 + x] + t4 * s[32 + x] + t5 * s[40 + x] + t6 * s[48 + x] + t7 * s[56 + x];
        // 2^32 で割って、半分は切り上げ（floor(sum / 2^32) + (floor(sum / 2^31) & 1) と同じ）
        let v = Math.floor((sum + P31) / P32);
        v = (v << 23) >> 23;
        b[x + ty] = v < -128 ? -128 : v > 127 ? 127 : v;
      }
    }
  }

  stateSkip(): unknown[] {
    return [this.blk, this.tmp, this.rgb];
  }
}
