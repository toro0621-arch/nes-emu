import { registerSW } from 'virtual:pwa-register';
import { AudioOutput } from './audio/output';
import { KeyboardInput } from './input/keyboard';
import { TouchInput } from './input/touch';
import { AUTO_ID, GB_PALETTES, MONO_ID, autoPalette } from './gb/palettes';
import { DMG_COLORS } from './gb/ppu';
import { createMachine, detectSystem, isPsxExe, type Machine, type System } from './machine';
import { createPsx, discId, numId, openDisc, pickDisc } from './psx/load';
import type { PsxMachine } from './machine';
import { stateFromJson, stateToJson, type SaveState } from './savestate';
import { CHEAT_HELP, CheatRunner, parseCheat, type Cheat, type CheatTarget } from './cheats';
import { isZip, unzipRom } from './zip';
import {
  deleteLibrary,
  getLibrary,
  getState,
  getStateMeta,
  listLibrary,
  loadBios,
  putLibraryChecked,
  saveBios,
  type DiscFile,
  loadLastRom,
  loadSram,
  putLibrary,
  putState,
  romId,
  saveLastRom,
  saveSram,
  saveSramNow,
  type LibraryEntry,
  type StoredState,
} from './storage';
import { SmoothScreen, type SmoothMode } from './smooth';
import { fromRetroArchSrm } from './n64/n64';
import { TimeStretch } from './audio/stretch';
import { keepScreenOn } from './wakelock';


const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = $<HTMLCanvasElement>('screen');
const ctx = canvas.getContext('2d')!;
const message = $('message');
const fpsLabel = $('fps');
const romInput = $<HTMLInputElement>('rom');
const resetButton = $<HTMLButtonElement>('reset');
const soundButton = $<HTMLButtonElement>('sound');

const touch = new TouchInput($('pad'));

// ---- 横画面 ----
// スマホを横にしたときと、「横画面」ボタンを押したとき（縦のままページを回す）に横向きのレイアウトにする
const rotateButton = $<HTMLButtonElement>('rotate');
const ROTATE_KEY = 'nes-emu:rotate';
let wantRotate = false;
try {
  wantRotate = localStorage.getItem(ROTATE_KEY) === '1';
} catch {
  // 無視
}
const landscapeMq = matchMedia('(orientation: landscape) and (max-height: 600px)');
const portraitMq = matchMedia('(orientation: portrait)');
function applyLayout(): void {
  // 本当に横になっているときは回さない
  const rotated = wantRotate && portraitMq.matches;
  const root = document.documentElement;
  root.classList.toggle('rotated', rotated);
  root.classList.toggle('landscape', rotated || landscapeMq.matches);
  touch.rotated = rotated;
  rotateButton.textContent = wantRotate ? '縦画面' : '横画面';
}
landscapeMq.addEventListener('change', applyLayout);
portraitMq.addEventListener('change', applyLayout);
rotateButton.addEventListener('click', () => {
  wantRotate = !wantRotate;
  try {
    localStorage.setItem(ROTATE_KEY, wantRotate ? '1' : '0');
  } catch {
    // 無視
  }
  applyLayout();
});
applyLayout();
const keyboard = new KeyboardInput();

let machine: Machine | null = null;
/** エラーが起きて止めてある本体（ロード・リセット・巻き戻しで元に戻る） */
let halted: Machine | null = null;
let image: ImageData | null = null;

/** 本体の画面バッファを canvas に描けるようにし、画面の大きさ（縦横比）を合わせる */
function bindScreen(m: Machine): void {
  // 画面バッファをそのまま ImageData として使う（コピーなし）
  image = new ImageData(new Uint8ClampedArray(m.frameBuffer.buffer), m.width, m.height);
  const w = m.width - m.crop * 2;
  const h = m.height - m.crop * 2;
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const root = document.documentElement.style;
  root.setProperty('--sw', String(m.aspect ? m.aspect[0] : w));
  root.setProperty('--sh', String(m.aspect ? m.aspect[1] : h));
  if (document.documentElement.dataset.system !== m.system) setButtonLabels(m.system);
  document.documentElement.dataset.system = m.system;
  // ワンダースワンの縦持ちのソフトでは、ひし形のボタンを X ボタンとして表示する
  if (m.vertical) document.documentElement.dataset.wsvertical = '';
  else delete document.documentElement.dataset.wsvertical;
}

/** ボタンの文字（プレイステーションは △○×□・L1/R1） */
function setButtonLabels(system: System): void {
  const ps = system === 'psx';
  const labels: Record<string, string> = ps
    ? { A: '○', B: '✕', X: '△', Y: '□', L: 'L1', R: 'R1', L2: 'L2' }
    : { A: 'A', B: 'B', X: 'X', Y: 'Y', L: 'L', R: 'R', L2: system === 'n64' ? 'Z' : 'L2' };
  for (const [btn, text] of Object.entries(labels)) {
    const el = document.querySelector<HTMLElement>(`#pad [data-btn="${btn}"]`);
    if (el) el.textContent = text;
  }
}

/** ファイル名から拡張子を取る */
const baseName = (name: string) => name.replace(/\.(nes|gbc?|gba|wsc?|sfc|smc|exe|z64|n64|v64)$/i, '');

// ---- 音 ----
const audio = new AudioOutput();
const MUTE_KEY = 'nes-emu:muted';
try {
  audio.muted = localStorage.getItem(MUTE_KEY) === '1';
} catch {
  // 保存できない環境では毎回オン
}
const showSound = () => (soundButton.textContent = audio.muted ? '🔇' : '🔊');
showSound();
soundButton.addEventListener('click', () => {
  audio.setMuted(!audio.muted);
  showSound();
  try {
    localStorage.setItem(MUTE_KEY, audio.muted ? '1' : '0');
  } catch {
    // 無視
  }
});
// スマホはユーザー操作の中でしか音を出し始められないので、操作のたびに開始（再開）を試みる。
// タッチの pointerdown は「ユーザー操作」に数えられないため、指を離したときに行う
const unlockAudio = () => {
  if (!audio.running) void audio.start();
};
for (const type of ['pointerup', 'touchend', 'keydown', 'click']) {
  document.addEventListener(type, unlockAudio, { capture: true });
}

/** 遊んでいる ROM の ID（セーブデータの保存先） */
let currentId: string | null = null;
/** ゲームのセーブデータ（メモリーカード）の保存先。ふつうは currentId と同じ。
 * プレイステーションの何枚組のゲームは、1 枚目のメモリーカードを 2 枚目以降でも使う */
let currentSaveId: string | null = null;
let currentRom: { name: string; data: Uint8Array } | null = null;
/** プレイステーションの CD のファイル */
let currentFiles: DiscFile[] | null = null;

/** resumed：つづきから再開した。older：ゲーム内のセーブより古い「つづき」があったので使わなかった（使うなら呼ぶ） */
type Started = { loadedSave: boolean; resumed?: boolean; older?: () => void };

/** 始めたときのお知らせ */
function startedToast(s: Started | null, resumed = '前のつづきから再開しました', loaded = 'セーブデータを読み込みました'): void {
  const older = s?.older;
  if (older) {
    showToast('ゲーム内のセーブのほうが新しいので、そちらで始めました', {
      label: '前のつづきへ',
      run: () => {
        if (confirm('前のつづきに戻ると、ゲーム内のセーブもそのときの古いものに戻ります。よろしいですか？')) older();
      },
    });
  } else if (s?.resumed) showToast(resumed, { label: '最初から', run: restartFromBeginning });
  else if (s?.loadedSave && loaded) showToast(loaded);
}

/**
 * ROM を読み込んで動かし始める。セーブデータがあれば、ゲームが読む前に入れておく。
 * 読み込めなければ null、読み込めたらセーブデータを入れたかどうかを返す
 */
