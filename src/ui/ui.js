// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

const $ = (id) => document.getElementById(id);

function element(tag, properties, ...children) {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
}

const METHODS = {
  video: ({ encoder, gpu, waitMs }) => `・${gpu ? 'GPU' : 'CPU'} 圧縮 (${encoder})${waitMs === undefined ? '' : `・端末側の待ち ${waitMs} ms`}`,
  tiles: ({ delayMs }) => `・差分${delayMs === undefined ? '' : `・表示まで ${delayMs} ms`}`,
};
const LIMITS = { bandwidth: '・回線が上限', cpu: '・PC の処理能力が上限' };
const statsLines = new Map(); // client id -> element

function render({ urls, clients, settings, certificate }) {
  for (const [name, value] of Object.entries(settings)) document.querySelector(`#settings [name=${name}]`).value = value;

  $('urls').replaceChildren(...urls.map(({ url, qr }) => element('div', { className: 'url' }, element('img', { src: qr, alt: '' }), url)));
  $('certificate').textContent = certificate
    ? `自己署名証明書で https 配信中（${new Date(certificate.validTo).toLocaleDateString()} まで有効）。初回はブラウザに警告が出ます。指紋 SHA-256 ${certificate.fingerprint} が一致することを確かめてから進んでください。`
    : 'http で配信中です。暗号化と Ctrl+W などの送信（Keyboard Lock）には https が必要です: scripts/generate-cert.ps1 で証明書を作ってください。';

  statsLines.clear();
  $('clients').replaceChildren(...clients.map((client) => {
    const status = !client.connected ? '未接続'
      : client.view ? `接続中・${client.view.name} (${client.view.width}×${client.view.height})${client.audio ? '・音声あり' : ''}` : '準備中';
    const stats = element('small');
    if (client.connected) statsLines.set(client.id, stats);
    const control = element('input', { type: 'checkbox', checked: client.control, onchange: ({ target }) => host.setControl(client.id, target.checked) });
    return element('li', {},
      element('div', { className: 'about' }, client.name, element('small', { textContent: status }), stats),
      element('label', {}, control, ' 操作を許可'),
      element('button', { textContent: '登録を解除', onclick: () => host.forget(client.id) }));
  }));
  if (clients.length === 0) $('clients').append(element('li', { textContent: 'まだ接続された端末はありません' }));
}

$('settings').onchange = ({ target }) => host.changeSettings({ [target.name]: target.value });
host.onStats(({ id, stats }) => {
  const line = statsLines.get(id);
  if (line) line.textContent = `送信 ${stats.width}×${stats.height}・${stats.fps} fps・${stats.mbps.toFixed(1)} Mbps・往復遅延 ${stats.rttMs} ms${METHODS[stats.method](stats)}${LIMITS[stats.limitedBy] ?? ''}`;
});
host.onState(render);
host.state().then(render);
