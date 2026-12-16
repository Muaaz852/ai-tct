/**
 * Model adapter boundary. The prototype ships ONLY the simulated provider:
 * deterministic templates over MCP-returned data and retrieved passages, so the
 * demo is reproducible and never presents invented facts.
 *
 * Production: a server-side adapter (credentials never in the browser) that
 * sends the same structured context — tool results + cited chunks — to an
 * approved model, and validates the structured output before display.
 */
export interface ModelProvider {
  id: string;
  label: string;
  live: boolean;
}

export const SIMULATED: ModelProvider = {
  id: 'simulated-deterministic',
  label: 'Simulated AI (deterministic templates)',
  live: false,
};

export const PLANNED_PROVIDER = {
  label: 'Server-side LLM adapter (not connected in this prototype)',
  contract: 'POST /ai/agents/{agentId}/runs { scope, question } → { facts[], suggestions[], uncertainty[], citations[], toolCalls[] }',
};

export function activeProvider(): ModelProvider {
  return SIMULATED;
}
