// Copyright 2026 KasaParasol
// SPDX-License-Identifier: Apache-2.0

// Hands this browser window to the page that opened it, which draws the host
// window here and takes the input. Also after a reload.
const seamless = window.opener?.liteRemoteSeamless;
if (seamless) seamless.adopt(window);
else {
  const notice = document.getElementById('notice');
  notice.textContent = '接続元のページが閉じられました。このウィンドウを閉じてください。';
  notice.hidden = false;
  notice.onclick = () => window.close();
}
