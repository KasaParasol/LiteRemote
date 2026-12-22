// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// Key assignments of this device, for keys that its browser or OS keeps for
// itself (Ctrl+W, Alt+Tab, Win, ...) or that it does not have.
//
// A rule: { from: combo, to: combo }, combo: { code, ctrl, alt, shift, meta }.
//   Without modifiers on either side it replaces one key by another, held as long
//   as the key is held (e.g. CapsLock -> Win, so that CapsLock+E opens Explorer).
//   Otherwise pressing `from` taps `to` on the PC (e.g. Ctrl+Alt+W -> Ctrl+W).

const STORAGE = 'keymap';

/** The keys the host knows (src/main/input.js), with names to show. */
export const KEYS = [
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((c) => [`Key${c}`, c]),
  ...'0123456789'.split('').map((d) => [`Digit${d}`, d]),
  ...Array.from({ length: 24 }, (_, i) => [`F${i + 1}`, `F${i + 1}`]),
  ['Escape', 'Esc'], ['Tab', 'Tab'], ['CapsLock', 'CapsLock'], ['Space', 'Space'], ['Enter', 'Enter'], ['Backspace', 'BackSpace'],
  ['Insert', 'Insert'], ['Delete', 'Delete'], ['Home', 'Home'], ['End', 'End'], ['PageUp', 'PageUp'], ['PageDown', 'PageDown'],
  ['ArrowLeft', '←'], ['ArrowUp', '↑'], ['ArrowRight', '→'], ['ArrowDown', '↓'],
  ['PrintScreen', 'PrintScreen'], ['ScrollLock', 'ScrollLock'], ['NumLock', 'NumLock'], ['ContextMenu', 'アプリケーション'],
  ['ControlLeft', '左 Ctrl'], ['ControlRight', '右 Ctrl'], ['ShiftLeft', '左 Shift'], ['ShiftRight', '右 Shift'],
  ['AltLeft', '左 Alt'], ['AltRight', '右 Alt'], ['MetaLeft', '左 Win'], ['MetaRight', '右 Win'],
  ['Minus', '-'], ['Equal', '='], ['BracketLeft', '['], ['BracketRight', ']'], ['Backslash', '\\'], ['Semicolon', ';'],
  ['Quote', "'"], ['Backquote', '` / 半角全角'], ['Comma', ','], ['Period', '.'], ['Slash', '/'], ['IntlBackslash', '102 キーの \\'],
  ['IntlRo', 'ろ'], ['IntlYen', '￥'], ['Convert', '変換'], ['NonConvert', '無変換'], ['KanaMode', 'カタカナひらがな'],
  ...'0123456789'.split('').map((d) => [`Numpad${d}`, `テンキー ${d}`]),
  ['NumpadAdd', 'テンキー +'], ['NumpadSubtract', 'テンキー -'], ['NumpadMultiply', 'テンキー *'], ['NumpadDivide', 'テンキー /'],
  ['NumpadDecimal', 'テンキー .'], ['NumpadEnter', 'テンキー Enter'], ['NumpadComma', 'テンキー ,'],
  ['AudioVolumeMute', '消音'], ['AudioVolumeDown', '音量 -'], ['AudioVolumeUp', '音量 +'],
  ['MediaPlayPause', '再生/一時停止'], ['MediaStop', '停止'], ['MediaTrackNext', '次の曲'], ['MediaTrackPrevious', '前の曲'],
];
const NAMES = new Map(KEYS);
const MODIFIER_CODES = new Set(['ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight']);
const FLAGS = [['ctrl', 'Ctrl'], ['alt', 'Alt'], ['shift', 'Shift'], ['meta', 'Win']];

export const PRESETS = [
  ['Ctrl+Alt+W → Ctrl+W（タブ・ウィンドウを閉じる）', combo('KeyW', 'ctrl', 'alt'), combo('KeyW', 'ctrl')],
  ['Ctrl+Alt+Q → Ctrl+Q', combo('KeyQ', 'ctrl', 'alt'), combo('KeyQ', 'ctrl')],
  ['Ctrl+Alt+T → Ctrl+T（新しいタブ）', combo('KeyT', 'ctrl', 'alt'), combo('KeyT', 'ctrl')],
  ['Ctrl+Alt+N → Ctrl+N（新しいウィンドウ）', combo('KeyN', 'ctrl', 'alt'), combo('KeyN', 'ctrl')],
  ['Ctrl+Alt+Tab → Ctrl+Tab（次のタブ）', combo('Tab', 'ctrl', 'alt'), combo('Tab', 'ctrl')],
  ['Ctrl+Alt+F4 → Alt+F4（アプリを閉じる）', combo('F4', 'ctrl', 'alt'), combo('F4', 'alt')],
  ['Ctrl+Alt+` → Alt+Tab（前のウィンドウへ）', combo('Backquote', 'ctrl', 'alt'), combo('Tab', 'alt')],
  ['Ctrl+Alt+Home → Win（スタートメニュー）', combo('Home', 'ctrl', 'alt'), combo('MetaLeft')],
  ['Ctrl+Shift+Esc はそのまま → タスクマネージャー', combo('Escape', 'ctrl', 'shift'), combo('Escape', 'ctrl', 'shift')],
  ['CapsLock → Win（CapsLock+E などが Win+E に）', combo('CapsLock'), combo('MetaLeft')],
  ['右 Alt → Win', combo('AltRight'), combo('MetaLeft')],
  ['Mac: ⌘ → Ctrl（⌘C などが Ctrl+C に）', combo('MetaLeft'), combo('ControlLeft')],
];

