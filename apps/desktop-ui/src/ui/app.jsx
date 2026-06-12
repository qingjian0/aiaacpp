/* eslint-disable */
/**
 * AACP Desktop UI — React App（通过 Babel Standalone 运行，无需 npm install）
 * 
 * 核心模块:
 *  - Dashboard: 首页概览 + Provider 管理
 *  - Application Center: 绑定应用与 Provider
 *  - Gateway Playground: 测试 Gateway 路由
 *  - MCP Center: MCP 资源管理
 *  - Logs: 同步日志与成本分析
 */

const { useState, useEffect, useCallback } = React;
const api = window.aacp;

// ------------------------------
// 主应用
// ------------------------------
function App() {
  const [activePage, setActivePage] = useState("dashboard");
  const [providers, setProviders] = useState([]);
  const [applications, setApplications] = useState([]);
  const [mcps, setMcps] = useState([]);
  const [costSummary, setCostSummary] = useState({ totalTokens: 0, totalCost: 0, requestCount: 0, avgLatency: 0 });

  const refreshAll = useCallback(async () => {
    const [p, a, m, c] = await Promise.all([
      api.listProviders(),
      api.listApplications(),
      api.listMCPs(),
      api.getCostSummary(),
    ]);
    setProviders(p);
    setApplications(a);
    setMcps(m);
    setCostSummary(c);
  }, []);

  useEffect(() => {
    refreshAll();
  }, [activePage]);

  const pages = [
    { id: "dashboard", name: "仪表盘", icon: "◆" },
    { id: "providers", name: "Provider 中心", icon: "◈" },
    { id: "applications", name: "应用中心", icon: "▣" },
    { id: "gateway", name: "Gateway 测试", icon: "⇄" },
    { id: "mcp", name: "MCP 中心", icon: "✦" },
    { id: "logs", name: "日志中心", icon: "☰" },
  ];

  return (
    <div className="app">
      <div className="topbar">
        <div className="brand">
          <div className="brand-logo">A</div>
          <div>
            <div className="brand-name">AACP</div>
            <div className="brand-sub">AI Agent Control Platform</div>
          </div>
        </div>
        <div className="stats">
          <div className="stat">
            <span className="stat-label">Providers</span>
            <span className="stat-value">{providers.length}</span>
          </div>
          <div className="stat">
            <span className="stat-label">应用</span>
            <span className="stat-value">{applications.length}</span>
          </div>
          <div className="stat">
            <span className="stat-label">调用次数</span>
            <span className="stat-value">{costSummary.requestCount}</span>
          </div>
          <div className="stat">
            <span className="stat-label">Token 消耗</span>
            <span className="stat-value">{formatNumber(costSummary.totalTokens)}</span>
          </div>
          <div className="stat">
            <span className="stat-label">成本 (USD)</span>
            <span className="stat-value">${costSummary.totalCost.toFixed(4)}</span>
          </div>
        </div>
      </div>

      <div className="main">
        <div className="sidebar">
          {pages.map((p) => (
            <div
              key={p.id}
              className={`nav-item ${activePage === p.id ? "active" : ""}`}
              onClick={() => setActivePage(p.id)}
            >
              <span className="nav-icon">{p.icon}</span>
              <span>{p.name}</span>
            </div>
          ))}
        </div>

        <div className="content">
          {activePage === "dashboard" && <Dashboard providers={providers} applications={applications} mcps={mcps} onRefresh={refreshAll} />}
          {activePage === "providers" && <ProviderCenter providers={providers} onRefresh={refreshAll} />}
          {activePage === "applications" && <ApplicationCenter applications={applications} providers={providers} onRefresh={refreshAll} />}
          {activePage === "gateway" && <GatewayPlayground providers={providers} onRefresh={refreshAll} />}
          {activePage === "mcp" && <MCPCenter mcps={mcps} onRefresh={refreshAll} />}
          {activePage === "logs" && <LogsCenter />}
        </div>
      </div>
    </div>
  );
}