async function startRom(
  name: string,
  data: Uint8Array,
  files?: DiscFile[],
  knownId?: string,
  cardId?: string,
  fresh = false,
): Promise<Started | null> {
  if (currentRom && currentRom.data === data && !files) return { loadedSave: false };
  if (files && knownId && knownId === currentId) return { loadedSave: false };
  await flushSave(); // 前の ROM のセーブを書き出しておく
  // 前の ROM の続き（セーブデータを読み込んで始め直すときは、古いセーブの入った続きを作らない）
  if (!fresh) await autoSave();
  let next: Machine;
  let discKey: string | null = null;
  try {
    if (files || isPsxExe(data)) {
      // プレイステーション：BIOS と CD を読む（少し時間がかかる）
      message.textContent = '読み込み中…';
      discKey = files ? (knownId ?? (await discId(files))) : null;
      // 何枚組で、前に 1 枚目のメモリーカードと結びつけたディスク
      if (discKey && !cardId) cardId = (await getLibrary(discKey))?.cardId;
      next = await createPsx(discKey ?? (await romId(data)), files ?? null, files ? null : data);
    } else next = createMachine(data, name);
  } catch (e) {
    machine = null;
    currentId = null;
    currentSaveId = null;
    currentRom = null;
    resetButton.disabled = true;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    message.textContent = e instanceof Error ? e.message : String(e);
    keepScreenOn(false);
    return null;
  }
  const id = discKey ?? (await romId(data));
  let loadedSave = false;
  let saveTime = 0;
  const ram = next.saveRam;
  if (ram) {
    const saved = await loadSram(cardId ?? id);
    if (saved) {
      ram.set(saved.data.subarray(0, ram.length));
      saveTime = saved.time;
      loadedSave = true;
    }
    next.afterSaveLoaded();
    next.saveDirty = false;
  }
  machine = next;
  currentId = id;
  prefetchStates(id);
  currentSaveId = cardId ?? id;
  currentRom = { name, data };
  currentFiles = files ?? null;
  // ゲーム一覧に入れる（最後に遊んだ時刻を更新）と、次に開いたときに読み込む ROM として覚える
  if (files) {
    void putLibraryChecked({ id, name, data, files, lastPlayed: Date.now(), ...(cardId ? { cardId } : {}) }).then((ok) => {
      if (!ok) showToast('端末の空きが足りず、ゲーム一覧に入れられませんでした（今は遊べます）');
    });
    void saveLastRom({ name, data, ref: id });
    void navigator.storage?.persist?.();
  } else {
    void putLibrary({ id, name, data, lastPlayed: Date.now() });
    void saveLastRom({ name, data });
  }
  next.setStereo(stereo ? 1 : 0);
  next.setPalette(paletteFor(id));
  next.setLcdColor?.(lcdColor);
  applyPsxSettings(next);
  applyCheats();
  bindScreen(next);
  message.textContent = '';
  resetButton.disabled = false;
  document.title = `${baseName(name)} - NES Emu`;
  acc = 0;
  keepScreenOn(true);
  rewind.clear();
  if (fresh) {
    // 続きの状態にはセーブデータも入っているので、そこから再開すると読み込んだセーブが古いものに戻ってしまう。
    // 再開しないで、今の（読み込んだセーブの入った）状態で続きを作り直す
    await autoSave();
    return { loadedSave };
  }
  // 前に遊んだところの続きがあれば、そこから
  const r = await autoLoad(next, id, saveTime);
  return { loadedSave, resumed: r === true, ...(typeof r === 'function' ? { older: r } : {}) };
}

// ---- つづきから自動で再開 ----
// アプリを離れる（ほかのアプリに切り替える・閉じる）たびに、どこでもセーブの「9 番」（一覧には出ない）に今の状態を入れておく。
// 前は 0 番だったが、クイックセーブと同じ場所で、クイックセーブが消えていた
const AUTO_SLOT = 9;
const OLD_AUTO_SLOT = 0;
let autoSaving = false;
async function autoSave(): Promise<void> {
  const m = machine;
  const id = currentId;
  // エラーで止まった状態は残さない（次に開いたときもまた止まってしまう）
  if (!m || !id || autoSaving || m === halted) return;
  autoSaving = true;
  try {
    await putState(id, AUTO_SLOT, { time: Date.now(), thumb: makeThumb(), state: m.saveState() });
  } finally {
    autoSaving = false;
  }
}
/**
 * つづきから再開する（できたら true）。
 * アプリが急に落ちたときなどは、「つづき」よりゲーム内のセーブのほうが新しいことがある。「つづき」にはそのときのセーブデータも
 * 入っているので、そのまま再開すると新しいセーブが消えてしまう。そのときは再開せず、「つづき」を使うための関数を返す
 */
async function autoLoad(m: Machine, id: string, saveTime: number): Promise<boolean | (() => void)> {
  const saved = (await getState(id, AUTO_SLOT)) ?? (await getState(id, OLD_AUTO_SLOT));
  if (!saved || machine !== m) return false;
  const resume = () => {
    if (machine !== m) return;
    m.loadState(saved.state as SaveState);
    rewind.clear();
    acc = 0;
    const img = new Image();
    img.onload = () => ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    img.src = saved.thumb;
  };
  try {
    if (m.saveRam && saveTime > saved.time) {
      const before = m.saveState();
      const ram = m.saveRam.slice();
      const dirty = m.saveDirty;
      m.loadState(saved.state as SaveState);
      const old = m.saveRam;
      if (!old || old.length !== ram.length || ram.some((b, i) => b !== old[i])) {
        m.loadState(before);
        m.saveDirty = dirty;
        return resume;
      }
    }
    resume();
  } catch {
    return false; // 古い形式などは使わない
  }
  return true;
}
/** 続きを捨てて、電源を入れ直したところから */
function restartFromBeginning(): void {
  if (!machine) return;
  halted = null;
  machine.reset();
  applyCheats();
  rewind.clear();
  acc = 0;
  showToast('最初から始めました');
}

/** 書いている途中のセーブの数（閉じる瞬間に、書き終わっていなければ予備にも書く） */
let flushing = 0;
let saveFailed = false;
/** バッテリーバックアップの RAM が変わっていれば保存する */
async function flushSave(): Promise<void> {
  const mapper = machine;
  const id = currentSaveId;
  if (!mapper?.saveRam || !mapper.saveDirty || !id) return;
  mapper.saveDirty = false;
  flushing++;
  const ok = await saveSram(id, mapper.saveRam);
  flushing--;
  if (!ok) {
    mapper.saveDirty = true;
    // 1 秒ごとにやり直すので、知らせるのは最初の 1 回だけ
    if (!saveFailed) showToast('ゲームのセーブを端末に保存できていません。メニューの「書き出し」で控えを取ってください');
  }
  saveFailed = !ok;
}
// ゲームは何度かに分けて書くことが多いので、1 秒ごとにまとめて保存。アプリを閉じる・切り替えるときはすぐ保存
setInterval(() => void flushSave(), 1000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    void flushSave();
    void autoSave();
  }
});
window.addEventListener('pagehide', () => {
  const mapper = machine;
  if (mapper?.saveRam && (mapper.saveDirty || flushing > 0) && currentSaveId) {
    saveSramNow(currentSaveId, mapper.saveRam);
    mapper.saveDirty = false;
  }
});

romInput.addEventListener('change', async () => {
  const all = Array.from(romInput.files ?? []);
  romInput.value = '';
  const file = all[0];
  if (!file) return;
  // プレイステーションの CD（大きいので中身は読み込まない）
  const disc = await pickDisc(all);
  if (disc && 'error' in disc) {
    closeMenu();
    showToast(disc.error);
    return;
  }
  if (disc) {
    closeMenu();
    const started = await startRom(disc.name, new Uint8Array(0), disc.files);
    startedToast(started, undefined, 'メモリーカードを読み込みました');
    return;
  }
  let name = file.name;
  let data: Uint8Array = new Uint8Array(await file.arrayBuffer());
  if (isZip(data)) {
    // ZIP のままでも中の ROM を取り出して遊べる
    try {
      ({ name, data } = await unzipRom(data));
    } catch (e) {
      closeMenu();
      showToast(e instanceof Error ? e.message : 'ZIP を開けませんでした');
      return;
    }
  }
  const started = await startRom(name, data);
  closeMenu();
  startedToast(started);
});

