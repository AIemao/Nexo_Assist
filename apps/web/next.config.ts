import type { NextConfig } from "next";

// agentRules: false (decisão do autor, 2026-12-05; F8b): o next dev não gera nem mantém o AGENTS.md
// (Next 16.4.6, server/lib/app-info-log.js, syncAgentRulesForDev).
const nextConfig: NextConfig = { agentRules: false };

export default nextConfig;