// ------------------------------
// Dashboard
// ------------------------------
function Dashboard({ providers, applications, mcps, onRefresh }) {
  return (
    <div>
      <div className="hero-section">
        <div className="hero-title">AI Agent Control Platform</div>
        <div className="hero-desc">
          统一管理 Claude Code / Codex / Gemini CLI / OpenCode 等 AI 应用，统一管理 OpenAI / Anthropic / DeepSeek / Ollama 等 Provider，
          配置一次，全局同步。
        </div>
      </div>

      <div className="feature-grid">
        <div className="feature-card">
          <div className="feature-icon">◈</div>
          <div className="feature-title">{providers.length} 个 Provider</div>
          <div className="feature-desc">管理 API Key / Endpoint / 路由</div>
        </div>
        <div className="feature-card">
          <div className="feature-icon">▣</div>
          <div className="feature-title">{applications.length} 个应用</div>
          <div className="feature-desc">Claude Code / Codex / Gemini CLI</div>
        </div>
        <div className="feature-card">
          <div className="feature-icon">✦</div>
          <div className="feature-title">{mcps.length} 个 MCP</div>
          <div className="feature-desc">Filesystem / GitHub / Browser</div>
        </div>
        <div className="feature-card">
          <div className="feature-icon">⇄</div>
          <div className="feature-title">Gateway</div>
          <div className="feature-desc">统一入口 / Fallback / 成本追踪</div>
        </div>
      </div>

      <div className="card" style={{ marginTop: 24 }}>
        <div className="card-header">
          <div className="card-title">快速开始</div>
        </div>
        <ol style={{ lineHeight: 2, color: "var(--text-muted)", fontSize: 13, paddingLeft: 20 }}>
          <li>进入 <b style={{ color: "var(--text)" }}>Provider 中心</b>，添加至少一个 Provider（API Key + Endpoint）</li>
          <li>测试 Provider 连接是否正常（点击 Test 按钮）</li>
          <li>进入 <b style={{ color: "var(--text)" }}>应用中心</b>，添加并绑定 AI 应用到 Provider</li>
          <li>通过 <b style={{ color: "var(--text)" }}>Gateway 测试</b> 验证路由与调用</li>
          <li>可选：添加 MCP 资源，实现跨应用工具同步</li>
        </ol>
      </div>
    </div>
  );
}

// ------------------------------
// Provider Center
// ------------------------------
function ProviderCenter({ providers, onRefresh }) {
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [toast, setToast] = useState(null);

  const showToast = (message, type = "info") => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 3000);
  };

  const handleCreate = async (data) => {
    try {
      await api.createProvider(data);
      setShowCreateModal(false);
      showToast("Provider 创建成功", "success");
      onRefresh();
    } catch (err) {
      showToast(err.message || "创建失败", "error");
    }
  };

  const handleDelete = async (id) => {
    if (!confirm("确定删除此 Provider？")) return;
    try {
      await api.deleteProvider(id);
      showToast("已删除", "success");
      onRefresh();
    } catch (err) {
      showToast(err.message || "删除失败", "error");
    }
  };

  const handleToggle = async (provider) => {
    try {
      await api.updateProvider(provider.id, { enabled: !provider.enabled });
      onRefresh();
    } catch (err) {
      showToast(err.message || "操作失败", "error");
    }
  };

  const handleTest = async (id, setTestResult) => {
    setTestResult({ status: "testing" });
    try {
      const result = await api.testProvider(id);
      setTestResult(result);
      if (result.success) showToast(`连接成功 (${result.latency}ms)`, "success");
      else showToast(`连接失败: ${result.message}`, "error");
    } catch (err) {
      setTestResult({ success: false, message: err.message, latency: 0 });
      showToast(err.message || "测试失败", "error");
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <div className="page-title">Provider 中心</div>
          <div className="page-subtitle">统一管理所有 LLM Provider（API Key / Endpoint / 路由策略）</div>
        </div>
        <button className="btn" onClick={() => setShowCreateModal(true)}>+ 添加 Provider</button>
      </div>

      {providers.length === 0 ? (
        <div className="empty-state">
          <div className="empty-state-icon">◈</div>
          <div className="empty-state-title">尚未添加 Provider</div>
          <div className="empty-state-desc">先添加至少一个 Provider 才能使用 AI 功能</div>
          <button className="btn" onClick={() => setShowCreateModal(true)}>添加第一个 Provider</button>
        </div>
      ) : (
        <div className="provider-list">
          {providers.map((p) => (
            <ProviderCard key={p.id} provider={p} onDelete={handleDelete} onToggle={handleToggle} onTest={handleTest} />
          ))}
        </div>
      )}

      {showCreateModal && (
        <CreateProviderModal onClose={() => setShowCreateModal(false)} onCreate={handleCreate} />
      )}

      {toast && <div className={`toast toast-${toast.type}`}>{toast.message}</div>}
    </div>
  );
}