// 前回の ROM があれば読み込んでおく（音は最初のタップで出始める）
void loadLastRom().then(async (rom) => {
  if (!rom || machine) return;
  // （ゲーム一覧ができる前に遊んでいた ROM も、ここで一覧に入る）
  const started = await startRom(rom.name, rom.data, rom.files, rom.ref, rom.cardId);
  if (started?.resumed || started?.older) startedToast(started, `「${baseName(rom.name)}」のつづきから再開しました`);
  else if (started) showToast(`前回の「${rom.name}」を読み込みました${started.loadedSave ? '（セーブデータあり）' : ''}`);
});

// ---- お知らせ ----
const toast = $('toast');
const toastText = $('toast-text');
const toastAction = $<HTMLButtonElement>('toast-action');
let toastTimer = 0;
function showToast(text: string, action?: { label: string; run: () => void; sticky?: boolean }): void {
  toastText.textContent = text;
  toastAction.hidden = !action;
  toastAction.textContent = action?.label ?? '';
  toastAction.onclick = action
    ? (e) => {
        e.stopPropagation();
        hideToast();
        action.run();
      }
    : null;
  toast.hidden = false;
  clearTimeout(toastTimer);
  // 更新のお知らせだけは押されるまで出しておく。ほかはしばらくしたら消える（ボタン付きは長めに）
  if (!action?.sticky) toastTimer = window.setTimeout(hideToast, action ? 6000 : 3000);
}
function hideToast(): void {
  clearTimeout(toastTimer);
  toast.hidden = true;
}
// お知らせを押すと（ボタン以外のところ）すぐ消える
toast.addEventListener('click', hideToast);

/**
 * ファイルをダウンロードフォルダに保存する。
 * ホーム画面に置いたアプリ（PWA）だと、ブラウザによってはダウンロードが黙って止まることがあるので、
 * 「共有」からも保存できるようにする（共有の画面で「ファイルに保存」や Google ドライブなどを選べる）
 */
function saveFile(data: BlobPart, name: string, done: string): void {
  // 中身の形式を JSON にすると、ブラウザが保存せずに画面に開いてしまうことがあるので、ただのデータとして渡す
  const blob = new Blob([data], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
  // 大きいファイル（64 は 10MB 近い）は書き込みに時間がかかるので、すぐには捨てない
  setTimeout(() => URL.revokeObjectURL(url), 120000);
  const file = new File([blob], name, { type: 'application/octet-stream' });
  const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
  if (nav.share && nav.canShare?.({ files: [file] })) {
    showToast(`${done}。ダウンロードに無いときは「共有」から保存してね`, {
      label: '共有',
      run: () => void nav.share({ files: [file], title: name }).catch(() => {}),
    });
  } else showToast(done);
}

// ---- PWA（オフライン対応・更新） ----
declare const __BUILD__: string;
const showUpdate = () => showToast('新しいバージョンがあります', { label: '更新', run: () => void updateSW(true), sticky: true });
let swReg: ServiceWorkerRegistration | undefined;
const updateSW = registerSW({
  onNeedRefresh: showUpdate,
  onOfflineReady() {
    showToast('オフラインでも使えるようになりました');
  },
  // ブラウザが新しい版を調べるのは、ふつうアプリを開き直したときだけ。
  // スマホのアプリは裏に置いたまま使い続けることが多いので、前に出てきたときと 30 分ごとにも調べる
  onRegisteredSW(_url, reg) {
    if (!reg) return;
    swReg = reg;
    let last = 0;
    const check = () => {
      // 前に「更新」を出したのに押さなかったときは、もう一度出す（新しい版は待っているので、調べ直しても知らせが来ない）
      if (reg.waiting) {
        showUpdate();
        return;
      }
      if (!navigator.onLine || Date.now() - last < 60_000) return;
      last = Date.now();
      void reg.update().catch(() => {});
    };
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') check();
    });
    setInterval(check, 30 * 60_000);
  },
});

// メニューの「更新を確認」
const versionLabel = document.getElementById('version');
if (versionLabel) versionLabel.textContent = `いまの版：${typeof __BUILD__ === 'string' ? __BUILD__ : '（開発中）'}`;
document.getElementById('check-update')?.addEventListener('click', async () => {
  const reg = swReg;
  if (!reg) {
    location.reload();
    return;
  }
  showToast('新しい版を調べています…');
  try {
    await reg.update();
  } catch {
    showToast('調べられませんでした（ネットにつながっているか確かめてね）');
    return;
  }
  // 見つかったら、ダウンロードが終わるのを少し待つ
  for (let i = 0; i < 20 && reg.installing; i++) await new Promise((r) => setTimeout(r, 250));
  if (reg.waiting) void updateSW(true);
  else showToast('いまの版が最新です');
});

resetButton.addEventListener('click', () => {
  if (machine && confirm('ゲームをリセットして最初から始めます。ゲームの中でセーブしたデータは消えません。よろしいですか？')) {
    // まだ保存していないゲーム内のセーブを先に保存しておく
    void flushSave();
    halted = null;
    machine.reset();
    applyCheats();
    bindScreen(machine);
  }
  closeMenu();
});

// ---- メニュー（どこでもセーブ・ゲーム一覧） ----
const menu = $('menu');
const slotsEl = $('slots');
const slotsHint = $('slots-hint');
const libraryEl = $('library');
const libraryHint = $('library-hint');
const SLOTS = 3;
/** クイックセーブの場所（上の 💾・📂 ボタン。メニューの一覧ではいちばん上） */
const QUICK = 0;
const slotName = (slot: number) => (slot === QUICK ? 'クイックセーブ' : `スロット ${slot}`);
let menuOpen = false;

$('menu-open').addEventListener('click', () => void openMenu());
$('menu-close').addEventListener('click', () => closeMenu());
// 外側（暗いところ）を押しても閉じる
menu.addEventListener('click', (e) => {
  if (e.target === menu) closeMenu();
});

// ---- ステレオ ----
const STEREO_KEY = 'nes-emu:stereo';
let stereo = true;
try {
  stereo = localStorage.getItem(STEREO_KEY) !== '0';
} catch {
  // 無視
}
const stereoButton = $<HTMLButtonElement>('stereo');
const showStereo = () => {
  stereoButton.textContent = stereo ? 'ステレオ：オン' : 'ステレオ：オフ';
  stereoButton.classList.toggle('accent', stereo);
  stereoButton.setAttribute('aria-pressed', String(stereo));
};
showStereo();
stereoButton.addEventListener('click', () => {
  stereo = !stereo;
  try {
    localStorage.setItem(STEREO_KEY, stereo ? '1' : '0');
  } catch {
    // 無視
  }
  machine?.setStereo(stereo ? 1 : 0);
  showStereo();
});

// ---- ドットをなめらかに（全部の本体で共通） ----
const SMOOTH_KEY = 'nes-emu:smooth';
const SMOOTH_MODES: [SmoothMode, string][] = [
  ['off', 'オフ'],
  ['light', '軽め'],
  ['strong', '強め'],
];
const smooth = new SmoothScreen($('screen-wrap'));
{
  let m: SmoothMode = 'off';
  try {
    const v = localStorage.getItem(SMOOTH_KEY);
    if (v === 'light' || v === 'strong') m = v;
  } catch {
    // 無視
  }
  smooth.setMode(m);
}
function renderSmooth(): void {
  const el = $('smooth-modes');
  el.replaceChildren();
  for (const [mode, label] of SMOOTH_MODES) {
    el.append(
      button(
        label,
        () => {
          if (!smooth.setMode(mode)) showToast('この端末では使えませんでした（GPU が使えません）');
          try {
            localStorage.setItem(SMOOTH_KEY, smooth.mode);
          } catch {
            // 無視
          }
          if (machine) smooth.draw(machine.frameBuffer, machine.width, machine.height, machine.crop);
          renderSmooth();
        },
        'btn' + (mode === smooth.mode ? ' accent' : ''),
      ),
    );
  }
}

