// ============================================================
// AACP Gateway - Provider Adapters
// 统一 Provider API 适配层
// ============================================================

import type { GatewayMessage } from "@aacp/core";

export interface ProviderChatRequest {
  messages: GatewayMessage[];
  model: string;
  temperature?: number;
  maxTokens?: number;
}

export interface ProviderChatResponse {
  content: string;
  model: string;
  tokens: {
    input: number;
    output: number;
    total: number;
  };
}

export interface ProviderAdapter {
  type: string;
  chat(
    apiKey: string,
    endpoint: string,
    request: ProviderChatRequest,
  ): Promise<ProviderChatResponse>;
}

// ------------------------------
// OpenAI 兼容格式（覆盖 90% Provider）
// 包括: OpenAI, DeepSeek, Ollama, OpenRouter, SiliconFlow, Groq, Together, Fireworks, LMStudio, LocalAI, vLLM
// ------------------------------
class OpenAICompatibleAdapter implements ProviderAdapter {
  type = "openai-compatible";

  async chat(
    apiKey: string,
    endpoint: string,
    request: ProviderChatRequest,
  ): Promise<ProviderChatResponse> {
    const baseUrl = endpoint.replace(/\/$/, "");
    const url = `${baseUrl}/chat/completions`;

    const body: any = {
      model: request.model || "gpt-4o",
      messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
      temperature: request.temperature ?? 0.7,
      max_tokens: request.maxTokens ?? 4096,
    };

    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
    } as RequestInit);

    if (!resp.ok) {
      const errorText = await resp.text();
      throw new Error(`Provider API error (${resp.status}): ${errorText}`);
    }

    const data = (await resp.json()) as any;

    // OpenAI 响应格式
    const content = data.choices?.[0]?.message?.content || "";
    const inputTokens = data.usage?.prompt_tokens || 0;
    const outputTokens = data.usage?.completion_tokens || 0;

    return {
      content,
      model: data.model || request.model,
      tokens: {
        input: inputTokens,
        output: outputTokens,
        total: inputTokens + outputTokens,
      },
    };
  }
}

// ------------------------------
// Anthropic Claude 适配
// ------------------------------
class AnthropicAdapter implements ProviderAdapter {
  type = "anthropic";

  async chat(
    apiKey: string,
    endpoint: string,
    request: ProviderChatRequest,
  ): Promise<ProviderChatResponse> {
    const url = `${endpoint.replace(/\/$/, "")}/messages`;

    // Anthropic 需要 system message 特殊处理
    const systemMessages = request.messages.filter((m) => m.role === "system");
    const otherMessages = request.messages.filter((m) => m.role !== "system");

    const system = systemMessages.map((m) => m.content).join("\n\n");

    const body: any = {
      model: request.model || "claude-3-5-sonnet-20241022",
      max_tokens: request.maxTokens ?? 4096,
      messages: otherMessages.map((m) => ({ role: m.role, content: m.content })),
    };

    if (system) {
      body.system = system;
    }

    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2024-10-22",
      },
    });

    if (!resp.ok) {
      const errorText = await resp.text();
      throw new Error(`Anthropic API error (${resp.status}): ${errorText}`);
    }

    const data = (await resp.json()) as any;

    const content = data.content?.[0]?.text || "";
    const inputTokens = data.usage?.input_tokens || 0;
    const outputTokens = data.usage?.output_tokens || 0;

    return {
      content,
      model: data.model || request.model,
      tokens: {
        input: inputTokens,
        output: outputTokens,
        total: inputTokens + outputTokens,
      },
    };
  }
}

// ------------------------------
// Google Gemini 适配
// ------------------------------
class GeminiAdapter implements ProviderAdapter {
  type = "gemini";