function ProviderCard({ provider, onDelete, onToggle, onTest }) {
  const [testResult, setTestResult] = useState(null);
  const endpoint = provider.endpoints?.[0]?.url || "(未配置)";

  return (
    <div className="provider-card">
      <div className="provider-header">
        <div>
          <div className="provider-name">{provider.name}</div>
          <div style={{ marginTop: 4 }}>
            <span className="provider-type">{provider.type}</span>
            <span style={{ marginLeft: 8 }} className={`status-badge ${provider.enabled ? "status-enabled" : "status-disabled"}`}>
              {provider.enabled ? "已启用" : "已禁用"}
            </span>
          </div>
        </div>
      </div>

      <div className="provider-meta">
        <div>Endpoint: <code>{endpoint}</code></div>
        <div>API Key: <code>{provider.credentialRef ? "已配置" : "(未配置)"}</code></div>
        <div>路由权重: {provider.routingConfig?.weight || 1} · Fallback: {(provider.fallbackConfig?.providers || []).length} 个</div>
        {testResult && (
          <div style={{ marginTop: 8, color: testResult.success ? "var(--success)" : "var(--danger)", fontSize: 12 }}>
            测试: {testResult.status === "testing" ? "测试中..." : testResult.success ? `✅ 成功 (${testResult.latency}ms)` : `❌ ${testResult.message}`}
          </div>
        )}
      </div>

      <div className="provider-actions">
        <button className="btn btn-sm" onClick={() => onTest(provider.id, setTestResult)}>测试连接</button>
        <button className="btn btn-sm btn-secondary" onClick={() => onToggle(provider)}>
          {provider.enabled ? "禁用" : "启用"}
        </button>
        <button className="btn btn-sm btn-danger" onClick={() => onDelete(provider.id)}>删除</button>
      </div>
    </div>
  );
}