// ---- 液晶っぽい色（ゲームボーイアドバンス。全部のソフトで共通） ----
const LCD_KEY = 'nes-emu:gba-lcd';
let lcdColor = false;
try {
  lcdColor = localStorage.getItem(LCD_KEY) === '1';
} catch {
  // 保存できない環境では毎回オフ
}
const lcdSection = $('lcd-section');
const lcdButton = $<HTMLButtonElement>('lcd');
function renderLcd(): void {
  lcdSection.hidden = !machine?.setLcdColor;
  lcdButton.textContent = lcdColor ? 'オン' : 'オフ';
  lcdButton.classList.toggle('accent', lcdColor);
  lcdButton.setAttribute('aria-pressed', String(lcdColor));
}
lcdButton.addEventListener('click', () => {
  lcdColor = !lcdColor;
  try {
    localStorage.setItem(LCD_KEY, lcdColor ? '1' : '0');
  } catch {
    // 無視
  }
  machine?.setLcdColor?.(lcdColor);
  renderLcd();
});

// ---- ゲームのセーブデータ（バッテリーバックアップ）の書き出し・読み込み ----
const sramSection = $('sram-section');
const savFile = $<HTMLInputElement>('sav-file');
function renderSram(): void {
  sramSection.hidden = !machine?.saveRam || !currentRom;
}
$('sav-export').addEventListener('click', () => {
  const ram = machine?.saveRam;
  if (!ram || !currentRom) return;
  void flushSave();
  saveFile(ram.slice(), `${baseName(currentRom.name)}.sav`, 'セーブデータを書き出しました');
});
savFile.addEventListener('change', async () => {
  const file = savFile.files?.[0];
  savFile.value = '';
  const m = machine;
  const rom = currentRom;
  const id = currentSaveId;
  const gameId = currentId;
  if (!file || !m?.saveRam || !rom || !id || !gameId) return;
  if (!confirm(`「${baseName(rom.name)}」のいまのセーブデータを、読み込むファイルで上書きして、ゲームを最初から始めます。よろしいですか？`)) return;
  const bytes = new Uint8Array(await file.arrayBuffer());
  // NINTENDO64 は RetroArch の .srm もそのまま読めるようにする（中の並びが違うので直す）
  const srm = m.system === 'n64' ? fromRetroArchSrm(bytes, m.saveRam) : null;
  // ファイルが短ければ足りないところはいまのまま、長ければ余りは使わない
  const next = srm ?? m.saveRam.slice();
  if (!srm) next.set(bytes.subarray(0, next.length));
  if (!(await saveSram(id, next))) {
    showToast('セーブデータを保存できませんでした');
    return;
  }
  // 作り直して、保存したセーブデータから始める（いまのセーブで上書きしないように）
  m.saveDirty = false;
  currentRom = null;
  currentId = null;
  const started = await startRom(
    rom.name,
    rom.data,
    currentFiles ?? undefined,
    currentFiles ? gameId : undefined,
    id !== gameId ? id : undefined,
    true,
  );
  closeMenu();
  showToast(started?.loadedSave ? 'セーブデータを読み込みました' : 'セーブデータを読み込めませんでした');
});