function combo(code, ...modifiers) {
  return { code, ctrl: modifiers.includes('ctrl'), alt: modifiers.includes('alt'), shift: modifiers.includes('shift'), meta: modifiers.includes('meta') };
}

const hasModifiers = (c) => c.ctrl || c.alt || c.shift || c.meta;
export const isRemap = (rule) => !hasModifiers(rule.from) && !hasModifiers(rule.to);
export const describe = (c) => [...FLAGS.filter(([flag]) => c[flag]).map(([, name]) => name), NAMES.get(c.code) ?? c.code].join('+');

export class Keymap {
  rules = [];

  constructor() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE) ?? '[]');
      this.rules = Array.isArray(saved) ? saved.filter((rule) => NAMES.has(rule?.from?.code) && NAMES.has(rule?.to?.code)) : [];
    } catch {
      this.rules = [];
    }
  }

  /** The rule for this key press, if any. */
  match(event) {
    const exact = ({ from }) => from.code === event.code &&
      from.ctrl === event.ctrlKey && from.alt === event.altKey && from.shift === event.shiftKey && from.meta === event.metaKey;
    // A replaced key is replaced whatever else is held.
    return this.rules.find((rule) => !isRemap(rule) && exact(rule)) ??
      this.rules.find((rule) => isRemap(rule) && rule.from.code === event.code) ?? null;
  }

  add(rule) {
    // One rule per key press.
    this.rules = this.rules.filter(({ from }) => describe(from) !== describe(rule.from));
    this.rules.push(rule);
    this.#save();
  }

  remove(index) {
    this.rules.splice(index, 1);
    this.#save();
  }

  #save() {
    localStorage.setItem(STORAGE, JSON.stringify(this.rules));
  }
}

/** The settings dialog. */
export class KeymapDialog {
  #keymap;
  #root;
  #recording = null;

  constructor(root, keymap) {
    this.#root = root;
    this.#keymap = keymap;
    const $ = (selector) => root.querySelector(selector);
    for (const select of root.querySelectorAll('select.key')) select.append(...KEYS.map(([code, name]) => new Option(name, code)));
    $('[name=preset]').append(...PRESETS.map(([name], index) => new Option(name, String(index))));
    $('[name=preset]').onchange = ({ target }) => {
      const preset = PRESETS[Number(target.value)];
      if (preset) this.#addRule({ from: preset[1], to: preset[2] });
      target.value = '';
    };
    $('[data-record]').onclick = () => this.#record();
    $('[data-add]').onclick = () => this.#addRule({ from: this.#read('from'), to: this.#read('to') });
    $('[data-close]').onclick = () => this.close();
    // Recording sees the key before anything else on the page does.
    addEventListener('keydown', (event) => {
      if (!this.#recording) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (MODIFIER_CODES.has(event.code) || !NAMES.has(event.code)) return; // wait for the key that goes with them
      this.#write('from', { code: event.code, ctrl: event.ctrlKey, alt: event.altKey, shift: event.shiftKey, meta: event.metaKey });
      this.#stopRecording();
    }, true);
    this.#render();
  }

  open() {
    this.#root.hidden = false;
  }

  close() {
    this.#stopRecording();
    this.#root.hidden = true;
  }

  #read(side) {
    const field = (name) => this.#root.querySelector(`[name=${side}-${name}]`);
    return { code: field('code').value, ctrl: field('ctrl').checked, alt: field('alt').checked, shift: field('shift').checked, meta: field('meta').checked };
  }

  #write(side, value) {
    const field = (name) => this.#root.querySelector(`[name=${side}-${name}]`);
    field('code').value = value.code;
    for (const [flag] of FLAGS) field(flag).checked = value[flag];
  }

  #record() {
    this.#recording = true;
    const button = this.#root.querySelector('[data-record]');
    button.textContent = 'キーを押してください…';
    button.classList.add('active');
  }

  #stopRecording() {
    this.#recording = false;
    const button = this.#root.querySelector('[data-record]');
    button.textContent = '押して入力';
    button.classList.remove('active');
  }

  #addRule(rule) {
    this.#keymap.add(rule);
    this.#render();
  }

  #render() {
    const list = this.#root.querySelector('.rules');
    list.replaceChildren(...this.#keymap.rules.map((rule, index) => {
      const item = document.createElement('li');
      const text = document.createElement('span');
      text.textContent = `${describe(rule.from)} → ${describe(rule.to)}${isRemap(rule) ? '（押している間）' : ''}`;
      const remove = Object.assign(document.createElement('button'), { textContent: '削除', type: 'button' });
      remove.onclick = () => {
        this.#keymap.remove(index);
        this.#render();
      };
      item.append(text, remove);
      return item;
    }));
    if (this.#keymap.rules.length === 0) list.append(Object.assign(document.createElement('li'), { textContent: 'まだ割り当てはありません' }));
  }
}