  async chat(
    apiKey: string,
    endpoint: string,
    request: ProviderChatRequest,
  ): Promise<ProviderChatResponse> {
    // Gemini 的 API 格式不同，用 OpenAI 兼容模式：
    // 但很多人使用 gemini 官方 API base URL
    const model = request.model || "gemini-2.0-flash";
    const baseUrl = endpoint.replace(/\/$/, "");
    const url = `${baseUrl}/models/${model}:generateContent?key=${apiKey}`;

    const body = {
      contents: request.messages
        .filter((m) => m.role !== "system")
        .map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.content }],
        })),
    };

    const systemMessages = request.messages.filter((m) => m.role === "system");
    if (systemMessages.length > 0) {
      (body as any).systemInstruction = {
        parts: [{ text: systemMessages.map((m) => m.content).join("\n\n") }],
      };
    }

    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
    });

    if (!resp.ok) {
      const errorText = await resp.text();
      throw new Error(`Gemini API error (${resp.status}): ${errorText}`);
    }

    const data = (await resp.json()) as any;

    const content = data.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const totalTokens = data.usageMetadata?.totalTokenCount || 0;

    return {
      content,
      model,
      tokens: {
        input: 0, // Gemini does not separate token counts
        output: 0,
        total: totalTokens,
      },
    };
  }
}

// ------------------------------
// Provider Adapter Registry
// ------------------------------
const _registry = new Map<string, ProviderAdapter>();
_registry.set("openai", new OpenAICompatibleAdapter());
_registry.set("deepseek", new OpenAICompatibleAdapter());
_registry.set("ollama", new OpenAICompatibleAdapter());
_registry.set("lmstudio", new OpenAICompatibleAdapter());
_registry.set("vllm", new OpenAICompatibleAdapter());
_registry.set("localai", new OpenAICompatibleAdapter());
_registry.set("openrouter", new OpenAICompatibleAdapter());
_registry.set("siliconflow", new OpenAICompatibleAdapter());
_registry.set("groq", new OpenAICompatibleAdapter());
_registry.set("together", new OpenAICompatibleAdapter());
_registry.set("fireworks", new OpenAICompatibleAdapter());
_registry.set("anthropic", new AnthropicAdapter());
_registry.set("gemini", new GeminiAdapter());

export function getProviderAdapter(type: string): ProviderAdapter {
  const adapter = _registry.get(type);
  if (!adapter) {
    // 默认回退到 OpenAI 兼容模式
    return new OpenAICompatibleAdapter();
  }
  return adapter;
}

// ------------------------------
// 默认模型映射
// ------------------------------
export function getDefaultModel(providerType: string): string {
  const map: Record<string, string> = {
    openai: "gpt-4o",
    anthropic: "claude-3-5-sonnet-20241022",
    gemini: "gemini-2.0-flash",
    deepseek: "deepseek-chat",
    ollama: "llama3",
    lmstudio: "local-model",
    vllm: "default",
    localai: "default",
    openrouter: "openai/auto",
    siliconflow: "Qwen/Qwen2.5-7B-Instruct",
    groq: "llama-3.3-70b-versatile",
    together: "meta-llama/Llama-3-8B-Instruct-Turbo",
    fireworks: "accounts/fireworks/models/llama-v3p1-405b-instruct",
  };
  return map[providerType] || "gpt-4o";
}

// ------------------------------
// 简单成本估算（USD）
// ------------------------------
export function estimateCost(
  providerType: string,
  model: string,
  inputTokens: number,
  outputTokens: number,
): number {
  // 粗略估算：输入 $2.5 / 1M tokens，输出 $10 / 1M tokens（通用中间值
  const rates: Record<string, { input: number; output: number }> = {
    "gpt-4o": { input: 2.5, output: 10 },
    "claude-3-5-sonnet-20241022": { input: 3, output: 15 },
    "gemini-2.0-flash": { input: 0.15, output: 0.6 },
    "deepseek-chat": { input: 0.14, output: 0.28 },
  };
  const rate = rates[model] || { input: 2.5, output: 10 };
  return (inputTokens * rate.input + outputTokens * rate.output) / 1_000_000;
}