// ---- 改造コード（ゲームごとに覚える） ----
const CHEAT_KEY = 'nes-emu:cheats:';
const cheats = new CheatRunner();
function cheatList(): Cheat[] {
  if (!currentSaveId) return [];
  try {
    const v = JSON.parse(localStorage.getItem(CHEAT_KEY + currentSaveId) ?? '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
function saveCheats(list: Cheat[]): void {
  if (!currentSaveId) return;
  try {
    localStorage.setItem(CHEAT_KEY + currentSaveId, JSON.stringify(list));
  } catch {
    showToast('改造コードを保存できませんでした');
  }
  applyCheats(list);
}
/** オンのコードを本体にかけ直す */
function applyCheats(list = cheatList()): void {
  const m = machine;
  if (!m?.poke) {
    cheats.set('nes', [], null);
    return;
  }
  cheats.set(m.system, list, m as unknown as CheatTarget);
}
function renderCheats(): void {
  const m = machine;
  $('cheat-section').hidden = !m?.poke || !currentSaveId;
  if (!m) return;
  $('cheat-hint').textContent = `使えるコード：${CHEAT_HELP[m.system]}。おかしくなったらオフにしてリセットしてください`;
  const el = $('cheat-list');
  el.replaceChildren();
  const list = cheatList();
  list.forEach((c, i) => {
    const li = document.createElement('li');
    li.className = 'cheat';
    const info = document.createElement('div');
    info.className = 'info';
    info.textContent = c.name || '（名前なし）';
    const code = document.createElement('small');
    code.textContent = c.code.replace(/\n/g, ' ');
    info.append(code);
    const toggle = button(
      c.on ? 'オン' : 'オフ',
      () => {
        list[i].on = !list[i].on;
        saveCheats(list);
        renderCheats();
      },
      'btn' + (c.on ? ' accent' : ''),
    );
    const del = confirmButton('削除', '消す？', () => {
      list.splice(i, 1);
      saveCheats(list);
      renderCheats();
    }, 'btn del');
    li.append(info, toggle, del);
    el.append(li);
  });
}
$('cheat-add').addEventListener('click', () => {
  const m = machine;
  if (!m?.poke) return;
  const nameEl = $<HTMLInputElement>('cheat-name');
  const codeEl = $<HTMLTextAreaElement>('cheat-code');
  const code = codeEl.value.trim();
  try {
    parseCheat(m.system, code);
  } catch (e) {
    showToast(e instanceof Error ? e.message : 'コードを読めませんでした');
    return;
  }
  const list = cheatList();
  list.push({ name: nameEl.value.trim(), code, on: true });
  saveCheats(list);
  nameEl.value = '';
  codeEl.value = '';
  renderCheats();
  showToast('改造コードを追加しました（オン）');
});

// ---- プレイステーションの設定（全部のソフトで共通。最初はどちらもオン） ----
const PSX_FAST_KEY = 'nes-emu:psx-fastcd';
const PSX_TC_KEY = 'nes-emu:psx-truecolor';
const PSX_BOOT_KEY = 'nes-emu:psx-fastboot';
const PSX_AUTOFF_KEY = 'nes-emu:psx-autoff';
const loadFlag = (k: string) => {
  try {
    return localStorage.getItem(k) !== '0';
  } catch {
    return true;
  }
};
let psxFastCd = loadFlag(PSX_FAST_KEY);
let psxTrueColor = loadFlag(PSX_TC_KEY);
let psxFastBoot = loadFlag(PSX_BOOT_KEY);
let psxAutoFf = loadFlag(PSX_AUTOFF_KEY);
function applyPsxSettings(m: Machine | null): void {
  if (m?.system !== 'psx') return;
  (m as PsxMachine).setFastCd(psxFastCd);
  (m as PsxMachine).setTrueColor(psxTrueColor);
  (m as PsxMachine).setFastBoot(psxFastBoot);
}
function renderPsxSettings(): void {
  $('psx-section').hidden = machine?.system !== 'psx';
  for (const [id, on] of [
    ['psx-fastcd', psxFastCd],
    ['psx-truecolor', psxTrueColor],
    ['psx-fastboot', psxFastBoot],
    ['psx-autoff', psxAutoFf],
  ] as const) {
    const b = $<HTMLButtonElement>(id);
    b.textContent = on ? 'オン' : 'オフ';
    b.classList.toggle('accent', on);
    b.setAttribute('aria-pressed', String(on));
  }
}
for (const [id, key] of [
  ['psx-fastcd', PSX_FAST_KEY],
  ['psx-truecolor', PSX_TC_KEY],
  ['psx-fastboot', PSX_BOOT_KEY],
  ['psx-autoff', PSX_AUTOFF_KEY],
] as const) {
  $(id).addEventListener('click', () => {
    if (id === 'psx-fastcd') psxFastCd = !psxFastCd;
    else if (id === 'psx-truecolor') psxTrueColor = !psxTrueColor;
    else if (id === 'psx-fastboot') psxFastBoot = !psxFastBoot;
    else psxAutoFf = !psxAutoFf;
    const on = id === 'psx-fastcd' ? psxFastCd : id === 'psx-truecolor' ? psxTrueColor : id === 'psx-fastboot' ? psxFastBoot : psxAutoFf;
    try {
      localStorage.setItem(key, on ? '1' : '0');
    } catch {
      // 無視
    }
    applyPsxSettings(machine);
    renderPsxSettings();
  });
}

// ---- プレイステーションのディスクの入れかえ ----
$<HTMLInputElement>('disc-file').addEventListener('change', async (e) => {
  const input = e.target as HTMLInputElement;
  const all = Array.from(input.files ?? []);
  input.value = '';
  const m = machine;
  if (!all.length || m?.system !== 'psx' || !currentSaveId) return;
  const pick = await pickDisc(all);
  if (!pick) {
    showToast('CD のイメージ（.cue と .bin、または .iso）を選んでください');
    return;
  }
  if ('error' in pick) {
    showToast(pick.error);
    return;
  }
  try {
    const id = await discId(pick.files);
    if (id === currentId) {
      showToast('今入っているディスクと同じです');
      return;
    }
    const disc = await openDisc(pick.files);
    await flushSave();
    await autoSave();
    (m as PsxMachine).swapDisc(disc, numId(id));
    // これからは新しいディスクとして続ける（メモリーカードは同じものを使う）
    const cardId = currentSaveId;
    currentId = id;
    currentRom = { name: pick.name, data: new Uint8Array(0) };
    currentFiles = pick.files;
    rewind.clear();
    void putLibraryChecked({ id, name: pick.name, data: currentRom.data, files: pick.files, lastPlayed: Date.now(), cardId });
    void saveLastRom({ name: pick.name, data: currentRom.data, ref: id });
    document.title = `${baseName(pick.name)} - NES Emu`;
    closeMenu();
    showToast(`「${pick.name}」に入れかえました`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'ディスクを読み込めませんでした');
  }
});

// ---- プレイステーションの BIOS ----
const biosHint = $('bios-hint');
const biosClear = $<HTMLButtonElement>('bios-clear');
const biosFile = $<HTMLInputElement>('bios-file');
async function renderBios(): Promise<void> {
  const own = await loadBios();
  biosClear.hidden = !own;
  biosHint.textContent = own
    ? `自分の BIOS（${own.name}）を使っています`
    : '今は互換 BIOS（OpenBIOS）で動かしています。動かないゲームがあれば、本体から吸い出した BIOS（SCPH1001.BIN など）を選んでください';
}
biosFile.addEventListener('change', async () => {
  const file = biosFile.files?.[0];
  biosFile.value = '';
  if (!file) return;
  if (file.size !== 512 * 1024) {
    showToast('BIOS は 512KB のファイルです（SCPH1001.BIN など）');
    return;
  }
  const ok = await saveBios({ name: file.name, data: new Uint8Array(await file.arrayBuffer()) });
  showToast(ok ? 'BIOS を入れました。次にプレイステーションのゲームを開いたときから使います' : 'BIOS を保存できませんでした');
  await renderBios();
});
biosClear.addEventListener('click', async () => {
  await saveBios(null);
  showToast('互換 BIOS に戻しました');
  await renderBios();
});

// ---- ゲームボーイの色づけ（ソフトごとに覚える。最初は「おまかせ」） ----
const PALETTE_KEY = 'nes-emu:gbpal:';
const colorSection = $('color-section');
const palettesEl = $('palettes');

function paletteFor(id: string): string {
  try {
    return localStorage.getItem(PALETTE_KEY + id) ?? AUTO_ID;
  } catch {
    return AUTO_ID;
  }
}

const hex = (c: number) => `#${c.toString(16).padStart(6, '0')}`;
const dmgHex = (abgr: number) => hex(((abgr & 0xff) << 16) | (abgr & 0xff00) | ((abgr >> 16) & 0xff));

function renderPalettes(): void {
  palettesEl.replaceChildren();
  const id = currentId;
  colorSection.hidden = !machine?.colorable || !id;
  if (colorSection.hidden || !id) return;
  const chosen = paletteFor(id);
  const options: { id: string; name: string; colors: string[] }[] = [
    {
      id: AUTO_ID,
      name: 'おまかせ',
      colors: GB_PALETTES.find((p) => p.id === autoPalette(gbTitle()))!.bg.map(hex),
    },
    { id: MONO_ID, name: '白黒（液晶）', colors: Array.from(DMG_COLORS, dmgHex) },
    ...GB_PALETTES.map((p) => ({ id: p.id, name: p.name, colors: p.bg.map(hex) })),
  ];
  for (const o of options) {
    const b = button(
      '',
      () => {
        try {
          localStorage.setItem(PALETTE_KEY + id, o.id);
        } catch {
          // 無視
        }
        machine?.setPalette(o.id);
        renderPalettes();
      },
      'btn' + (o.id === chosen ? ' selected' : ''),
    );
    const sw = document.createElement('span');
    sw.className = 'swatch';
    for (const c of o.colors) {
      const i = document.createElement('i');
      i.style.background = c;
      sw.append(i);
    }
    const label = document.createElement('span');
    label.textContent = o.name;
    b.append(sw, label);
    palettesEl.append(b);
  }
}

/** 遊んでいるゲームボーイのソフトの題名（ヘッダー） */
function gbTitle(): string {
  const data = currentRom?.data;
  if (!data) return '';
  return String.fromCharCode(...data.subarray(0x134, 0x143)).replace(/\0.*$/s, '').trim();
}

async function openMenu(): Promise<void> {
  renderPalettes();
  renderLcd();
  renderSram();
  renderSmooth();
  renderFfSpeeds();
  renderFfSound();
  void renderBios();
  renderPsxSettings();
  renderCheats();
  $('disc-section').hidden = machine?.system !== 'psx' || !currentFiles;
  menuOpen = true; // 開いている間はゲームを止める
  menu.hidden = false;
  await Promise.all([renderSlots(), renderLibrary()]);
}

function closeMenu(): void {
  menuOpen = false;
  menu.hidden = true;
}

const pad2 = (n: number) => String(n).padStart(2, '0');
function formatTime(t: number): string {
  const d = new Date(t);
  return `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${pad2(d.getMinutes())}`;
}

/** 2 回押して実行するボタン（上書き・削除の確認。ダイアログを出さない） */
function confirmButton(label: string, confirmLabel: string, run: () => void, className = 'btn'): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = className;
  b.textContent = label;
  let armed = false;
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!armed) {
      armed = true;
      b.textContent = confirmLabel;
      b.classList.add('warn');
      setTimeout(() => {
        armed = false;
        b.textContent = label;
        b.classList.remove('warn');
      }, 3000);
      return;
    }
    run();
  });
  return b;
}

function button(label: string, run: () => void, className = 'btn'): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = className;
  b.textContent = label;
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    run();
  });
  return b;
}

/**
 * どこでもセーブの一覧に出す小さい画面。画面そのままの PNG は大きく、作るのに時間がかかる（プレイステーションは特に）ので、
 * 縮めて JPEG にする
 */
function makeThumb(): string {
  const w = 200;
  const h = Math.max(1, Math.round((w * canvas.height) / Math.max(1, canvas.width)));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d');
  if (!g) return canvas.toDataURL('image/jpeg', 0.8);
  g.imageSmoothingEnabled = true;
  g.drawImage(canvas, 0, 0, w, h);
  return c.toDataURL('image/jpeg', 0.8);
}

