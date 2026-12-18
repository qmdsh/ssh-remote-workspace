window.__ModuleLoader__.load({id:`ssh-remote-workspace`,factory:require=>{var module={exports:{}};var exports=module.exports;Object.defineProperty(exports,Symbol.toStringTag,{value:`Module`});
/**
 * ssh-remote-workspace — browser half.
 *
 * Registers a settings page (设置 → SSH 远程工作区) that manages multiple SSH
 * connections and turns remote directories into DSH workspaces. Added
 * workspaces are normal DSH workspaces backed by a local anchor directory, so
 * they appear in the sidebar and in the "选择工作区" picker; the host half
 * detects sessions in those workspaces and directs the agent to the ssh_* tools.
 */
var React = require("react");
var h = React.createElement;
var useState = React.useState;
var useEffect = React.useEffect;
var useRef = React.useRef;

var API_BASE = "/ssh-remote-workspace";
var MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace";
var C = {
  text: "var(--dsw-alias-label-primary, #1f2329)",
  sub: "var(--dsw-alias-label-secondary, rgba(31,35,41,.72))",
  dim: "var(--dsw-alias-label-tertiary, rgba(31,35,41,.5))",
  bg: "var(--dsw-alias-bg-layer-2, rgba(127,127,127,.08))",
  bg3: "var(--dsw-alias-bg-layer-3, rgba(127,127,127,.14))",
  panel: "var(--dsw-alias-bg-layer-2, #ffffff)",
  border: "var(--dsw-alias-border-l2, rgba(127,127,127,.24))",
  borderStrong: "var(--dsw-alias-border-l3, rgba(127,127,127,.42))",
  brand: "#4d6bfe",
  ok: "var(--dsw-alias-state-success-primary, #2bb673)",
  err: "var(--dsw-alias-state-error-primary, #e5484d)",
  warn: "var(--dsw-alias-state-warn-primary, #e8a33d)"
};

var CSS = `
.sw-root{box-sizing:border-box;height:100%;width:100%;overflow-y:auto;color:` + C.text + `;font-family:inherit;line-height:1.55}
.sw-root *{box-sizing:border-box}
.sw-inner{max-width:920px;margin:0 auto;padding:18px 24px 48px}
.sw-h1{font-size:20px;font-weight:700;margin:0 0 6px}
.sw-intro{font-size:13px;color:` + C.sub + `;margin:0 0 18px;line-height:1.7}
.sw-sec{margin-top:22px}
.sw-sec-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:10px}
.sw-sec-title{font-size:13px;font-weight:700;color:` + C.sub + `;letter-spacing:.2px}
.sw-card{border:1px solid ` + C.border + `;border-radius:12px;padding:14px 16px;background:` + C.bg + `;margin-bottom:10px}
.sw-card-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.sw-card-title{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}
.sw-name{font-size:14.5px;font-weight:650}
.sw-pill{display:inline-flex;align-items:center;gap:4px;font-size:11.5px;padding:1px 8px;border-radius:999px;background:` + C.bg3 + `;color:` + C.sub + `;white-space:nowrap}
.sw-pill.ok{background:rgba(43,182,115,.14);color:` + C.ok + `}
.sw-pill.warn{background:rgba(232,163,61,.16);color:` + C.warn + `}
.sw-pill.err{background:rgba(229,72,77,.14);color:` + C.err + `}
.sw-card-meta{display:flex;flex-direction:column;gap:3px;margin-top:8px;font-size:12.5px;color:` + C.sub + `}
.sw-kv code{font-family:` + MONO + `;font-size:12px;padding:1px 6px;border-radius:5px;background:` + C.bg3 + `;color:` + C.text + `;word-break:break-all}
.sw-card-foot{display:flex;align-items:center;gap:8px;margin-top:10px;flex-wrap:wrap}
.sw-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.sw-btn{border:1px solid ` + C.border + `;background:transparent;color:` + C.text + `;border-radius:8px;padding:5px 11px;font-size:12.5px;font-weight:550;line-height:1.35;cursor:pointer;font-family:inherit;transition:background .15s,border-color .15s,color .15s;white-space:nowrap}
.sw-btn:hover{background:` + C.bg3 + `;border-color:` + C.borderStrong + `}
.sw-btn:disabled{opacity:.55;cursor:default}
.sw-btn-primary{background:` + C.brand + `;border-color:` + C.brand + `;color:#fff}
.sw-btn-primary:hover{background:` + C.brand + `;filter:brightness(1.08)}
.sw-btn-danger{color:` + C.err + `}
.sw-btn-danger:hover{border-color:` + C.err + `;background:rgba(229,72,77,.08)}
.sw-test{margin-top:10px;font-size:12.5px;padding:8px 10px;border-radius:8px;word-break:break-word;line-height:1.6}
.sw-test.ok{background:rgba(43,182,115,.1);color:` + C.ok + `}
.sw-test.err{background:rgba(229,72,77,.1);color:` + C.err + `}
.sw-empty{border:1px dashed ` + C.border + `;border-radius:12px;padding:18px 16px;font-size:13px;color:` + C.dim + `;text-align:center}
.sw-wsrow{display:flex;align-items:center;justify-content:space-between;gap:12px;border:1px solid ` + C.border + `;border-radius:10px;padding:10px 14px;margin-bottom:8px;background:` + C.bg + `}
.sw-ws-main{min-width:0}
.sw-ws-title{font-size:13.5px;font-weight:600;word-break:break-word}
.sw-ws-sub{font-size:12px;color:` + C.sub + `;font-family:` + MONO + `;word-break:break-all;margin-top:2px}
.sw-banner{border-radius:10px;padding:9px 12px;font-size:12.5px;margin-bottom:12px;line-height:1.6;word-break:break-word}
.sw-banner.err{background:rgba(229,72,77,.1);color:` + C.err + `}
.sw-banner.info{background:` + C.bg3 + `;color:` + C.sub + `}
.sw-mask{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;padding:22px;background:rgba(7,9,16,.5);-webkit-backdrop-filter:blur(3px);backdrop-filter:blur(3px)}
.sw-modal{width:min(620px,100%);max-height:min(760px,calc(100vh - 44px));display:flex;flex-direction:column;overflow:hidden;border-radius:16px;background:` + C.panel + `;border:1px solid ` + C.borderStrong + `;box-shadow:0 22px 70px rgba(0,0,0,.35);color:` + C.text + `}
.sw-mhead{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:15px 18px 10px;flex:none}
.sw-mtitle{font-size:15px;font-weight:700;word-break:break-word}
.sw-mx{width:28px;height:28px;border-radius:8px;border:1px solid ` + C.border + `;background:transparent;color:` + C.sub + `;font-size:16px;line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center;flex:none;font-family:inherit}
.sw-mx:hover{background:` + C.bg3 + `;color:` + C.text + `}
.sw-mbody{padding:4px 18px 14px;overflow-y:auto;min-height:0;flex:1}
.sw-mfoot{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:11px 18px;border-top:1px solid ` + C.border + `;flex:none;flex-wrap:wrap}
.sw-form-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px 14px}
@media (max-width:560px){.sw-form-grid{grid-template-columns:1fr}}
.sw-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.sw-field.full{grid-column:1/-1}
.sw-label{font-size:12.5px;font-weight:600;color:` + C.text + `}
.sw-hint{font-size:11.5px;color:` + C.dim + `;line-height:1.5}
.sw-input{width:100%;border:1px solid ` + C.border + `;border-radius:8px;padding:7px 10px;font-size:13px;background:` + C.bg + `;color:` + C.text + `;outline:none;font-family:inherit;transition:border-color .15s,box-shadow .15s}
.sw-input:focus{border-color:` + C.brand + `;box-shadow:0 0 0 3px rgba(77,107,254,.2)}
.sw-input.mono{font-family:` + MONO + `;font-size:12.5px}
.sw-check{display:flex;align-items:flex-start;gap:8px;font-size:12.5px;color:` + C.text + `;cursor:pointer;padding:6px 0}
.sw-check input{margin:3px 0 0}
.sw-tabs{display:flex;gap:0;border:1px solid ` + C.border + `;border-radius:8px;overflow:hidden;width:fit-content}
.sw-tab{border:none;background:transparent;color:` + C.sub + `;font-size:12.5px;font-weight:550;padding:5px 12px;cursor:pointer;font-family:inherit;line-height:1.4}
.sw-tab + .sw-tab{border-left:1px solid ` + C.border + `}
.sw-tab.active{background:` + C.bg3 + `;color:` + C.text + `}
.sw-textarea{width:100%;min-height:110px;border:1px solid ` + C.border + `;border-radius:8px;padding:8px 10px;font-size:12px;font-family:` + MONO + `;background:` + C.bg + `;color:` + C.text + `;outline:none;resize:vertical;line-height:1.5}
.sw-textarea:focus{border-color:` + C.brand + `;box-shadow:0 0 0 3px rgba(77,107,254,.2)}
.sw-inputrow{display:flex;align-items:center;gap:6px}
.sw-inputrow .sw-input{flex:1;min-width:0}
.sw-pill.auth{background:rgba(77,107,254,.12);color:` + C.brand + `}
.sw-pathbar{display:flex;align-items:center;gap:6px;margin-bottom:8px;flex-wrap:wrap}
.sw-pathbar .sw-input{flex:1;min-width:160px}
.sw-list{border:1px solid ` + C.border + `;border-radius:10px;background:` + C.bg + `;max-height:300px;min-height:120px;overflow-y:auto;padding:4px}
.sw-dir{display:flex;align-items:center;gap:8px;width:100%;text-align:left;border:none;background:transparent;color:` + C.text + `;border-radius:7px;padding:6px 9px;font-size:13px;cursor:pointer;font-family:inherit}
.sw-dir:hover{background:` + C.bg3 + `}
.sw-file{display:flex;align-items:center;gap:8px;padding:5px 9px;font-size:12.5px;color:` + C.dim + `;font-family:` + MONO + `}
.sw-curpath{font-family:` + MONO + `;font-size:12px;color:` + C.sub + `;word-break:break-all;min-width:0;flex:1}
.sw-toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:1300;background:rgba(20,20,28,.92);color:#fff;font-size:12.5px;padding:8px 16px;border-radius:999px;box-shadow:0 6px 22px rgba(0,0,0,.28);max-width:80vw;text-align:center}
.sw-icon{display:inline-flex;align-items:center;justify-content:center}
`;

async function api(path, opts) {
  opts = opts || {};
  var init = { method: opts.method || "GET", headers: {}, credentials: "same-origin" };
  if (opts.body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }
  var res;
  try {
    res = await fetch(API_BASE + path, init);
  } catch (e) {
    throw new Error("无法连接插件后端：" + ((e && e.message) || e));
  }
  var data = null;
  try { data = await res.json(); } catch (e) {}
  if (!res.ok) throw new Error((data && data.message) || ("请求失败（HTTP " + res.status + "）"));
  return data;
}

function emptyForm() {
  return {
    id: "", name: "", host: "", port: "", user: "",
    authType: "default", password: "",
    privateKeyMode: "file", identityFile: "~/.ssh/id_rsa", privateKeyContent: "",
    workspace: "", writableRoots: "", sandbox: true, deploy: true
  };
}

function authTypeOf(c) {
  if (c.authType === "password" || c.authType === "privateKey" || c.authType === "default") return c.authType;
  if (c.password) return "password";
  if (c.identityFile || c.privateKeyContent) return "privateKey";
  return "default";
}

function formFromConnection(c) {
  var authType = authTypeOf(c);
  return {
    id: c.id || "",
    name: c.name || "",
    host: c.host || "",
    port: c.port ? String(c.port) : "",
    user: c.user || "",
    authType: authType,
    password: c.password || "",
    privateKeyMode: c.privateKeyMode || (c.privateKeyContent && !c.identityFile ? "content" : "file"),
    identityFile: c.identityFile || "~/.ssh/id_rsa",
    privateKeyContent: c.privateKeyContent || "",
    workspace: c.workspace || "",
    writableRoots: (c.writableRoots || []).join(", "),
    sandbox: c.sandbox !== false,
    deploy: c.deploy !== false
  };
}

function authLabel(authType) {
  if (authType === "password") return "🔒 密码";
  if (authType === "privateKey") return "🔑 私钥";
  return "⚙️ 默认";
}

function SshIcon(props) {
  var size = (props && props.size) || 16;
  return h("span", { className: "sw-icon" },
    h("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round" },
      h("rect", { x: 3.5, y: 4.5, width: 17, height: 15, rx: 2.5 }),
      h("path", { d: "M7.5 9.5l3 2.5-3 2.5" }),
      h("path", { d: "M12.5 15h4" })
    )
  );
}

function SettingsPage() {
  var dataState = useState({ loading: true, connections: [], workspaces: [], error: "" });
  var data = dataState[0], setData = dataState[1];
  var formState = useState(null);
  var form = formState[0], setForm = formState[1];
  var savingState = useState(false);
  var saving = savingState[0], setSaving = savingState[1];
  var formErrState = useState("");
  var formError = formErrState[0], setFormError = formErrState[1];
  var testingState = useState({});
  var testing = testingState[0], setTesting = testingState[1];
  var testState = useState({});
  var testResults = testState[0], setTestResults = testState[1];
  var browserState = useState(null);
  var browser = browserState[0], setBrowser = browserState[1];
  var busyState = useState("");
  var busy = busyState[0], setBusy = busyState[1];
  var toastState = useState("");
  var toast = toastState[0], setToast = toastState[1];
  var keyFileRef = useRef(null);
  var keyImportRef = useRef(null);

  function applyState(res) {
    if (res && Array.isArray(res.connections)) {
      setData({ loading: false, connections: res.connections, workspaces: Array.isArray(res.workspaces) ? res.workspaces : [], error: "" });
    }
  }

  function reload() {
    return api("/state").then(function (res) {
      applyState(res);
    }).catch(function (e) {
      setData(function (prev) {
        return { loading: false, connections: prev.connections, workspaces: prev.workspaces, error: e.message || String(e) };
      });
    });
  }

  useEffect(function () { reload(); }, []);
  useEffect(function () {
    if (!toast) return;
    var timer = setTimeout(function () { setToast(""); }, 3600);
    return function () { clearTimeout(timer); };
  }, [toast]);

  function setField(key, value) {
    setForm(function (prev) { return prev ? Object.assign({}, prev, { [key]: value }) : prev; });
  }

  function openCreate() {
    setFormError("");
    setForm(emptyForm());
  }

  function openEdit(c) {
    setFormError("");
    setForm(formFromConnection(c));
  }

  function pickIdentityFile(ev) {
    var file = ev.target && ev.target.files && ev.target.files[0];
    ev.target.value = "";
    if (!file) return;
    if (typeof file.path === "string" && file.path) setField("identityFile", file.path);
    else if (file.name) setField("identityFile", file.name);
    if (file.text) {
      file.text().then(function (text) {
        if (text && text.trim()) setField("privateKeyContent", text.trim());
      }).catch(function () {});
    }
  }

  function importKeyContent(ev) {
    var file = ev.target && ev.target.files && ev.target.files[0];
    ev.target.value = "";
    if (!file || !file.text) return;
    file.text().then(function (text) {
      if (text && text.trim()) setField("privateKeyContent", text.trim());
    }).catch(function () {});
  }

  function saveForm(ev) {
    if (ev && ev.preventDefault) ev.preventDefault();
    if (!form || saving) return;
    setSaving(true);
    setFormError("");
    var authType = form.authType === "password" || form.authType === "privateKey" ? form.authType : "default";
    var payload = {
      name: String(form.name || "").trim(),
      host: String(form.host || "").trim(),
      user: String(form.user || "").trim(),
      authType: authType,
      workspace: String(form.workspace || "").trim(),
      sandbox: !!form.sandbox,
      deploy: !!form.deploy
    };
    if (form.id) payload.id = form.id;
    if (String(form.port || "").trim()) payload.port = Number(String(form.port).trim());
    if (authType === "password") {
      payload.password = String(form.password || "");
    } else if (authType === "privateKey") {
      var keyMode = form.privateKeyMode === "content" ? "content" : "file";
      payload.privateKeyMode = keyMode;
      if (keyMode === "content") payload.privateKeyContent = String(form.privateKeyContent || "").trim();
      else payload.identityFile = String(form.identityFile || "").trim();
    } else if (String(form.identityFile || "").trim() && String(form.identityFile || "").trim() !== "~/.ssh/id_rsa") {
      payload.identityFile = String(form.identityFile || "").trim();
    }
    if (String(form.writableRoots || "").trim()) payload.writableRoots = String(form.writableRoots).trim();
    var editing = !!form.id;
    var editedId = form.id;
    api("/connections", { method: "POST", body: { connection: payload } }).then(function (res) {
      applyState(res);
      setForm(null);
      if (editedId) {
        setTestResults(function (prev) { var n = Object.assign({}, prev); delete n[editedId]; return n; });
      }
      setToast(editing ? "连接已更新" : "连接已添加");
    }).catch(function (e) {
      setFormError(e.message || String(e));
    }).finally(function () {
      setSaving(false);
    });
  }

  function removeConnection(c) {
    var linked = (data.workspaces || []).filter(function (w) { return w.connectionId === c.id; }).length;
    var msg = "确定删除 SSH 连接「" + c.name + "」吗？";
    if (linked > 0) msg += "\n关联的 " + linked + " 个 SSH 工作区也会一并移除（不会删除远端文件）。";
    if (!window.confirm(msg)) return;
    setBusy("conn:" + c.id);
    api("/connections/" + encodeURIComponent(c.id), { method: "DELETE" }).then(function (res) {
      applyState(res);
      setToast("已删除连接「" + c.name + "」");
    }).catch(function (e) {
      setData(function (prev) { return Object.assign({}, prev, { error: e.message || String(e) }); });
    }).finally(function () {
      setBusy("");
    });
  }

  function testConnection(c) {
    setTesting(function (prev) { var n = Object.assign({}, prev); n[c.id] = true; return n; });
    api("/connections/" + encodeURIComponent(c.id) + "/test", { method: "POST" }).then(function (res) {
      setTestResults(function (prev) { var n = Object.assign({}, prev); n[c.id] = res; return n; });
    }).catch(function (e) {
      setTestResults(function (prev) { var n = Object.assign({}, prev); n[c.id] = { ok: false, message: e.message || String(e) }; return n; });
    }).finally(function () {
      setTesting(function (prev) { var n = Object.assign({}, prev); delete n[c.id]; return n; });
    });
  }

  function loadBrowse(connectionId, path) {
    setBrowser(function (prev) {
      if (!prev) return prev;
      var next = Object.assign({}, prev, { loading: true, error: "" });
      if (typeof path === "string" && path) next.pathInput = path;
      return next;
    });
    var query = "/remote/list?connection=" + encodeURIComponent(connectionId) + (path ? "&path=" + encodeURIComponent(path) : "");
    return api(query).then(function (res) {
      setBrowser(function (prev) {
        if (!prev) return prev;
        return Object.assign({}, prev, {
          loading: false, error: "", path: res.path || "", parent: res.parent || null,
          home: res.home || "", entries: Array.isArray(res.entries) ? res.entries : [], pathInput: res.path || prev.pathInput || ""
        });
      });
    }).catch(function (e) {
      setBrowser(function (prev) {
        if (!prev) return prev;
        return Object.assign({}, prev, { loading: false, error: e.message || String(e) });
      });
    });
  }

  function openBrowser(c) {
    setBrowser({
      connectionId: c.id, connectionName: c.name, path: "", pathInput: c.workspace || "",
      home: "", parent: null, entries: [], loading: true, error: ""
    });
    loadBrowse(c.id, c.workspace || "");
  }

  function addWorkspaceFromBrowser() {
    if (!browser || browser.loading || browser.error || !browser.path || busy === "add") return;
    setBusy("add");
    setBrowser(function (prev) { return prev ? Object.assign({}, prev, { loading: true, error: "" }) : prev; });
    api("/workspaces", { method: "POST", body: { connectionId: browser.connectionId, remotePath: browser.path } }).then(function (res) {
      applyState(res);
      setBrowser(null);
      var title = (res.workspace && res.workspace.title) || browser.path;
      setToast(res.existing ? "该远端目录已经是工作区了" : "已添加工作区「" + title + "」，可在左侧或新会话的「选择工作区」中选择");
    }).catch(function (e) {
      setBrowser(function (prev) { return prev ? Object.assign({}, prev, { loading: false, error: e.message || String(e) }) : prev; });
    }).finally(function () {
      setBusy("");
    });
  }

  function removeWorkspace(ws) {
    if (!window.confirm("移除 SSH 工作区「" + ws.title + "」？\n只会取消注册并删除本地占位目录，不会删除远端文件。")) return;
    setBusy("ws:" + ws.id);
    api("/workspaces/" + encodeURIComponent(ws.id), { method: "DELETE" }).then(function (res) {
      applyState(res);
      setToast("已移除工作区「" + ws.title + "」");
    }).catch(function (e) {
      setData(function (prev) { return Object.assign({}, prev, { error: e.message || String(e) }); });
    }).finally(function () {
      setBusy("");
    });
  }

  function renderField(label, hint, input) {
    return h("div", { className: "sw-field" },
      h("label", { className: "sw-label" }, label),
      input,
      hint ? h("div", { className: "sw-hint" }, hint) : null
    );
  }

  function renderFormModal() {
    if (!form) return null;
    var editing = !!form.id;
    return h("div", { className: "sw-mask", onClick: function (ev) { if (ev.target === ev.currentTarget && !saving) setForm(null); } },
      h("form", { className: "sw-modal", onSubmit: saveForm },
        h("div", { className: "sw-mhead" },
          h("div", { className: "sw-mtitle" }, editing ? "编辑 SSH 连接" : "新增 SSH 连接"),
          h("button", { type: "button", className: "sw-mx", onClick: function () { if (!saving) setForm(null); }, "aria-label": "关闭" }, "×")
        ),
        h("div", { className: "sw-mbody" },
          formError ? h("div", { className: "sw-banner err" }, formError) : null,
          h("div", { className: "sw-form-grid" },
            renderField("名称", "用于在工作区和工具里识别这台机器", h("input", {
              className: "sw-input", value: form.name, autoFocus: true, placeholder: "例如 dev / 测试机",
              onChange: function (ev) { setField("name", ev.target.value); }
            })),
            renderField("SSH 主机", "主机名 / IP，或 ~/.ssh/config 里的 Host 别名", h("input", {
              className: "sw-input mono", value: form.host, placeholder: "例如 192.168.1.100 或 test-env",
              onChange: function (ev) { setField("host", ev.target.value); }
            })),
            renderField("用户名", "留空使用 ssh config 里的默认用户", h("input", {
              className: "sw-input mono", value: form.user, placeholder: "root / ubuntu",
              onChange: function (ev) { setField("user", ev.target.value); }
            })),
            renderField("端口（可选）", "留空使用 22 或 ssh config 里的 Port", h("input", {
              className: "sw-input", value: form.port, placeholder: "22", inputMode: "numeric",
              onChange: function (ev) { setField("port", ev.target.value); }
            })),
            h("div", { className: "sw-field full" },
              h("label", { className: "sw-label" }, "认证方式"),
              h("select", {
                className: "sw-input", value: form.authType,
                onChange: function (ev) { setField("authType", ev.target.value); }
              },
                h("option", { value: "default" }, "默认（ssh config / ssh-agent）"),
                h("option", { value: "password" }, "🔒 密码登录"),
                h("option", { value: "privateKey" }, "🔑 私钥登录")
              ),
              h("div", { className: "sw-hint" },
                form.authType === "password"
                  ? "通过 OpenSSH SSH_ASKPASS 自动回答密码；密码只保存在本机 0600 配置文件中"
                  : form.authType === "privateKey"
                    ? "使用私钥文件路径或私钥内容，通过 ssh -i 登录（BatchMode=yes）"
                    : "使用 ~/.ssh/config 与 ssh-agent（BatchMode=yes，不读取密码）")
            ),
            form.authType === "password"
              ? h("div", { className: "sw-field full" },
                  h("label", { className: "sw-label" }, "SSH 密码"),
                  h("input", {
                    className: "sw-input", type: "password", value: form.password, placeholder: "登录目标机的密码",
                    autoComplete: "new-password",
                    onChange: function (ev) { setField("password", ev.target.value); }
                  })
                )
              : null,
            form.authType === "privateKey"
              ? h("div", { className: "sw-field full" },
                  h("label", { className: "sw-label" }, "私钥"),
                  h("div", { className: "sw-tabs" },
                    h("button", {
                      type: "button", className: "sw-tab" + (form.privateKeyMode !== "content" ? " active" : ""),
                      onClick: function () { setField("privateKeyMode", "file"); }
                    }, "📁 私钥文件"),
                    h("button", {
                      type: "button", className: "sw-tab" + (form.privateKeyMode === "content" ? " active" : ""),
                      onClick: function () { setField("privateKeyMode", "content"); }
                    }, "📝 私钥内容")
                  ),
                  form.privateKeyMode === "content"
                    ? h("div", { style: { marginTop: 6 } },
                        h("textarea", {
                          className: "sw-textarea", value: form.privateKeyContent,
                          placeholder: "-----BEGIN OPENSSH PRIVATE KEY-----",
                          onChange: function (ev) { setField("privateKeyContent", ev.target.value); }
                        }),
                        h("div", { className: "sw-actions", style: { marginTop: 6 } },
                          h("input", { type: "file", ref: keyImportRef, style: { display: "none" }, onChange: importKeyContent }),
                          h("button", {
                            type: "button", className: "sw-btn",
                            onClick: function () { if (keyImportRef.current) keyImportRef.current.click(); }
                          }, "从文件导入私钥")
                        ),
                        h("div", { className: "sw-hint" }, "私钥内容会写入本机 ~/.dsh/ssh-keys/key-<hash>.pem（0600），不会外传")
                      )
                    : h("div", { style: { marginTop: 6 } },
                        h("div", { className: "sw-inputrow" },
                          h("input", {
                            className: "sw-input mono", value: form.identityFile, placeholder: "~/.ssh/id_ed25519",
                            onChange: function (ev) { setField("identityFile", ev.target.value); }
                          }),
                          h("input", { type: "file", ref: keyFileRef, style: { display: "none" }, onChange: pickIdentityFile }),
                          h("button", {
                            type: "button", className: "sw-btn",
                            onClick: function () { if (keyFileRef.current) keyFileRef.current.click(); }
                          }, "浏览…")
                        ),
                        h("div", { className: "sw-hint" }, "通过 ssh -i 使用本机私钥文件")
                      )
                )
              : null,
            h("div", { className: "sw-field full" },
              h("label", { className: "sw-label" }, "默认远端工作区"),
              h("input", {
                className: "sw-input mono", value: form.workspace, placeholder: "/home/ubuntu/project",
                onChange: function (ev) { setField("workspace", ev.target.value); }
              }),
              h("div", { className: "sw-hint" }, "未选择 SSH 工作区时，ssh_* 工具默认在这个远端目录执行")
            ),
            h("div", { className: "sw-field full" },
              h("label", { className: "sw-label" }, "可写目录（可选）"),
              h("input", {
                className: "sw-input mono", value: form.writableRoots, placeholder: "留空则仅默认远端工作区可写，多个用逗号分隔",
                onChange: function (ev) { setField("writableRoots", ev.target.value); }
              }),
              h("div", { className: "sw-hint" }, "写文件、编辑、删除、移动只允许发生在这些远端目录内")
            ),
            h("div", { className: "sw-field full" },
              h("label", { className: "sw-check" },
                h("input", { type: "checkbox", checked: !!form.sandbox, onChange: function (ev) { setField("sandbox", ev.target.checked); } }),
                h("span", null, "启用 Landlock 沙箱（远端 Linux 内核 ≥ 5.13 时限制读写范围；老内核请取消勾选）")
              ),
              h("label", { className: "sw-check" },
                h("input", { type: "checkbox", checked: !!form.deploy, onChange: function (ev) { setField("deploy", ev.target.checked); } }),
                h("span", null, "自动部署 Go helper 到远端 ~/.dsh/bin/dsh-helper（约 2.9MB，无需远端 Node）")
              )
            )
          )
        ),
        h("div", { className: "sw-mfoot" },
          h("div", null),
          h("div", { className: "sw-actions" },
            h("button", { type: "button", className: "sw-btn", disabled: saving, onClick: function () { setForm(null); } }, "取消"),
            h("button", { type: "submit", className: "sw-btn sw-btn-primary", disabled: saving }, saving ? "保存中…" : (editing ? "保存修改" : "添加连接"))
          )
        )
      )
    );
  }

  function renderBrowserModal() {
    if (!browser) return null;
    var entries = browser.entries || [];
    return h("div", { className: "sw-mask", onClick: function (ev) { if (ev.target === ev.currentTarget && busy !== "add") setBrowser(null); } },
      h("div", { className: "sw-modal" },
        h("div", { className: "sw-mhead" },
          h("div", { className: "sw-mtitle" }, "选择远端目录 · " + browser.connectionName),
          h("button", { type: "button", className: "sw-mx", onClick: function () { if (busy !== "add") setBrowser(null); }, "aria-label": "关闭" }, "×")
        ),
        h("div", { className: "sw-mbody" },
          h("div", { className: "sw-pathbar" },
            h("button", { type: "button", className: "sw-btn", disabled: browser.loading || !browser.parent, onClick: function () { if (browser.parent) loadBrowse(browser.connectionId, browser.parent); } }, "上一级"),
            h("button", { type: "button", className: "sw-btn", disabled: browser.loading || !browser.home, onClick: function () { if (browser.home) loadBrowse(browser.connectionId, browser.home); } }, "主目录"),
            h("input", {
              className: "sw-input mono", value: browser.pathInput || "", placeholder: "/home/ubuntu/project",
              onChange: function (ev) {
                var value = ev.target.value;
                setBrowser(function (prev) { return prev ? Object.assign({}, prev, { pathInput: value }) : prev; });
              },
              onKeyDown: function (ev) {
                if (ev.key === "Enter") {
                  ev.preventDefault();
                  loadBrowse(browser.connectionId, String(browser.pathInput || "").trim());
                }
              }
            }),
            h("button", { type: "button", className: "sw-btn", disabled: browser.loading || !String(browser.pathInput || "").trim(), onClick: function () { loadBrowse(browser.connectionId, String(browser.pathInput || "").trim()); } }, "前往")
          ),
          browser.error ? h("div", { className: "sw-banner err" }, browser.error) : null,
          h("div", { className: "sw-list" },
            browser.loading
              ? h("div", { className: "sw-empty" }, "正在读取远端目录…")
              : entries.length === 0
                ? h("div", { className: "sw-empty" }, "这个目录是空的")
                : entries.map(function (entry) {
                    if (entry.type === "directory") {
                      return h("button", {
                        key: "d:" + entry.path, type: "button", className: "sw-dir",
                        onClick: function () { loadBrowse(browser.connectionId, entry.path); }
                      }, h("span", null, "📁"), h("span", null, entry.name));
                    }
                    return h("div", { key: "f:" + entry.path, className: "sw-file" }, h("span", null, "·"), h("span", null, entry.name));
                  })
          )
        ),
        h("div", { className: "sw-mfoot" },
          h("div", { className: "sw-curpath" }, browser.path ? "当前目录：" + browser.path : "请选择目录"),
          h("div", { className: "sw-actions" },
            h("button", { type: "button", className: "sw-btn", disabled: busy === "add", onClick: function () { setBrowser(null); } }, "取消"),
            h("button", {
              type: "button", className: "sw-btn sw-btn-primary",
              disabled: browser.loading || !!browser.error || !browser.path || busy === "add",
              onClick: addWorkspaceFromBrowser
            }, busy === "add" ? "正在添加…" : "添加为工作区")
          )
        )
      )
    );
  }

  function renderConnectionCard(c) {
    var result = testResults[c.id];
    var isTesting = !!testing[c.id];
    var linked = (data.workspaces || []).filter(function (w) { return w.connectionId === c.id; }).length;
    var authType = authTypeOf(c);
    var target = (c.user ? c.user + "@" : "") + c.host + (c.port ? ":" + c.port : "");
    var authInfo = authType === "password"
      ? "密码登录"
      : authType === "privateKey"
        ? "私钥登录" + (c.privateKeyMode === "content" ? "（内联内容）" : (c.identityFile ? "（" + c.identityFile + "）" : ""))
        : "默认（ssh config / ssh-agent）" + (c.identityFile ? " · 私钥：" + c.identityFile : "");
    return h("div", { className: "sw-card", key: c.id },
      h("div", { className: "sw-card-head" },
        h("div", { className: "sw-card-title" },
          h("span", { className: "sw-name" }, c.name),
          h("span", { className: "sw-pill auth" }, authLabel(authType)),
          h("span", { className: "sw-pill mono" }, target),
          linked > 0 ? h("span", { className: "sw-pill ok" }, linked + " 个工作区") : null
        ),
        h("div", { className: "sw-actions" },
          h("button", { type: "button", className: "sw-btn", disabled: isTesting, onClick: function () { testConnection(c); } }, isTesting ? "测试中…" : "测试连接"),
          h("button", { type: "button", className: "sw-btn", onClick: function () { openEdit(c); } }, "编辑"),
          h("button", { type: "button", className: "sw-btn sw-btn-danger", disabled: busy === "conn:" + c.id, onClick: function () { removeConnection(c); } }, busy === "conn:" + c.id ? "删除中…" : "删除")
        )
      ),
      h("div", { className: "sw-card-meta" },
        h("span", { className: "sw-kv" }, "默认远端工作区：", h("code", null, c.workspace)),
        c.writableRoots && c.writableRoots.length ? h("span", { className: "sw-kv" }, "可写目录：", h("code", null, c.writableRoots.join(", "))) : null,
        h("span", { className: "sw-kv" }, "认证：" + authInfo + " · 沙箱：" + (c.sandbox === false ? "关闭" : "Landlock") + " · helper：" + (c.deploy === false ? "不自动部署" : "自动部署"))
      ),
      h("div", { className: "sw-card-foot" },
        h("button", { type: "button", className: "sw-btn sw-btn-primary", onClick: function () { openBrowser(c); } }, "＋ 选择远端目录添加为工作区")
      ),
      result ? h("div", { className: "sw-test " + (result.ok ? "ok" : "err") },
        result.ok
          ? "连接成功 · " + (result.platform || "?") + " " + (result.arch || "") + " · " + (result.user || "?") + " · home " + (result.home || "?") +
            " · helper " + (result.helper && result.helper.deployed ? "已部署" : "已校验") + (result.helper && result.helper.hash ? " (" + String(result.helper.hash).slice(0, 12) + ")" : "") +
            (result.workspaceExists ? "" : " · 注意：默认远端工作区目录不存在")
          : "连接失败：" + (result.message || "未知错误")
      ) : null
    );
  }

  function renderWorkspaceRow(w) {
    var conn = (data.connections || []).find(function (c) { return c.id === w.connectionId; });
    return h("div", { className: "sw-wsrow", key: w.id },
      h("div", { className: "sw-ws-main" },
        h("div", { className: "sw-ws-title" }, w.title || w.remotePath),
        h("div", { className: "sw-ws-sub" }, (conn ? conn.name : w.connectionId) + " · " + w.remotePath)
      ),
      h("button", { type: "button", className: "sw-btn sw-btn-danger", disabled: busy === "ws:" + w.id, onClick: function () { removeWorkspace(w); } }, busy === "ws:" + w.id ? "移除中…" : "移除")
    );
  }

  var connections = data.connections || [];
  var workspaces = data.workspaces || [];

  return h("div", { className: "sw-root" },
    h("style", null, CSS),
    h("div", { className: "sw-inner" },
      h("h1", { className: "sw-h1" }, "SSH 远程工作区"),
      h("p", { className: "sw-intro" },
        "配置多个 SSH 连接，并把远端目录添加为 DSH 工作区。添加后的工作区会出现在左侧栏和「选择工作区」列表里；" +
        "在 SSH 工作区里开会话时，智能体会自动通过 ssh_* 工具在远端目录读写文件和执行命令。"),
      data.error ? h("div", { className: "sw-banner err" }, data.error) : null,
      data.loading
        ? h("div", { className: "sw-empty" }, "正在读取配置…")
        : h(React.Fragment, null,
            h("div", { className: "sw-sec" },
              h("div", { className: "sw-sec-head" },
                h("div", { className: "sw-sec-title" }, "SSH 连接（" + connections.length + "）"),
                h("button", { type: "button", className: "sw-btn sw-btn-primary", onClick: openCreate }, "＋ 新增 SSH 连接")
              ),
              connections.length === 0
                ? h("div", { className: "sw-empty" }, "还没有 SSH 连接。点击右上角「＋ 新增 SSH 连接」开始，支持密码登录、私钥登录（文件路径或内联内容）以及 ssh config / ssh-agent 默认认证。")
                : connections.map(renderConnectionCard)
            ),
            h("div", { className: "sw-sec" },
              h("div", { className: "sw-sec-title", style: { marginBottom: 10 } }, "SSH 工作区（" + workspaces.length + "）"),
              workspaces.length === 0
                ? h("div", { className: "sw-empty" }, "还没有 SSH 工作区。在上面的连接卡片上点击「＋ 选择远端目录添加为工作区」。")
                : workspaces.map(renderWorkspaceRow)
            )
          )
    ),
    renderFormModal(),
    renderBrowserModal(),
    toast ? h("div", { className: "sw-toast" }, toast) : null
  );
}

function apply(ctx) {
  try {
    ctx.slots.inject("settings.section", function () {
      return ctx.slots.register({
        name: "settings.section",
        id: "ssh-remote-workspace",
        order: 30,
        label: function () { return "SSH 远程工作区"; }
      }, SettingsPage);
    });
    ctx.slots.inject("settings.section.icon", function () {
      return ctx.slots.register({
        name: "settings.section.icon",
        id: "ssh-remote-workspace"
      }, SshIcon);
    });
  } catch (e) {
    if (ctx.logger && ctx.logger.warn) ctx.logger.warn("[ssh-remote-workspace] 设置页注册失败: " + (e && e.message));
  }
  if (ctx.logger && ctx.logger.info) ctx.logger.info("[ssh-remote-workspace] 设置页已注册");
}

exports.name = "ssh-remote-workspace";
exports.inject = ["slots"];
exports.apply = apply;
return module.exports;}});
