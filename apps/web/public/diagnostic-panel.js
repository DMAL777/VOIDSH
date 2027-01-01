// 诊断面板（普通浏览器脚本，全局函数，只依赖 document / navigator.clipboard）。
// 契约：showDiagnostics(root, data) —— data.entries 每项 {scope, run, code}。
// 只接受：scope ∈ {host, plugin, tool}；run 为安全整数（0 表示无运行）；
// code 匹配 /^VSH_E_[A-Z0-9_]{1,64}$/。其余字段一律不展示、不复制。
// 按范围（scope）与任务（run）筛选；一键复制只含当前筛选下可见条目；
// 剪贴板不可用或失败时回退为可选中的文本框，供用户手工复制。
(function () {
  "use strict";

  var SCOPES = ["host", "plugin", "tool"];
  var SCOPE_LABELS = { host: "宿主", plugin: "插件", tool: "工具" };
  var CODE_RE = /^VSH_E_[A-Z0-9_]{1,64}$/;

  function el(tag, className) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    return node;
  }

  function textNode(parent, text, className) {
    var node = el("div", className);
    node.textContent = text;
    parent.appendChild(node);
    return node;
  }

  function validEntry(entry) {
    if (!entry || typeof entry !== "object") return false;
    if (SCOPES.indexOf(entry.scope) === -1) return false;
    if (!Number.isSafeInteger(entry.run)) return false;
    if (typeof entry.code !== "string" || !CODE_RE.test(entry.code)) return false;
    return true;
  }

  function selectFor(parent, className, options, onChange) {
    var select = el("select", className);
    for (var i = 0; i < options.length; i++) {
      var option = el("option");
      option.value = options[i].value;
      option.textContent = options[i].label;
      select.appendChild(option);
    }
    select.addEventListener("change", onChange);
    parent.appendChild(select);
    return select;
  }

  function showDiagnostics(root, data) {
    var entries = data && Array.isArray(data.entries) ? data.entries.filter(validEntry) : [];

    root.replaceChildren();
    var state = { scope: "all", run: "all" };

    var bar = el("div", "diag-bar");
    root.appendChild(bar);
    var scopeSelect = selectFor(bar, "diag-scope", [{ value: "all", label: "全部范围" }].concat(
      SCOPES.map(function (s) { return { value: s, label: SCOPE_LABELS[s] }; })
    ), function () {
      state.scope = scopeSelect.value;
      renderList();
    });
    var runSelect = selectFor(bar, "diag-run", [{ value: "all", label: "全部任务" }], function () {
      state.run = runSelect.value;
      renderList();
    });
    var runs = [];
    var seenRun = new Set();
    for (var j = 0; j < entries.length; j++) {
      if (!seenRun.has(entries[j].run)) {
        seenRun.add(entries[j].run);
        runs.push(entries[j].run);
      }
    }
    for (var k = 0; k < runs.length; k++) {
      var opt = el("option");
      opt.value = String(runs[k]);
      opt.textContent = runs[k] === 0 ? "任务 0（无运行）" : "任务 " + runs[k];
      runSelect.appendChild(opt);
    }
    var copyButton = el("button", "diag-copy");
    copyButton.type = "button";
    copyButton.textContent = "复制当前可见日志";
    copyButton.addEventListener("click", copyVisible);
    bar.appendChild(copyButton);
    var status = el("div", "diag-status");
    bar.appendChild(status);

    var list = el("div", "diag-list");
    root.appendChild(list);

    function visibleEntries() {
      return entries.filter(function (entry) {
        if (state.scope !== "all" && entry.scope !== state.scope) return false;
        if (state.run !== "all" && entry.run !== Number(state.run)) return false;
        return true;
      });
    }

    function renderList() {
      list.replaceChildren();
      var visible = visibleEntries();
      for (var i = 0; i < visible.length; i++) {
        var entry = visible[i];
        textNode(list, SCOPE_LABELS[entry.scope] + " · 任务 " + entry.run + " · " + entry.code, "diag-line");
      }
      if (visible.length === 0) {
        textNode(list, entries.length === 0 ? "暂无诊断条目" : "没有符合当前筛选的诊断条目", "diag-empty");
      }
      copyButton.disabled = visible.length === 0;
      status.textContent = "";
    }

    function visibleText() {
      return visibleEntries().map(function (entry) {
        return entry.scope + " " + entry.run + " " + entry.code;
      }).join("\n");
    }

    function done(message) {
      status.textContent = message;
    }

    function fallbackCopy(text) {
      // 剪贴板不可用时：给出可选中文本框，由用户手工复制（Ctrl+C / 系统菜单）。
      var textarea = el("textarea", "diag-fallback");
      textarea.value = text;
      root.appendChild(textarea);
      textarea.focus();
      try {
        textarea.setSelectionRange(0, text.length);
      } catch (err) {
        // 环境不支持选区时不抛错，用户仍可手工全选复制
      }
      done("剪贴板不可用，请在下方文本框中手工复制");
    }

    function copyVisible() {
      var text = visibleText();
      if (text.length === 0) return;
      try {
        var result = navigator.clipboard.writeText(text);
        if (result && typeof result.then === "function") {
          result.then(function () {
            done("已复制当前可见日志");
          }, function () {
            fallbackCopy(text);
          });
          return;
        }
        done("已复制当前可见日志");
      } catch (err) {
        fallbackCopy(text);
      }
    }

    renderList();
  }

  if (typeof globalThis !== "undefined") globalThis.showDiagnostics = showDiagnostics;
  if (typeof window !== "undefined") window.showDiagnostics = showDiagnostics;
})();