/**
 * どこでもセーブを、保存領域に加えてメモリにも置いておく（今のゲームのぶんだけ）。
 * スマホの保存領域は、大きなセーブ（プレイステーション・64 は数 MB）を書くのも読むのも遅いことがあるので、
 * セーブはメモリに置いた時点で終わりにして、保存領域へは後ろで書く。ロードもメモリにあればすぐ
 */
const stateCache = new Map<string, StoredState>();
let cacheFor: string | null = null;
function cacheOf(id: string): Map<string, StoredState> {
  if (cacheFor !== id) {
    stateCache.clear();
    cacheFor = id;
  }
  return stateCache;
}
/**
 * メモリに置くのは 1 つだけ（最後にセーブ・ロードしたもの）。
 * プレイステーション・64 のセーブは 1 つ 4〜9MB あるので、全部置くとスマホのメモリが足りなくなって重くなる
 */
function cachePut(id: string, slot: number, v: StoredState): void {
  const c = cacheOf(id);
  c.clear();
  c.set(`${slot}`, v);
}
/** ゲームを始めたら、空いた時間にいちばん新しいどこでもセーブを 1 つだけ読んでおく（最初のロードも速く） */
function prefetchStates(id: string): void {
  setTimeout(async () => {
    if (currentId !== id || cacheOf(id).size > 0) return;
    const metas = await Promise.all(Array.from({ length: SLOTS + 1 }, (_, i) => getStateMeta(id, i)));
    let best = -1;
    for (let i = 0; i <= SLOTS; i++) if (metas[i] && (best < 0 || metas[i]!.time > metas[best]!.time)) best = i;
    if (best < 0 || currentId !== id || cacheOf(id).size > 0) return;
    const v = await getState(id, best);
    if (v && currentId === id && cacheOf(id).size === 0) cachePut(id, best, v);
  }, 3000);
}

async function renderSlots(): Promise<void> {
  slotsEl.replaceChildren();
  const id = currentId;
  if (!machine || !id) {
    $('state-file-row').hidden = true;
    slotsHint.textContent = 'ゲームを選ぶと使えます';
    return;
  }
  slotsHint.textContent = '好きなところで保存して、いつでもそこから続けられます（⤓ でファイルに書き出せます）';
  $('state-file-row').hidden = false;
  // 時刻と画面だけ読む（中身はロードするときに読む）
  const cache = cacheOf(id);
  const metas = await Promise.all(
    Array.from({ length: SLOTS + 1 }, (_, i) => {
      const c = cache.get(`${i}`);
      return c ? Promise.resolve({ time: c.time, thumb: c.thumb }) : getStateMeta(id, i);
    }),
  );
  if (id !== currentId) return;
  slotsEl.replaceChildren();
  for (let slot = QUICK; slot <= SLOTS; slot++) {
    const saved = metas[slot];
    const row = document.createElement('div');
    row.className = 'slot';
    const thumb = document.createElement('img');
    thumb.className = 'thumb';
    thumb.alt = '';
    if (saved?.thumb) thumb.src = saved.thumb;
    const info = document.createElement('div');
    info.className = 'info';
    info.textContent = slotName(slot);
    const time = document.createElement('small');
    time.textContent = saved ? formatTime(saved.time) : '空き';
    info.append(time);
    const save = saved
      ? confirmButton('セーブ', '上書き？', () => void doSave(slot))
      : button('セーブ', () => void doSave(slot));
    const load = button('ロード', () => void doLoad(slot), 'btn accent');
    load.disabled = !saved;
    row.append(thumb, info, save, load);
    if (saved) {
      // ファイルに書き出す（バックアップ・不具合の調査用）
      const exp = button('⤓', () => void exportState(slot), 'btn');
      exp.title = 'ファイルに書き出す';
      exp.setAttribute('aria-label', `${slotName(slot)} をファイルに書き出す`);
      row.append(exp);
    }
    slotsEl.append(row);
  }
}

async function exportState(slot: number): Promise<void> {
  if (!currentRom || !currentId) return;
  const saved = cacheOf(currentId).get(`${slot}`) ?? (await getState(currentId, slot));
  if (!saved || !currentRom) return;
  const text = stateToJson(saved.state, { game: currentRom.name, time: saved.time, thumb: saved.thumb });
  saveFile(text, `${baseName(currentRom.name)}-slot${slot}.state.json`, 'どこでもセーブをファイルに書き出しました');
}
$<HTMLInputElement>('state-file').addEventListener('change', async (e) => {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file || !machine) return;
  try {
    const { state } = stateFromJson(await file.text());
    machine.loadState(state);
    halted = null;
    rewind.clear();
    acc = 0;
    closeMenu();
    showToast('ファイルからロードしました');
  } catch (err) {
    showToast(err instanceof Error && err.message.includes('セーブ') ? err.message : 'このファイルは読み込めませんでした');
  }
});

async function doSave(slot: number): Promise<void> {
  if (!machine || !currentId) return;
  const id = currentId;
  const value: StoredState = { time: Date.now(), thumb: makeThumb(), state: machine.saveState() };
  cachePut(id, slot, value);
  showToast(slot === QUICK ? 'クイックセーブしました' : `スロット ${slot} にセーブしました`);
  void renderSlots();
  // 保存領域へは後ろで書く（終わるのを待たずに遊べる）
  const ok = await putState(id, slot, value);
  if (!ok) showToast('セーブを保存領域に書けませんでした（アプリを閉じると消えます）');
}

async function doLoad(slot: number): Promise<void> {
  if (!machine || !currentId) return;
  const cache = cacheOf(currentId);
  const hit = cache.get(`${slot}`);
  const saved = hit ?? (await getState(currentId, slot));
  if (!saved) return;
  if (!hit) cachePut(currentId, slot, saved);
  try {
    // メモリに置いたものは、ロードしたあとのゲームに書きかえられないように写してから使う
    machine.loadState(structuredClone(saved.state) as SaveState);
    halted = null;
  } catch (e) {
    showToast(e instanceof Error ? e.message : 'ロードできませんでした');
    return;
  }
  rewind.clear();
  // 画面はセーブしたときの絵を出しておく（次のフレームで描き直される）
  const img = new Image();
  img.onload = () => ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  img.src = saved.thumb;
  acc = 0;
  closeMenu();
  showToast(slot === QUICK ? 'クイックロードしました' : `スロット ${slot} をロードしました`);
}

// ゲーム一覧はフォルダ式：最初に本体ごとのフォルダ、開くとその本体のゲーム
const FOLDERS: { system: System; name: string; icon: string }[] = [
  { system: 'nes', name: 'ファミコン', icon: '🎮' },
  { system: 'gb', name: 'ゲームボーイ', icon: '🕹️' },
  { system: 'ws', name: 'ワンダースワン', icon: '📟' },
  { system: 'gba', name: 'ゲームボーイアドバンス', icon: '🟣' },
  { system: 'snes', name: 'スーパーファミコン', icon: '🌈' },
  { system: 'psx', name: 'プレイステーション', icon: '💿' },
  { system: 'n64', name: 'NINTENDO64', icon: '🕹️' },
];
/** 開いているフォルダ（null ならフォルダの一覧） */
let openFolder: System | null = null;

function systemOf(entry: { data: Uint8Array; name: string; files?: DiscFile[] }): System | null {
  if (entry.files) return 'psx';
  return detectSystem(entry.data, entry.name);
}

