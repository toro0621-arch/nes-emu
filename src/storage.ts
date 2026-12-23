// 端末の中（IndexedDB）への保存。外へは送らない
// - roms：最後に遊んだ ROM（次に開いたときに読み込む）
// - saves：バッテリーバックアップのセーブデータ（ROM の中身のハッシュごと）
// - library：読み込んだことのある ROM（ゲーム一覧）
// - states：どこでもセーブ（「ROM の ID:スロット番号」ごと）
const DB_NAME = 'nes-emu';
const STORE = 'roms';
const SAVES = 'saves';
const LIBRARY = 'library';
const STATES = 'states';
const LAST = 'last';

export interface SavedRom {
  name: string;
  data: Uint8Array;
  /** プレイステーションの CD は大きいので、ゲーム一覧の ID だけ覚えておく */
  ref?: string;
  files?: DiscFile[];
  cardId?: string;
}

/** CD のイメージのファイル（.bin・.cue・.iso）。大きいので中身は読み込まずに持つ */
export interface DiscFile {
  name: string;
  blob: Blob;
}

// 接続は開いたままにしておく。アプリを閉じる瞬間の保存で、開くのを待たずにすぐ書き始められるように
let dbPromise: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  dbPromise ??= openDb().catch((e) => {
    dbPromise = null;
    throw e;
  });
  return dbPromise;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 3);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of [STORE, SAVES, LIBRARY, STATES]) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // スマホでは、メモリが足りないときなどにブラウザのほうから接続を切られることがある。次に使うときに開き直す
      db.onclose = () => (dbPromise = null);
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
}

/** トランザクションを始める。接続が切れていたら 1 回だけ開き直す */
async function begin(storeName: string, mode: IDBTransactionMode): Promise<IDBTransaction> {
  try {
    return (await open()).transaction(storeName, mode);
  } catch {
    dbPromise = null;
    return (await open()).transaction(storeName, mode);
  }
}

/** 書き込みが本当に終わる（端末に入る）まで待つ */
function finished(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function run<T>(
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
  storeName = STORE,
): Promise<T> {
  const tx = await begin(storeName, mode);
  const req = fn(tx.objectStore(storeName));
  await finished(tx);
  return req.result;
}

/** 保存できない環境（プライベートモードなど）では何もしない */
export async function saveLastRom(rom: SavedRom): Promise<void> {
  try {
    await run('readwrite', (s) => s.put(rom, LAST));
  } catch {
    // 無視
  }
}

export async function loadLastRom(): Promise<SavedRom | null> {
  try {
    const rom = await run<SavedRom | undefined>('readonly', (s) => s.get(LAST));
    if (rom?.ref) {
      const e = await getLibrary(rom.ref);
      return e ? { name: e.name, data: e.data, ref: e.id, files: e.files, cardId: e.cardId } : null;
    }
    return rom && rom.data instanceof Uint8Array ? rom : null;
  } catch {
    return null;
  }
}

/** ROM を見分ける ID（中身の SHA-256）。ファイル名が変わっても同じセーブデータを使える */
export async function romId(data: Uint8Array): Promise<string> {
  if (crypto.subtle) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>));
    return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  // HTTPS でない場所では crypto.subtle が使えないので、簡単なハッシュで代用
  let h = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) h = Math.imul(h ^ data[i], 0x01000193);
  return `fnv-${(h >>> 0).toString(16)}-${data.length}`;
}

/** セーブデータを保存した時刻の置き場所（「つづき」とどちらが新しいかを比べるため） */
const timeKey = (id: string) => `${id}:time`;

export async function saveSram(id: string, data: Uint8Array, time = Date.now()): Promise<boolean> {
  try {
    const copy = data.slice();
    const tx = await begin(SAVES, 'readwrite');
    const done = finished(tx);
    const st = tx.objectStore(SAVES);
    st.put(copy, id);
    st.put(time, timeKey(id));
    await done;
    // これより前の「閉じる直前の分」は、もういらない
    const pending = readPending(id);
    if (pending && pending.time <= time) dropPending(id);
    return true;
  } catch {
    return false;
  }
}

// ページが閉じられる瞬間は IndexedDB の書き込みが間に合わないことがあるので、
// そのときだけ localStorage に同期的に書いておき、次に読み込むときに IndexedDB へ移す。
// 中身は「時刻|base64」（前の版は base64 だけ）
const PENDING = 'nes-emu:pending-save:';

export function saveSramNow(id: string, data: Uint8Array): void {
  try {
    let bin = '';
    for (let i = 0; i < data.length; i++) bin += String.fromCharCode(data[i]);
    localStorage.setItem(PENDING + id, `${Date.now()}|${btoa(bin)}`);
  } catch {
    // 無視
  }
}

function readPending(id: string): { time: number; data: Uint8Array } | null {
  try {
    const v = localStorage.getItem(PENDING + id);
    if (v === null) return null;
    const bar = v.indexOf('|');
    const time = bar < 0 ? 0 : Number(v.slice(0, bar)) || 0;
    return { time, data: Uint8Array.from(atob(v.slice(bar + 1)), (c) => c.charCodeAt(0)) };
  } catch {
    return null;
  }
}

function dropPending(id: string): void {
  try {
    localStorage.removeItem(PENDING + id);
  } catch {
    // 無視
  }
}

