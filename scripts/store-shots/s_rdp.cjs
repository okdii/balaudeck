// Remote Desktop: a Windows-style session painted from a fake frame (an
// invented admin desktop — no real OS artwork), with a VNC tab beside it.
module.exports = async (page, opts = {}) => {
  await page.evaluate(() => {
    const paint = (W, H, mac) => {
      const c = document.createElement("canvas"); c.width = W; c.height = H;
      const g = c.getContext("2d");
      const portrait = H > W * 1.1;
      const LW = portrait ? 900 : 1600;
      const k = W / LW;
      g.scale(k, k);
      const w = LW, h = H / k;
      // wallpaper
      const bg = g.createLinearGradient(0, 0, w, h);
      if (mac) { bg.addColorStop(0, "#3b2a6b"); bg.addColorStop(0.6, "#7a3d6e"); bg.addColorStop(1, "#d77a4c"); }
      else { bg.addColorStop(0, "#0b3a5c"); bg.addColorStop(0.55, "#145e7a"); bg.addColorStop(1, "#1f8a8a"); }
      g.fillStyle = bg; g.fillRect(0, 0, w, h);
      g.globalAlpha = 0.12; g.fillStyle = "#fff";
      for (let i = 0; i < 6; i++) { g.beginPath(); g.arc(1300 - i * 120, 120 + i * 60, 260 - i * 30, 0, Math.PI * 2); g.fill(); }
      g.globalAlpha = 1;
      const font = (s, wt = 400) => (g.font = `${wt} ${s}px -apple-system, "Segoe UI", Helvetica, Arial, sans-serif`);
      const rr = (x, y, ww, hh, r) => { g.beginPath(); g.roundRect(x, y, ww, hh, r); };
      // desktop icons
      const icons = mac || portrait ? [] : [["Logs", "#f2c14e"], ["Backups", "#7cc8ff"], ["Scripts", "#9be59b"], ["Recycle", "#d0d6df"]];
      icons.forEach(([t, col], i) => { const y = 30 + i * 100; g.fillStyle = col; rr(34, y, 52, 42, 6); g.fill(); g.fillStyle = "#fff"; font(14, 500); g.textAlign = "center"; g.fillText(t, 60, y + 66); });
      g.textAlign = "left";
      // window
      const X = portrait ? 110 : mac ? 230 : 170, Y = mac ? 90 : 60, WW = portrait ? w - 140 : 1180, WH = h - (mac ? 200 : 170);
      g.shadowColor = "rgba(0,0,0,.45)"; g.shadowBlur = 40; g.shadowOffsetY = 12;
      g.fillStyle = "#f6f7f9"; rr(X, Y, WW, WH, mac ? 12 : 8); g.fill(); g.shadowColor = "transparent";
      g.fillStyle = mac ? "#e9e7ee" : "#ffffff"; rr(X, Y, WW, 44, mac ? 12 : 8); g.fill(); g.fillRect(X, Y + 30, WW, 14);
      if (mac) { [["#ff5f57", 0], ["#febc2e", 1], ["#28c840", 2]].forEach(([col, i]) => { g.fillStyle = col; g.beginPath(); g.arc(X + 22 + i * 20, Y + 22, 6.5, 0, 7); g.fill(); }); }
      else { g.fillStyle = "#555"; font(16); g.fillText("—", X + WW - 130, Y + 28); g.fillText("☐", X + WW - 85, Y + 28); g.fillText("✕", X + WW - 40, Y + 28); }
      g.fillStyle = "#222"; font(15, 600); g.fillText(mac ? "Studio — Render queue" : "Order Service — Admin console", X + (mac ? 90 : 18), Y + 28);
      // sidebar
      const SB = portrait ? 0 : 210;
      if (SB) { g.fillStyle = mac ? "#ecebf1" : "#eef1f5"; g.fillRect(X, Y + 44, SB, WH - 44); }
      const nav = mac ? ["Queue", "Renders", "Assets", "Machines", "Settings"] : ["Dashboard", "Orders", "Payments", "Inventory", "Services", "Event log"];
      if (SB) nav.forEach((t, i) => { if (i === 0) { g.fillStyle = mac ? "#d9d3ef" : "#d6e7f7"; rr(X + 10, Y + 60 + i * 40, 190, 32, 6); g.fill(); } g.fillStyle = "#333"; font(15, i === 0 ? 600 : 400); g.fillText(t, X + 26, Y + 81 + i * 40); });
      // header cards
      const cx = X + SB + 20, cy = Y + 64, gw = WW - SB - 40, cw = portrait ? (gw - 16) / 2 : (gw - 48) / 4;
      const cards = mac ? [["Jobs today", "48"], ["Rendering", "3"], ["Avg time", "6m 12s"], ["GPU", "71%"]] : [["Orders today", "1,284"], ["Revenue", "RM 92,410"], ["Failed payments", "7"], ["CPU", "38%"]];
      cards.forEach(([t, v], i) => { const x = cx + (portrait ? i % 2 : i) * (cw + 16), cy2 = cy + (portrait ? Math.floor(i / 2) * 108 : 0); const cyS = cy; { const cy = cy2; g.fillStyle = "#fff"; rr(x, cy, cw, 92, 10); g.fill(); g.strokeStyle = "#e3e6eb"; g.stroke(); g.fillStyle = "#6b7280"; font(14); g.fillText(t, x + 16, cy + 30); g.fillStyle = "#111"; font(28, 700); g.fillText(v, x + 16, cy + 70); } });
      // chart
      const gx = cx, gy = cy + (portrait ? 220 : 112), gh = 250, step = (gw - 60) / 15;
      g.fillStyle = "#fff"; rr(gx, gy, gw, gh, 10); g.fill(); g.strokeStyle = "#e3e6eb"; g.stroke();
      g.fillStyle = "#111"; font(15, 600); g.fillText(mac ? "Render time per job" : "Orders per hour", gx + 16, gy + 28);
      const pts = mac ? [5, 7, 6, 9, 8, 6, 5, 7, 6, 8, 9, 7, 6, 5, 6, 7] : [12, 18, 15, 22, 30, 41, 38, 52, 61, 58, 66, 72, 69, 80, 77, 90];
      const mx = Math.max(...pts);
      g.strokeStyle = "#eef0f3"; for (let i = 0; i < 4; i++) { g.beginPath(); g.moveTo(gx + 16, gy + 60 + i * 45); g.lineTo(gx + gw - 16, gy + 60 + i * 45); g.stroke(); }
      if (mac) { pts.forEach((p, i) => { const bh = (p / mx) * 160; g.fillStyle = "#8b6cf0"; rr(gx + 30 + i * step, gy + 225 - bh, step * 0.55, bh, 4); g.fill(); }); }
      else {
        g.beginPath(); pts.forEach((p, i) => { const x = gx + 30 + i * step, y = gy + 225 - (p / mx) * 160; i ? g.lineTo(x, y) : g.moveTo(x, y); });
        g.strokeStyle = "#1677c9"; g.lineWidth = 3; g.stroke(); g.lineTo(gx + 30 + 15 * step, gy + 225); g.lineTo(gx + 30, gy + 225); g.closePath(); g.fillStyle = "rgba(22,119,201,.12)"; g.fill(); g.lineWidth = 1;
      }
      // table
      const ty = gy + gh + 20, th = Y + WH - ty - 20;
      g.fillStyle = "#fff"; rr(gx, ty, gw, th, 10); g.fill(); g.strokeStyle = "#e3e6eb"; g.stroke();
      const cols = mac ? ["Job", "Scene", "Machine", "Status"] : ["Order", "Customer", "Total", "Status"];
      const rows = mac ? [["#2291", "lobby_v3", "render-02", "Rendering"], ["#2290", "street_night", "render-01", "Done"], ["#2289", "product_spin", "render-02", "Done"], ["#2288", "intro_titles", "render-03", "Done"]]
        : [["#100482", "Marcus Lee", "RM 129.90", "Paid"], ["#100481", "Aina Rahman", "RM 54.00", "Paid"], ["#100480", "Jason Tan", "RM 312.40", "Refund"], ["#100479", "Siti Nur", "RM 88.20", "Paid"], ["#100478", "Daniel Ong", "RM 41.50", "Paid"],
           ["#100477", "Priya Nair", "RM 76.00", "Paid"], ["#100476", "Hafiz Azman", "RM 219.90", "Paid"], ["#100475", "Grace Lim", "RM 33.10", "Paid"], ["#100474", "Arjun Das", "RM 158.00", "Refund"], ["#100473", "Nurul Huda", "RM 64.80", "Paid"],
           ["#100472", "Kevin Chua", "RM 98.40", "Paid"], ["#100471", "Farah Ismail", "RM 47.20", "Paid"], ["#100470", "Wei Jie", "RM 305.00", "Paid"], ["#100469", "Amir Hakim", "RM 22.90", "Paid"]];
      font(13, 600); g.fillStyle = "#6b7280"; const colW = gw / 4; cols.forEach((t, i) => g.fillText(t, gx + 20 + i * colW, ty + 30));
      rows.forEach((r, j) => { const y = ty + 62 + j * 34; if (y > ty + th - 14) return; font(14); r.forEach((t, i) => { g.fillStyle = i === 3 ? (t === "Refund" ? "#c2410c" : t === "Rendering" ? "#7c3aed" : "#15803d") : "#222"; g.fillText(t, gx + 20 + i * colW, y); }); });
      // taskbar / dock
      if (mac) { g.fillStyle = "rgba(255,255,255,.28)"; rr(w / 2 - 230, h - 78, 460, 64, 18); g.fill(); ["#5ac8fa", "#ff9f0a", "#34c759", "#af52de", "#ff375f", "#8e8e93"].forEach((col, i) => { g.fillStyle = col; rr(w / 2 - 210 + i * 72, h - 68, 48, 48, 11); g.fill(); }); }
      else {
        g.fillStyle = "rgba(15,23,32,.88)"; g.fillRect(0, h - 52, w, 52);
        ["#4fa3e0", "#f2c14e", "#5bd1a5", "#e0776b", "#b49cf0"].forEach((col, i) => { g.fillStyle = col; rr(w / 2 - 150 + i * 62, h - 42, 34, 34, 7); g.fill(); });
        g.fillStyle = "#fff"; font(14); g.textAlign = "right"; g.fillText("14:30", w - 20, h - 28); g.fillStyle = "#b9c2cc"; font(12); g.fillText("16/11/2026", w - 20, h - 11); g.textAlign = "left";
      }
      return g.getImageData(0, 0, W, H);
    };
    const frame = (img) => {
      const W = img.width, H = img.height, buf = new ArrayBuffer(8 + 8 + W * H * 4), dv = new DataView(buf);
      dv.setUint8(0, 1); dv.setUint16(2, 1, true); dv.setUint16(4, W, true); dv.setUint16(6, H, true);
      dv.setUint16(8, 0, true); dv.setUint16(10, 0, true); dv.setUint16(12, W, true); dv.setUint16(14, H, true);
      new Uint8ClampedArray(buf, 16).set(img.data);
      return buf;
    };
    let n = 0;
    window.__mockHook = (cmd, a) => {
      if (cmd !== "rdp_connect" && cmd !== "vnc_connect") return undefined;
      const mac = cmd === "vnc_connect";
      setTimeout(() => {
        // Follow the pane, like a session that resizes with the window.
        const st = document.querySelector(".rdp-canvas")?.parentElement?.getBoundingClientRect();
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const W = st && st.width > 50 ? Math.round(st.width * dpr) : 1600, H = st && st.height > 50 ? Math.round(st.height * dpr) : 900;
        a.events.onmessage({ type: "connected" });
        a.frames.onmessage(frame(paint(W, H, mac)));
        a.events.onmessage({ type: "stats", fps: 60, kbps: 412 });
      }, 300);
      n++;
      return mac ? { session_id: "v" + n, label: "studio-mac", via: null, desktop: "studio-mac" } : { session_id: "r" + n, label: "win-app-01", via: null };
    };
  });
  const open = async (name, folder) => {
    if (opts.mobile) return opts.openItem(name);
    await page.locator(".folder", { hasText: folder }).first().click();
    await page.waitForTimeout(250);
    await page.locator(".item", { hasText: name }).first().click();
  };
  if (process.env.WITH_VNC !== "0") { await open("studio-mac", "Home lab"); await page.waitForTimeout(1500); }
  await open("win-app-01", "Production");
  await page.waitForTimeout(2500);
  await page.mouse.move(2, 2);
};