async function renderLibrary(): Promise<void> {
  const list = await listLibrary();
  libraryEl.replaceChildren();
  if (!list.length) {
    libraryHint.textContent = 'まだありません。「ROM を追加」からゲームのファイルを選んでください';
    return;
  }
  libraryHint.textContent = '';
  if (openFolder === null) {
    for (const f of FOLDERS) {
      const games = list.filter((e) => systemOf(e) === f.system);
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.className = 'btn play folder';
      const name = document.createElement('span');
      name.textContent = `${f.icon} ${f.name}`;
      const count = document.createElement('small');
      const playing = machine?.system === f.system ? '・プレイ中のゲームあり' : '';
      count.textContent = `${games.length} 本${playing}`;
      b.append(name, count);
      b.addEventListener('click', () => {
        openFolder = f.system;
        void renderLibrary();
      });
      li.append(b);
      libraryEl.append(li);
    }
    return;
  }
  const folder = FOLDERS.find((f) => f.system === openFolder)!;
  const back = document.createElement('li');
  back.className = 'folder-head';
  back.append(
    button('← フォルダ一覧', () => {
      openFolder = null;
      void renderLibrary();
    }),
  );
  const title = document.createElement('span');
  title.textContent = `${folder.icon} ${folder.name}`;
  back.append(title);
  libraryEl.append(back);
  const games = list.filter((e) => systemOf(e) === openFolder);
  if (!games.length) libraryHint.textContent = 'このフォルダにはまだゲームがありません';
  for (const entry of games) libraryEl.append(libraryRow(entry));
}

function libraryRow(entry: LibraryEntry): HTMLLIElement {
  const li = document.createElement('li');
  const playing = entry.id === currentId;
  if (playing) li.className = 'current';
  const play = document.createElement('button');
  play.className = 'btn play';
  const name = document.createElement('span');
  name.textContent = baseName(entry.name);
  const when = document.createElement('small');
  when.textContent = playing ? 'プレイ中' : `最後に遊んだ日 ${formatTime(entry.lastPlayed)}`;
  play.append(name, when);
  play.addEventListener('click', async () => {
    if (playing) return closeMenu();
    closeMenu();
    const started = await startRom(entry.name, entry.data, entry.files, entry.id, entry.cardId);
    startedToast(started);
  });
  const del = confirmButton('削除', '消す？', async () => {
    await deleteLibrary(entry.id);
    await renderLibrary();
  }, 'btn del');
  li.append(play, del);
  return li;
}

// ---- 巻き戻し ----
// 10 フレームごとに状態を覚えておき（だいたい 10 秒ぶん。メモリは 24M バイトまで）、ボタンを押している間はそれを新しい順に戻す
class Rewind {
  private buf: SaveState[] = [];
  private cap = 60;
  private counter = 0;
  private every = 10;
  active = false;
  private popWait = 0;

  clear(): void {
    this.buf = [];
    this.counter = 0;
    this.every = 10;
  }

  /** ふつうに 1 フレーム進めたあと */
  record(m: Machine): void {
    if (++this.counter < this.every) return;
    this.counter = 0;
    const st = m.saveState();
    if (this.buf.length === 0) {
      const size = stateBytes(st);
      // 大きい本体（プレイステーションは 4MB・64 は 9MB くらい）は、覚える間隔をあけて、数も少なめにする。
      // 10 フレームごとに 4MB を写すと、スマホでは写すたびに引っかかり、メモリの片付けも増えてカクカクする
      const big = size > 2 << 20;
      this.cap = Math.max(4, Math.min(60, Math.floor((big ? 24 << 20 : 40 << 20) / Math.max(1, size))));
      this.every = big ? 60 : 10;
    }
    this.buf.push(st);
    if (this.buf.length > this.cap) this.buf.shift();
  }

  /** 巻き戻し中の 1 フレーム：3 フレームに 1 回 1 つ前に戻り、その絵を出す。戻れなければ false */
  step(m: Machine): boolean {
    if (this.popWait > 0) {
      this.popWait--;
      return true;
    }
    // いちばん古いものは残しておく（そこで止まる）
    const st = this.buf.length > 1 ? this.buf.pop() : this.buf[0];
    if (!st) return false;
    try {
      m.loadState(st);
    } catch {
      this.clear();
      return false;
    }
    this.popWait = 2;
    // 1 フレームだけ動かして、その時点の絵を作る（音は出さない）
    m.setButtons(0);
    m.runFrame();
    m.takeSamples();
    this.last = st;
    return true;
  }
  /** 最後に戻った状態（離したときにそこへ戻してから再開する） */
  last: SaveState | null = null;
}
function stateBytes(v: unknown): number {
  if (ArrayBuffer.isView(v)) return v.byteLength;
  if (Array.isArray(v)) return v.reduce((a: number, x) => a + stateBytes(x), 0);
  if (v && typeof v === 'object') return Object.values(v).reduce((a: number, x) => a + stateBytes(x), 0);
  return 8;
}
const rewind = new Rewind();
const rewindButton = $<HTMLButtonElement>('rewind');
const rewindOn = (e: Event) => {
  e.preventDefault();
  if (!machine) return;
  halted = null; // エラーで止まったところからも、巻き戻して戻れる
  rewind.active = true;
  rewind.last = null;
  rewindButton.classList.add('on');
};
const rewindOff = () => {
  if (!rewind.active) return;
  rewind.active = false;
  rewindButton.classList.remove('on');
  // 最後に見せた状態から続ける
  if (machine && rewind.last) machine.loadState(rewind.last);
  rewind.last = null;
  acc = 0;
};
rewindButton.addEventListener('pointerdown', rewindOn);
rewindButton.addEventListener('pointerup', rewindOff);
rewindButton.addEventListener('pointercancel', rewindOff);
rewindButton.addEventListener('pointerleave', rewindOff);
rewindButton.addEventListener('contextmenu', (e) => e.preventDefault());
window.addEventListener('keydown', (e) => {
  if (e.code === 'Backspace' && !e.repeat) rewindOn(e);
});
window.addEventListener('keyup', (e) => {
  if (e.code === 'Backspace') rewindOff();
});

// ---- 早送り ----
// クイックセーブ・ロード：メニューを開かずにすぐ。ロードは間違えて押すと今の続きが消えるので、2 回押す
$('qsave').addEventListener('click', () => {
  if (machine) void doSave(QUICK);
});
const qloadButton = $<HTMLButtonElement>('qload');
let qloadArmed = 0;
qloadButton.addEventListener('click', async () => {
  if (!machine || !currentId) return;
  if (Date.now() < qloadArmed) {
    qloadArmed = 0;
    qloadButton.classList.remove('on');
    await doLoad(QUICK);
    return;
  }
  const has = cacheOf(currentId).has(`${QUICK}`) || (await getStateMeta(currentId, QUICK)) !== null;
  if (!has) {
    showToast('クイックセーブがまだありません（💾 で保存）');
    return;
  }
  qloadArmed = Date.now() + 2500;
  qloadButton.classList.add('on');
  showToast('もう一度 📂 を押すとクイックロード');
  setTimeout(() => {
    if (Date.now() >= qloadArmed) qloadButton.classList.remove('on');
  }, 2600);
});
const ffButton = $<HTMLButtonElement>('ff');
/** 1〜3 倍は 0.25 刻み、その上は 4・6 倍 */
const FF_SPEEDS = [1.25, 1.5, 1.75, 2, 2.25, 2.5, 2.75, 3, 4, 6];
const FF_KEY = 'nes-emu:ff-speed';
let ffSpeed = 3;
try {
  const v = Number(localStorage.getItem(FF_KEY));
  if (FF_SPEEDS.includes(v)) ffSpeed = v;
} catch {
  // 無視
}
let fastForward = false;
let autoFfShown = false;
const showFf = () => {
  ffButton.classList.toggle('on', fastForward);
  ffButton.setAttribute('aria-pressed', String(fastForward));
  ffButton.textContent = fastForward ? `⏩×${ffSpeed}` : '⏩';
};
ffButton.addEventListener('click', () => {
  fastForward = !fastForward;
  showFf();
});