/** セーブデータと、保存した時刻（前の版で保存したものは時刻が分からないので 0） */
export async function loadSram(id: string): Promise<{ data: Uint8Array; time: number } | null> {
  let stored: Uint8Array | null = null;
  let time = 0;
  try {
    const data = await run<Uint8Array | undefined>('readonly', (s) => s.get(id), SAVES);
    if (data instanceof Uint8Array) stored = data;
    time = (await run<number | undefined>('readonly', (s) => s.get(timeKey(id)), SAVES)) ?? 0;
  } catch {
    // 読めなければ、閉じる直前の分だけを見る
  }
  const pending = readPending(id);
  // 閉じる直前の分のほうが新しいときだけ使う（IndexedDB へ移せたら localStorage から消える）
  if (pending && (!stored || pending.time > time || time === 0)) {
    await saveSram(id, pending.data, pending.time);
    return pending;
  }
  return stored ? { data: stored, time } : null;
}

// ---- ゲーム一覧 ----
export interface LibraryEntry {
  id: string;
  name: string;
  data: Uint8Array;
  /** 最後に遊んだ時刻（ミリ秒） */
  lastPlayed: number;
  /** プレイステーションの CD（あれば data は空） */
  files?: DiscFile[];
  /** メモリーカードを別のディスク（何枚組の 1 枚目）と一緒に使うとき、その ID */
  cardId?: string;
}

export async function getLibrary(id: string): Promise<LibraryEntry | null> {
  try {
    const e = await run<LibraryEntry | undefined>('readonly', (s) => s.get(id), LIBRARY);
    return e && e.data instanceof Uint8Array ? e : null;
  } catch {
    return null;
  }
}

/** 保存できたか（大きい CD は端末の空きが足りないと保存できない） */
export async function putLibraryChecked(entry: LibraryEntry): Promise<boolean> {
  try {
    await run('readwrite', (s) => s.put(entry, entry.id), LIBRARY);
    return true;
  } catch {
    return false;
  }
}

// ---- プレイステーションの BIOS（自分で用意したもの） ----
const BIOS_KEY = 'psx-bios';
export async function saveBios(bios: SavedRom | null): Promise<boolean> {
  try {
    if (bios) await run('readwrite', (s) => s.put(bios, BIOS_KEY));
    else await run('readwrite', (s) => s.delete(BIOS_KEY));
    return true;
  } catch {
    return false;
  }
}
export async function loadBios(): Promise<SavedRom | null> {
  try {
    const b = await run<SavedRom | undefined>('readonly', (s) => s.get(BIOS_KEY));
    return b && b.data instanceof Uint8Array ? b : null;
  } catch {
    return null;
  }
}

export async function putLibrary(entry: LibraryEntry): Promise<void> {
  try {
    await run('readwrite', (s) => s.put(entry, entry.id), LIBRARY);
  } catch {
    // 無視
  }
}

/** 最近遊んだ順 */
export async function listLibrary(): Promise<LibraryEntry[]> {
  try {
    const all = await run<LibraryEntry[]>('readonly', (s) => s.getAll(), LIBRARY);
    return all.filter((e) => e && e.data instanceof Uint8Array).sort((a, b) => b.lastPlayed - a.lastPlayed);
  } catch {
    return [];
  }
}

/** ゲーム一覧から消す（バッテリーのセーブとどこでもセーブも一緒に消す） */
export async function deleteLibrary(id: string): Promise<void> {
  try {
    const card = (await getLibrary(id))?.cardId ?? id;
    await run('readwrite', (s) => s.delete(id), LIBRARY);
    // 何枚組のゲームは、ほかのディスクが同じメモリーカードを使っている間は残す
    const rest = await listLibrary();
    for (const save of new Set([id, card])) {
      if (rest.some((e) => (e.cardId ?? e.id) === save)) continue;
      await run('readwrite', (s) => s.delete(save), SAVES);
      await run('readwrite', (s) => s.delete(timeKey(save)), SAVES);
      dropPending(save);
    }
    await run('readwrite', (s) => s.delete(IDBKeyRange.bound(`${id}:`, `${id}:\uffff`)), STATES);
  } catch {
    // 無視
  }
}

// ---- どこでもセーブ ----
export interface StoredState {
  /** 保存した時刻（ミリ秒） */
  time: number;
  /** そのときの画面（data: URL） */
  thumb: string;
  state: unknown;
}

export async function putState(id: string, slot: number, value: StoredState): Promise<boolean> {
  try {
    const tx = await begin(STATES, 'readwrite');
    const done = finished(tx);
    const st = tx.objectStore(STATES);
    st.put(value, `${id}:${slot}`);
    // 一覧に出す時刻と画面だけ、別に入れておく（一覧を出すたびに大きな中身を全部読まなくてすむように）
    st.put({ time: value.time, thumb: value.thumb }, `${id}:${slot}:meta`);
    await done;
    return true;
  } catch {
    return false;
  }
}

/** どこでもセーブの時刻と画面だけ（中身は読まない） */
export async function getStateMeta(id: string, slot: number): Promise<{ time: number; thumb: string } | null> {
  try {
    const meta = await run<{ time: number; thumb: string } | undefined>('readonly', (s) => s.get(`${id}:${slot}:meta`), STATES);
    if (meta) return meta;
    // 前の版で作ったセーブ：一度だけ中身を読んで、時刻と画面を別に入れておく
    const full = await getState(id, slot);
    if (!full) return null;
    const m = { time: full.time, thumb: full.thumb };
    await run('readwrite', (s) => s.put(m, `${id}:${slot}:meta`), STATES).catch(() => {});
    return m;
  } catch {
    return null;
  }
}

export async function getState(id: string, slot: number): Promise<StoredState | null> {
  try {
    return (await run<StoredState | undefined>('readonly', (s) => s.get(`${id}:${slot}`), STATES)) ?? null;
  } catch {
    return null;
  }
}