function CreateProviderModal({ onClose, onCreate }) {
  const [form, setForm] = useState({
    name: "",
    type: "openai",
    apiKey: "",
    endpoint: "",
    enabled: true,
  });

  const providerTypes = [
    { value: "openai", label: "OpenAI", defaultEndpoint: "https://api.openai.com/v1" },
    { value: "anthropic", label: "Anthropic", defaultEndpoint: "https://api.anthropic.com/v1" },
    { value: "gemini", label: "Google Gemini", defaultEndpoint: "https://generativelanguage.googleapis.com/v1beta" },
    { value: "deepseek", label: "DeepSeek", defaultEndpoint: "https://api.deepseek.com/v1" },
    { value: "openrouter", label: "OpenRouter", defaultEndpoint: "https://openrouter.ai/api/v1" },
    { value: "siliconflow", label: "SiliconFlow", defaultEndpoint: "https://api.siliconflow.cn/v1" },
    { value: "groq", label: "Groq", defaultEndpoint: "https://api.groq.com/openai/v1" },
    { value: "ollama", label: "Ollama (本地)", defaultEndpoint: "http://localhost:11434/v1" },
    { value: "lmstudio", label: "LM Studio (本地)", defaultEndpoint: "http://localhost:1234/v1" },
    { value: "vllm", label: "vLLM (本地)", defaultEndpoint: "http://localhost:8000/v1" },
    { value: "localai", label: "LocalAI", defaultEndpoint: "http://localhost:8080/v1" },
  ];

  const handleTypeChange = (type) => {
    const pt = providerTypes.find((x) => x.value === type);
    setForm((f) => ({
      ...f,
      type,
      endpoint: pt ? pt.defaultEndpoint : f.endpoint,
    }));
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    if (!form.name || !form.apiKey) {
      alert("请填写名称和 API Key");
      return;
    }
    onCreate(form);
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">添加 Provider</div>

        <form onSubmit={handleSubmit}>
          <div className="form-group">
            <label className="form-label">名称</label>
            <input
              className="form-input"
              placeholder="例如：主要 GPT-4o"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </div>

          <div className="form-group">
            <label className="form-label">Provider 类型</label>
            <select className="form-select" value={form.type} onChange={(e) => handleTypeChange(e.target.value)}>
              {providerTypes.map((pt) => (
                <option key={pt.value} value={pt.value}>{pt.label}</option>
              ))}
            </select>
          </div>

          <div className="form-group">
            <label className="form-label">API Key</label>
            <input
              className="form-input"
              type="password"
              placeholder="sk-..."
              value={form.apiKey}
              onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
            />
          </div>

          <div className="form-group">
            <label className="form-label">Endpoint URL</label>
            <input
              className="form-input"
              placeholder="https://api.example.com/v1"
              value={form.endpoint}
              onChange={(e) => setForm({ ...form, endpoint: e.target.value })}
            />
          </div>

          <div className="form-group">
            <label>
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
                style={{ marginRight: 6 }}
              />
              创建后立即启用
            </label>
          </div>

          <div className="modal-footer">
            <button type="button" className="btn btn-secondary" onClick={onClose}>取消</button>
            <button type="submit" className="btn">创建</button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ------------------------------
// Application Center
// ------------------------------
function ApplicationCenter({ applications, providers, onRefresh }) {
  const [showAddAppModal, setShowAddAppModal] = useState(false);
  const [toast, setToast] = useState(null);

  const showToast = (message, type = "info") => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 3000);
  };

  const handleBind = async (appId, providerId) => {
    try {
      await api.bindApplication(appId, {
        mode: "independent",
        providerId,
        mcps: [],
      });
      showToast("绑定成功", "success");
      onRefresh();
    } catch (err) {
      showToast(err.message || "绑定失败", "error");
    }
  };

  const handleAddApp = async (app) => {
    try {
      await api.createApplication(app);
      setShowAddAppModal(false);
      showToast("应用添加成功", "success");
      onRefresh();
    } catch (err) {
      showToast(err.message || "添加失败", "error");
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <div className="page-title">应用中心</div>
          <div className="page-subtitle">统一管理 Claude Code / Codex / Gemini CLI / OpenCode 等 AI 应用</div>
        </div>
        <button className="btn" onClick={() => setShowAddAppModal(true)}>+ 添加应用</button>
      </div>

      {applications.length === 0 ? (
        <div className="empty-state">
          <div className="empty-state-icon">▣</div>
          <div className="empty-state-title">尚未添加应用</div>
          <div className="empty-state-desc">添加并绑定应用后，Provider 配置将自动同步</div>
          <button className="btn" onClick={() => setShowAddAppModal(true)}>添加第一个应用</button>
        </div>
      ) : (
        <div className="provider-list">
          {applications.map((app) => (
            <div key={app.id} className="provider-card">
              <div className="provider-header">
                <div>
                  <div className="provider-name">{app.name}</div>
                  <div style={{ marginTop: 4 }}>
                    <span className="provider-type">{app.type}</span>
                    <span style={{ marginLeft: 8 }} className={`status-badge ${app.enabled ? "status-enabled" : "status-disabled"}`}>
                      {app.enabled ? "已启用" : "已禁用"}
                    </span>
                  </div>
                </div>
              </div>

              <div className="provider-meta">
                <div>配置路径: <code>{app.configPath || "(未配置)"}</code></div>
                <div>绑定模式: <code>{app.desiredState?.bindingMode || "global"}</code></div>
                <div>绑定 Provider: <code>{app.desiredState?.providerId || "(未绑定)"}</code></div>
                <div>启用的 MCP: {app.desiredState?.mcps?.length || 0} 个</div>
              </div>

              <div className="provider-actions" style={{ flexWrap: "wrap" }}>
                <select
                  className="form-select"
                  style={{ flex: 1, minWidth: 140 }}
                  value={app.desiredState?.providerId || ""}
                  onChange={(e) => handleBind(app.id, e.target.value)}
                >
                  <option value="">-- 选择 Provider --</option>
                  {providers.filter((p) => p.enabled).map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
                <button className="btn btn-sm btn-secondary" onClick={() => {
                  api.updateApplication(app.id, { enabled: !app.enabled }).then(onRefresh);
                }}>
                  {app.enabled ? "禁用" : "启用"}
                </button>
                <button className="btn btn-sm btn-danger" onClick={() => {
                  if (confirm("删除此应用？")) {
                    api.deleteProvider(app.id).then(() => {});
                  }
                }}>删除</button>
              </div>
            </div>
          ))}
        </div>
      )}

      {showAddAppModal && (
        <AddApplicationModal onClose={() => setShowAddAppModal(false)} onAdd={handleAddApp} providers={providers} />
      )}

      {toast && <div className={`toast toast-${toast.type}`}>{toast.message}</div>}
    </div>
  );
}

function AddApplicationModal({ onClose, onAdd, providers }) {
  const [form, setForm] = useState({
    name: "Claude Code",
    type: "claude-code",
    configPath: "",
    enabled: true,
  });

  const appTypes = [
    { value: "claude-code", label: "Claude Code", defaultConfig: "~/.anthropic/claude.json" },
    { value: "codex", label: "Codex", defaultConfig: "~/.codex/config.json" },
    { value: "gemini-cli", label: "Gemini CLI", defaultConfig: "~/.gemini/config.json" },
    { value: "opencode", label: "OpenCode", defaultConfig: "~/.opencode/config.json" },
    { value: "hermes", label: "Hermes Agent", defaultConfig: "~/.hermes/config.json" },
  ];

  const handleTypeChange = (type) => {
    const pt = appTypes.find((x) => x.value === type);
    setForm((f) => ({
      ...f,
      type,
      configPath: pt ? pt.defaultConfig : f.configPath,
      name: pt ? pt.label : f.name,
    }));
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    onAdd(form);
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">添加应用</div>

        <form onSubmit={handleSubmit}>
          <div className="form-group">
            <label className="form-label">显示名称</label>
            <input
              className="form-input"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </div>

          <div className="form-group">
            <label className="form-label">应用类型</label>
            <select
              className="form-select"
              value={form.type}
              onChange={(e) => handleTypeChange(e.target.value)}
            >
              {appTypes.map((pt) => (
                <option key={pt.value} value={pt.value}>{pt.label}</option>
              ))}
            </select>
          </div>

          <div className="form-group">
            <label className="form-label">配置文件路径</label>
            <input
              className="form-input"
              placeholder="/path/to/config.json"
              value={form.configPath}
              onChange={(e) => setForm({ ...form, configPath: e.target.value })}
            />
            <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 4 }}>
              AACP 将在此路径中写入 Provider / MCP 配置
            </div>
          </div>

          <div className="modal-footer">
            <button type="button" className="btn btn-secondary" onClick={onClose}>取消</button>
            <button type="submit" className="btn">添加</button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ------------------------------
// Gateway Playground
// ------------------------------
function GatewayPlayground({ providers, onRefresh }) {
  const [messages, setMessages] = useState([
    { role: "system", content: "你是一个有帮助的 AI 助手。使用简洁的语言回答问题。" },
    { role: "user", content: "你好，请简单介绍一下自己。" },
  ]);
  const [input, setInput] = useState("");
  const [providerId, setProviderId] = useState("");
  const [isLoading, setIsLoading] = useState(false);

  const send = async () => {
    if (!input.trim()) return;
    if (providers.length === 0) {
      alert("请先添加 Provider");
      return;
    }

    const userMsg = { role: "user", content: input };
    const newMessages = [...messages, userMsg];
    setMessages(newMessages);
    setInput("");
    setIsLoading(true);

    try {
      const response = await api.chat({
        messages: newMessages,
        providerId: providerId || undefined,
      });

      const assistantMsg = {
        role: "assistant",
        content: response.content,
        providerId: response.providerId,
        model: response.model,
        tokens: response.tokens,
        cost: response.cost,
        latency: response.latency,
      };

      setMessages([...newMessages, assistantMsg]);
      onRefresh();
    } catch (err) {
      const errorMsg = {
        role: "assistant",
        content: `❌ 调用失败: ${err.message || String(err)}`,
      };
      setMessages([...newMessages, errorMsg]);
    } finally {
      setIsLoading(false);
    }
  };

  const handleKey = (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  };

  const activeProviderName = providerId
    ? providers.find((p) => p.id === providerId)?.name || "(未找到)"
    : "Gateway 自动路由";

  return (
    <div>
      <div className="page-header">
        <div>
          <div className="page-title">Gateway 测试</div>
          <div className="page-subtitle">
            通过统一 Gateway 调用 LLM，支持自动路由 / Fallback / 成本追踪
          </div>
        </div>
      </div>

      <div className="chat-config">
        <div style={{ marginRight: 12 }}>
          <label style={{ display: "block", fontSize: 11, color: "var(--text-muted)", marginBottom: 4 }}>Provider</label>
          <select
            value={providerId}
            onChange={(e) => setProviderId(e.target.value)}
          >
            <option value="">(自动路由)</option>
            {providers.filter((p) => p.enabled).map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </div>
        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
          当前: <b style={{ color: "var(--text)" }}>{activeProviderName}</b>
        </div>
        <button className="btn btn-sm btn-secondary" onClick={() => {
          setMessages([{ role: "user", content: "你好" }]);
        }} style={{ marginLeft: "auto" }}>清空对话</button>
      </div>

      <div className="chat-container">
        <div className="chat-messages">
          {messages.map((m, idx) => (
            <div key={idx} className={`chat-message ${m.role}`}>
              {m.role !== "user" && m.model && (
                <div className="chat-meta">
                  {m.model} · {m.tokens?.total || 0} tokens · ${m.cost?.toFixed?.(4) || "0.0000"} · {m.latency}ms
                </div>
              )}
              <div>{m.content}</div>
            </div>
          ))}
          {isLoading && (
            <div className="chat-message assistant">正在思考…</div>
          )}
        </div>

        <div className="chat-input-area">
          <textarea
            className="chat-input"
            placeholder="输入消息，按 Enter 发送（Shift+Enter 换行）"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKey}
            disabled={isLoading}
          />
          <button className="btn" onClick={send} disabled={isLoading || !input.trim()}>
            {isLoading ? "发送中…" : "发送"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ------------------------------
// MCP Center
// ------------------------------
function MCPCenter({ mcps, onRefresh }) {
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [toast, setToast] = useState(null);

  const showToast = (message, type = "info") => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 3000);
  };

  const handleCreate = async (data) => {
    try {
      await api.createMCP(data.name, {
        command: data.command,
        args: (data.args || "").split("\n").map((x) => x.trim()).filter(Boolean),
        transport: "stdio",
      });
      setShowCreateModal(false);
      showToast("MCP 创建成功", "success");
      onRefresh();
    } catch (err) {
      showToast(err.message || "创建失败", "error");
    }
  };

  const handleDelete = async (id) => {
    if (!confirm("删除此 MCP？")) return;
    try {
      await api.deleteResource(id);
      showToast("已删除", "success");
      onRefresh();
    } catch (err) {
      showToast(err.message || "删除失败", "error");
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <div className="page-title">MCP 中心</div>
          <div className="page-subtitle">Model Context Protocol 服务器管理（统一配置 → 同步到所有 AI 应用）</div>
        </div>
        <button className="btn" onClick={() => setShowCreateModal(true)}>+ 添加 MCP</button>
      </div>

      {mcps.length === 0 ? (
        <div className="empty-state">
          <div className="empty-state-icon">✦</div>
          <div className="empty-state-title">尚未添加 MCP</div>
          <div className="empty-state-desc">添加 Filesystem / GitHub / Browser 等 MCP，供所有 AI 应用使用</div>
          <button className="btn" onClick={() => setShowCreateModal(true)}>添加第一个 MCP</button>
        </div>
      ) : (
        <div>
          {mcps.map((mcp) => {
            const spec = JSON.parse(mcp.spec || "{}");
            return (
              <div key={mcp.id} className="mcp-item">
                <div>
                  <div className="mcp-name">{mcp.name}</div>
                  <div className="mcp-spec">
                    command: <code>{spec.command}</code> · args: [
                    {(spec.args || []).map((a, i) => (
                      <span key={i}><code>{a}</code>{i < (spec.args?.length || 0) - 1 ? ", " : ""}</span>
                    ))}]
                    {spec.transport && <span> · transport: <code>{spec.transport}</code></span>}
                  </div>
                </div>
                <button className="btn btn-sm btn-danger" onClick={() => handleDelete(mcp.id)}>删除</button>
              </div>
            );
          })}
        </div>
      )}

      {showCreateModal && <CreateMCPModal onClose={() => setShowCreateModal(false)} onCreate={handleCreate} />}

      {toast && <div className={`toast toast-${toast.type}`}>{toast.message}</div>}
    </div>
  );
}

function CreateMCPModal({ onClose, onCreate }) {
  const [form, setForm] = useState({
    name: "Filesystem",
    command: "npx",
    args: "-y\n@modelcontextprotocol/server-filesystem\n.",
  });

  const presets = [
    { name: "Filesystem（读取本地文件）", command: "npx", args: "-y\n@modelcontextprotocol/server-filesystem\n." },
    { name: "GitHub", command: "npx", args: "-y\n@modelcontextprotocol/server-github" },
    { name: "Browser（浏览器自动化）", command: "npx", args: "-y\n@modelcontextprotocol/server-browser-use" },
    { name: "PostgreSQL", command: "npx", args: "-y\n@modelcontextprotocol/server-postgres" },
  ];

  const handleSubmit = (e) => {
    e.preventDefault();
    if (!form.name || !form.command) {
      alert("请填写名称和 command");
      return;
    }
    onCreate(form);
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">添加 MCP 服务器</div>

        <div style={{ marginBottom: 16, fontSize: 12, color: "var(--text-muted)" }}>
          快速选择预设:
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 16 }}>
          {presets.map((p) => (
            <button
              key={p.name}
              className="btn btn-sm btn-secondary"
              onClick={() => setForm({ name: p.name, command: p.command, args: p.args })}
              type="button"
            >
              {p.name}
            </button>
          ))}
        </div>

        <form onSubmit={handleSubmit}>
          <div className="form-group">
            <label className="form-label">名称</label>
            <input
              className="form-input"
              placeholder="Filesystem"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </div>

          <div className="form-group">
            <label className="form-label">Command</label>
            <input
              className="form-input"
              placeholder="npx"
              value={form.command}
              onChange={(e) => setForm({ ...form, command: e.target.value })}
            />
          </div>

          <div className="form-group">
            <label className="form-label">Args（每行一个参数）</label>
            <textarea
              className="form-input"
              style={{ minHeight: 100, fontFamily: "monospace" }}
              placeholder="-y\n@modelcontextprotocol/server-filesystem\n."
              value={form.args}
              onChange={(e) => setForm({ ...form, args: e.target.value })}
            />
          </div>

          <div className="modal-footer">
            <button type="button" className="btn btn-secondary" onClick={onClose}>取消</button>
            <button type="submit" className="btn">创建</button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ------------------------------
// Logs Center
// ------------------------------
function LogsCenter() {
  const [syncLogs, setSyncLogs] = useState([]);
  const [dailyCost, setDailyCost] = useState([]);
  const [summary, setSummary] = useState({ totalTokens: 0, totalCost: 0, requestCount: 0, avgLatency: 0 });

  useEffect(() => {
    Promise.all([
      api.getSyncLogs(),
      api.getDailyCost(7),
      api.getCostSummary(),
    ]).then(([logs, cost, sum]) => {
      setSyncLogs(logs || []);
      setDailyCost(cost || []);
      setSummary(sum || {});
    });
  }, []);

  return (
    <div>
      <div className="page-header">
        <div>
          <div className="page-title">日志中心</div>
          <div className="page-subtitle">同步日志 / 成本分析</div>
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <div className="card-title">成本汇总</div>
          <div style={{ marginTop: 16, lineHeight: 2, fontSize: 13 }}>
            <div>总调用次数: <b>{summary.requestCount}</b></div>
            <div>总 Token 消耗: <b>{formatNumber(summary.totalTokens)}</b></div>
            <div>总成本: <b style={{ color: "var(--warning)" }}>${summary.totalCost?.toFixed?.(4) || "0.0000"}</b></div>
            <div>平均延迟: <b>{summary.avgLatency} ms</b></div>
          </div>
        </div>

        <div className="card">
          <div className="card-title">近 7 天成本</div>
          <div style={{ marginTop: 16 }}>
            {dailyCost.length === 0 ? (
              <div style={{ color: "var(--text-muted)", fontSize: 13 }}>暂无数据</div>
            ) : (
              dailyCost.map((d) => (
                <div key={d.day} style={{
                  display: "flex",
                  justifyContent: "space-between",
                  padding: "8px 0",
                  borderBottom: "1px solid var(--border-subtle)",
                  fontSize: 13,
                }}>
                  <span style={{ color: "var(--text-muted)" }}>{d.day}</span>
                  <span>${(d.totalCost || 0).toFixed(4)} · {formatNumber(d.totalTokens || 0)} tokens</span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <div className="card-title">最近 100 条同步日志</div>
        {syncLogs.length === 0 ? (
          <div style={{ padding: 20, textAlign: "center", color: "var(--text-muted)", fontSize: 13 }}>暂无日志</div>
        ) : (
          <table className="log-table" style={{ marginTop: 12 }}>
            <thead>
              <tr>
                <th>时间</th>
                <th>事件</th>
                <th>目标</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {syncLogs.map((log, idx) => (
                <tr key={idx}>
                  <td style={{ fontFamily: "monospace", fontSize: 12, color: "var(--text-muted)" }}>
                    {new Date(log.created_at || Date.now()).toLocaleString()}
                  </td>
                  <td>{log.event_type}</td>
                  <td>{log.target}</td>
                  <td>
                    <span className={`status-badge ${log.status === "success" ? "status-enabled" : "status-running"}`}>
                      {log.status}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

// ------------------------------
// 工具函数
// ------------------------------
function formatNumber(n) {
  if (!n) return "0";
  return n.toLocaleString();
}

// ------------------------------
// 启动应用
// ------------------------------
const root = ReactDOM.createRoot(document.getElementById("root"));
root.render(<App />);