/** メニューの「早送りの速さ」 */
function renderFfSpeeds(): void {
  const el = $('ff-speeds');
  el.replaceChildren();
  for (const v of FF_SPEEDS) {
    el.append(
      button(
        `${v} 倍`,
        () => {
          ffSpeed = v;
          try {
            localStorage.setItem(FF_KEY, String(v));
          } catch {
            // 無視
          }
          showFf();
          renderFfSpeeds();
        },
        'btn' + (v === ffSpeed ? ' accent' : ''),
      ),
    );
  }
}

// ---- 早送り中の音 ----
type FfSound = 'pitch' | 'fast' | 'mute';
const FF_SOUND_KEY = 'nes-emu:ff-sound';
const FF_SOUNDS: [FfSound, string][] = [
  ['pitch', '高さそのまま'],
  ['fast', '高く速く'],
  ['mute', '消す'],
];
let ffSound: FfSound = 'pitch';
try {
  const v = localStorage.getItem(FF_SOUND_KEY);
  if (v === 'pitch' || v === 'fast' || v === 'mute') ffSound = v;
} catch {
  // 無視
}
const stretch = new TimeStretch();
function renderFfSound(): void {
  const el = $('ff-sound');
  el.replaceChildren();
  for (const [v, label] of FF_SOUNDS) {
    el.append(
      button(
        label,
        () => {
          ffSound = v;
          stretch.reset();
          try {
            localStorage.setItem(FF_SOUND_KEY, v);
          } catch {
            // 無視
          }
          renderFfSound();
        },
        'btn' + (v === ffSound ? ' accent' : ''),
      ),
    );
  }
}

/** 早送り中の音（「高く速く」のとき）は、間引いて高く速く鳴らす */
function decimate(samples: Float32Array, n: number): Float32Array {
  // 左・右が交互に並んでいるので、1 組ずつ縮める（1.5 倍などの半端な速さにも対応）。
  // 1 つおきに拾うだけだとザラザラした音になるので、まとめる範囲の平均をとる
  const frames = Math.floor(samples.length / 2 / n);
  const out = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    const a = Math.floor(i * n);
    const b = Math.max(a + 1, Math.floor((i + 1) * n));
    let l = 0;
    let r = 0;
    for (let j = a; j < b; j++) {
      l += samples[j * 2];
      r += samples[j * 2 + 1];
    }
    out[i * 2] = l / (b - a);
    out[i * 2 + 1] = r / (b - a);
  }
  return out;
}

/** 早送りで、実際に出せている速さ（重いゲームでは設定の倍率まで届かないので、それに合わせて音を縮める） */
let ffRatio = 1;

// 画面のリフレッシュレート（60Hz / 120Hz など）に関係なく、NES の 60.1fps で進める
/** 1 回の画面更新（60Hz で 16.7ms）のうち、ゲームを進めるのに使う時間の目安 */
const FRAME_BUDGET = 15;
let acc = 0;
let last = performance.now();
let frames = 0;
let fpsTime = last;

function loop(now: number): void {
  // 先に次を予約しておく（途中でエラーが起きても、画面全体が止まったままにならないように）
  requestAnimationFrame(loop);
  try {
    step(now);
  } catch (e) {
    console.error(e);
    halted = machine;
    rewind.active = false;
    rewindButton.classList.remove('on');
    showToast('エミュレーターの中でエラーが起きて止まりました。ロードか巻き戻しで戻れます', {
      label: '最初から',
      run: restartFromBeginning,
      sticky: true,
    });
  }
}

function step(now: number): void {
  const dt = now - last;
  last = now;
  if (machine && image && machine !== halted && !document.hidden && !menuOpen) {
    // プレイステーションのメモリーカードは本物どおり遅い（ゲームが 1 回読み書きするごとに画面 2 枚ぶん待つ）ので、
    // 「セーブ中です」の間は自動で早送りする
    const autoFf = !fastForward && psxAutoFf && machine.system === 'psx' && (machine as PsxMachine).cardBusy;
    const speed = fastForward ? ffSpeed : autoFf ? 4 : 1;
    // 自動の早送り中は、⏩ ボタンを光らせて分かるように
    if (autoFf !== autoFfShown) {
      autoFfShown = autoFf;
      ffButton.classList.toggle('on', fastForward || autoFf);
      ffButton.textContent = fastForward ? `⏩×${ffSpeed}` : autoFf ? '⏩💾' : '⏩';
    }
    // 本体ごとのフレームレート（ファミコン 60.1、ゲームボーイ 59.7、ワンダースワン 75.5）で進める
    const FRAME_MS = 1000 / machine.fps;
    acc = Math.min(acc + dt * speed, FRAME_MS * 3 * speed);
    // 絵を間引ける本体は、遅れているときは最後の 1 フレームだけ描く
    const canSkip = !!machine.setSkip;
    let ran = false;
    // 半フレーム分たまったら 1 フレーム進める（60Hz 画面で毎回 1 フレームになるように）
    let rewound = false;
    // 1 回の画面更新で使ってよい時間。処理が重くて追いつかないとき（特に早送り）に、
    // たまったぶんを一気に進めようとすると画面がたまにしか変わらずカクカクするので、時間で区切って残りは捨てる
    const began = performance.now();
    let cost = 0;
    let ranCount = 0;
    while (acc >= FRAME_MS / 2) {
      if (rewind.active) {
        // 巻き戻し中：ふつうの速さで、前の状態を順に見せる
        rewind.step(machine);
        rewound = true;
        acc -= FRAME_MS * speed;
        frames++;
        ran = true;
        continue;
      }
      const t0 = performance.now();
      if (ran && t0 - began + cost > FRAME_BUDGET) {
        acc = Math.min(acc, FRAME_MS / 2);
        break;
      }
      machine.setButtons(touch.read() | keyboard.read());
      if (cheats.active && machine.poke) cheats.apply(machine as unknown as CheatTarget);
      // このあとまだ進めるフレームがあるなら、このフレームの絵は省く
      if (machine.setSkip) machine.setSkip(canSkip && acc >= FRAME_MS * 1.5);
      machine.runFrame();
      rewind.record(machine);
      acc -= FRAME_MS;
      frames++;
      ranCount++;
      ran = true;
      cost = performance.now() - t0;
    }
    // プレイステーションは画面の大きさが変わる
    if (ran && image.data.buffer !== machine.frameBuffer.buffer) bindScreen(machine);
    if (ran) smooth.draw(machine.frameBuffer, machine.width, machine.height, machine.crop);
    if (ran && rewound) ctx.putImageData(image, -machine.crop, -machine.crop);
    else if (ran) {
      // 上下左右の 8 ドットは、実機のテレビでも見えない部分（左端の線やスクロールのちらつきが出る）なので切り落とす
      ctx.putImageData(image, -machine.crop, -machine.crop);
      const samples = machine.takeSamples();
      if (speed > 1) {
        // 設定の倍率ではなく、この画面更新で実際に進んだぶんだけ縮める。
        // 届いていないのに倍率どおり縮めると、音が足りなくなって途切れ途切れになる
        const actual = Math.min(speed, Math.max(1, (ranCount * FRAME_MS) / Math.max(1, dt)));
        ffRatio = ffRatio * 0.8 + actual * 0.2;
        if (ffSound === 'pitch') audio.push(stretch.process(samples, ffRatio));
        else if (ffSound === 'mute') audio.push(new Float32Array(Math.floor(samples.length / 2 / ffRatio) * 2));
        else audio.push(decimate(samples, ffRatio));
      } else {
        if (ffRatio !== 1) stretch.reset();
        ffRatio = 1;
        audio.push(samples);
      }
      machine.setAudio(audio.sampleRate, audio.rateAdjust());
    }
  }
  if (now - fpsTime >= 1000) {
    fpsLabel.textContent = machine ? `${Math.round((frames * 1000) / (now - fpsTime))} fps` : '';
    frames = 0;
    fpsTime = now;
  }
}
requestAnimationFrame(loop);

// 開発サーバーでだけ、動作確認用に中身を見られるようにする
if (import.meta.env.DEV) Object.assign(window, { emu: { machine: () => machine, audio } });
