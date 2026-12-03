// Tabor shelf page (spec part 7): one-tap review. Plain JS, no build. Without it the page still works through its
// forms; with it, keep and toss are optimistic, undoable for 5 s, swipeable, and on the keyboard.
"use strict";
(function () {
  var csrfMeta = document.querySelector('meta[name="csrf"]');
  if (!csrfMeta) return;
  var csrf = csrfMeta.getAttribute("content");
  var baseMeta = document.querySelector('meta[name="base"]');
  var base = baseMeta ? baseMeta.getAttribute("content") || "" : ""; // "/shelf", or "" at the root

  var copyConnect = document.getElementById("copy-connect");
  if (copyConnect) copyConnect.addEventListener("click", async function () {
    var status = document.getElementById("connect-status");
    copyConnect.disabled = true;
    copyConnect.setAttribute("aria-busy", "true");
    status.textContent = "Copying…";
    try {
      await navigator.clipboard.writeText(document.getElementById("connect-command").textContent);
      status.textContent = "Copied. Run the command, then ask your agent to save one thing.";
    } catch (_) { status.textContent = "Copy failed. Select the command above and copy it."; }
    finally { copyConnect.disabled = false; copyConnect.removeAttribute("aria-busy"); }
  });

  var list = document.querySelector(".list");
  var toast = document.getElementById("toast");
  var toastMsg = document.getElementById("toast-msg");
  var undoBtn = document.getElementById("undo");
  var next = document.getElementById("next");
  var tab = list ? list.getAttribute("data-tab") : "review";
  var undoable = []; // {token, rows, action, until}
  var toastTimer = null;

  function post(path, body) {
    return fetch(base + path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify(body),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) { return { ok: res.ok, status: res.status, data: data }; });
    });
  }

  function rows() { return list ? Array.prototype.slice.call(list.querySelectorAll(".row:not([hidden])")) : []; }

  function countEl(t) { return document.querySelector('[data-count="' + t + '"]'); }
  function bump(t, by) {
    var el = countEl(t);
    if (el) el.textContent = String(Math.max(0, Number(el.textContent || 0) + by));
  }
  var STATE_TAB = { suggested: "review", kept: "shelf", tossed: "tossed" };
  function moveCounts(rs, action, sign) {
    rs.forEach(function (r) {
      var from = STATE_TAB[r.getAttribute("data-state")];
      var to = action === "keep" ? "shelf" : "tossed";
      if (from === to) return;
      bump(from, -sign);
      bump(to, sign);
    });
  }

  function showToast(msg, canUndo) {
    toastMsg.textContent = msg;
    undoBtn.hidden = !canUndo;
    toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toast.hidden = true; }, canUndo ? 5000 : 4000);
  }

  function afterChange() {
    var left = rows();
    var batch = document.querySelector(".batch");
    if (!left.length) {
      if (batch) batch.hidden = true;
      var n = countEl(tab);
      if (next && n && Number(n.textContent) > 0) next.hidden = false;
    } else if (batch) {
      var label = batch.querySelector(".muted"), total = countEl(tab);
      if (label && total) label.textContent = Number(total.textContent) > left.length ? "Showing " + left.length + " of " + total.textContent : left.length + " to review";
      // Keep-all keeps only what is still on screen.
      var form = batch.querySelector("form[data-review]");
      if (form) {
        Array.prototype.slice.call(form.querySelectorAll('input[name="ids"]')).forEach(function (i) { i.remove(); });
        left.forEach(function (r) {
          var i = document.createElement("input");
          i.type = "hidden"; i.name = "ids"; i.value = r.getAttribute("data-id");
          form.appendChild(i);
        });
        var b = form.querySelector("button");
        if (b && b.firstChild) b.firstChild.textContent = "Keep all " + left.length;
      }
    }
  }

  function hideRows(rs, dir) {
    rs.forEach(function (r) {
      r.style.setProperty("--gone-x", dir === "keep" ? "40px" : "-40px");
      r.classList.add("gone");
      setTimeout(function () { r.hidden = true; r.classList.remove("gone"); r.style.transform = ""; afterChange(); }, 170);
    });
  }
  function showRows(rs) {
    rs.forEach(function (r) { r.hidden = false; r.classList.remove("gone", "swipe-keep", "swipe-toss"); r.style.transform = ""; });
    var b = document.querySelector(".batch");
    if (b) b.hidden = false;
    if (next) next.hidden = true;
    afterChange();
  }

  function review(rs, action) {
    rs = rs.filter(function (r) { return !r.hidden && r.querySelector('form[data-review="' + action + '"]'); });
    if (!rs.length) return;
    var current = document.querySelector(".row.cur");
    var after = current && rs.indexOf(current) >= 0 ? nextRow(current, rs) : null;
    hideRows(rs, action);
    moveCounts(rs, action, 1);
    if (after) setCur(after);
    var ids = rs.map(function (r) { return r.getAttribute("data-id"); });
    var label = (action === "keep" ? (tab === "tossed" ? "Restored " : "Kept ") : "Tossed ") + (ids.length === 1 ? "1" : ids.length);
    post("/review", { ids: ids, action: action }).then(function (r) {
      if (!r.ok) throw new Error((r.data && r.data.error && r.data.error.message) || "refused");
      undoable.push({ token: r.data.token, rows: rs, action: action, until: Date.now() + (r.data.undoMs || 5000) });
      showToast(label, true);
    }).catch(function (e) {
      showRows(rs);
      moveCounts(rs, action, -1);
      showToast("Couldn't save that: " + e.message, false);
    });
  }

  function undo() {
    var h = undoable.pop();
    while (h && h.until < Date.now()) h = undoable.pop();
    if (!h) { showToast("Nothing to undo.", false); return; }
    showRows(h.rows);
    moveCounts(h.rows, h.action, -1);
    setCur(h.rows[0]);
    post("/review/undo", { token: h.token }).then(function (r) {
      if (r.ok) { showToast("Undone.", false); return; }
      hideRows(h.rows, h.action);
      moveCounts(h.rows, h.action, 1);
      showToast("Too late to undo: it's already on the shelf.", false);
    });
  }

  // ------------------------------------------------------------ clicks
  document.addEventListener("submit", function (ev) {
    var f = ev.target;
    if (f.matches("form[data-review]")) {
      ev.preventDefault();
      var action = f.getAttribute("data-review");
      var row = f.closest(".row");
      if (row) { review([row], action); return; }
      var ids = Array.prototype.slice.call(f.querySelectorAll('input[name="ids"]')).map(function (i) { return i.value; });
      review(rows().filter(function (r) { return ids.indexOf(r.getAttribute("data-id")) >= 0; }), action);
    } else if (f.matches("form[data-vis]")) {
      ev.preventDefault();
      var input = f.querySelector('input[name="visibility"]');
      var btn = f.querySelector("button");
      var want = input.value;
      btn.disabled = true;
      post("/visibility", { id: f.querySelector('input[name="id"]').value, visibility: want }).then(function (r) {
        btn.disabled = false;
        if (!r.ok) { showToast("Couldn't change that.", false); return; }
        var priv = r.data.visibility === "private";
        btn.setAttribute("aria-pressed", priv ? "true" : "false");
        btn.querySelector("b").textContent = priv ? "on" : "off";
        input.value = priv ? "shared" : "private";
        var meta = f.closest(".row").querySelector(".meta");
        var badge = meta.querySelector(".priv");
        if (priv && !badge) {
          var s = document.createElement("span");
          s.className = "badge priv"; s.textContent = "private";
          meta.appendChild(document.createTextNode(" · ")); meta.appendChild(s);
        } else if (!priv && badge) {
          if (badge.previousSibling && badge.previousSibling.nodeType === 3) badge.previousSibling.remove();
          badge.remove();
        }
        showToast(priv ? "Private: only you see it." : "Shared with your agents.", false);
      });
    }
  });
  if (undoBtn) undoBtn.addEventListener("click", undo); // the Boards tab has no toast

  // ------------------------------------------------------------ keyboard
  function setCur(r) {
    var old = document.querySelector(".row.cur");
    if (old) old.classList.remove("cur");
    if (!r) return;
    r.classList.add("cur");
    r.scrollIntoView({ block: "nearest" });
  }
  function nextRow(r, skip) {
    var all = rows();
    var i = all.indexOf(r);
    for (var j = i + 1; j < all.length; j++) if (!skip || skip.indexOf(all[j]) < 0) return all[j];
    for (var k = i - 1; k >= 0; k--) if (!skip || skip.indexOf(all[k]) < 0) return all[k];
    return null;
  }
  function move(by) {
    var all = rows();
    if (!all.length) return;
    var cur = document.querySelector(".row.cur");
    var i = cur ? all.indexOf(cur) : -1;
    setCur(all[Math.max(0, Math.min(all.length - 1, i + by))]);
  }
  document.addEventListener("keydown", function (ev) {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    var t = ev.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA")) {
      if (ev.key === "Escape") t.blur();
      return;
    }
    var cur = document.querySelector(".row.cur");
    switch (ev.key) {
      case "j": case "ArrowDown": move(1); break;
      case "k": case "ArrowUp": move(-1); break;
      case "a": if (cur) review([cur], "keep"); else move(1); break;
      case "x": if (cur) review([cur], "toss"); else move(1); break;
      case "A": var all = document.querySelector('.batch form[data-review="keep"]'); if (all) all.requestSubmit(); break;
      case "u": undo(); break;
      case "o": case "Enter": if (cur) { var d = cur.querySelector("details"); d.open = !d.open; } else return; break;
      case "/": var q = document.querySelector('input[name="q"]'); if (q) q.focus(); break;
      default: return;
    }
    ev.preventDefault();
  });

  // ------------------------------------------------------------ swipe (touch): right keeps, left tosses
  var sw = null;
  if (list) {
    list.addEventListener("pointerdown", function (ev) {
      if (ev.pointerType !== "touch") return;
      var r = ev.target.closest(".row");
      if (!r || ev.target.closest("button, a, input, select")) return;
      sw = { row: r, x: ev.clientX, y: ev.clientY, dx: 0, locked: null };
    });
    list.addEventListener("pointermove", function (ev) {
      if (!sw) return;
      var dx = ev.clientX - sw.x, dy = ev.clientY - sw.y;
      if (sw.locked === null && (Math.abs(dx) > 10 || Math.abs(dy) > 10)) sw.locked = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
      if (sw.locked !== "x") return;
      sw.dx = dx;
      sw.row.style.transform = "translateX(" + dx + "px)";
      sw.row.classList.toggle("swipe-keep", dx > 80 && !!sw.row.querySelector('form[data-review="keep"]'));
      sw.row.classList.toggle("swipe-toss", dx < -80 && !!sw.row.querySelector('form[data-review="toss"]'));
    });
    var end = function () {
      if (!sw) return;
      var s = sw; sw = null;
      s.row.classList.remove("swipe-keep", "swipe-toss");
      if (s.locked === "x" && s.dx > 80) review([s.row], "keep");
      else if (s.locked === "x" && s.dx < -80) review([s.row], "toss");
      s.row.style.transform = "";
    };
    list.addEventListener("pointerup", end);
    list.addEventListener("pointercancel", end);
    // A tap on a row makes it the current one for the keyboard.
    list.addEventListener("click", function (ev) {
      var r = ev.target.closest(".row");
      if (r && !ev.target.closest("button, a, input")) setCur(r);
    });
  }
})();
