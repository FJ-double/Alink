import type { SubagentsConfig } from "./local-agent-config.js";
import type { LocalAgentProviderAvailability } from "./local-agent-availability.js";
import { type LocalAgentProfile, type LocalAgentProfileSummary, type LocalAgentProvider } from "./local-agent-profiles.js";
export interface LocalAgentProviderStatus {
    id: LocalAgentProvider;
    enabled: boolean;
    available: boolean;
    usable: boolean;
    model?: string;
    effort?: string;
    reason?: string;
    note?: string;
}
export interface LocalAgentCatalog {
    enabled: boolean;
    providers: LocalAgentProviderStatus[];
    profiles: LocalAgentProfileSummary[];
}
export declare function buildLocalAgentProviderStatuses(config: SubagentsConfig, availability: readonly LocalAgentProviderAvailability[]): LocalAgentProviderStatus[];
export declare function buildLocalAgentCatalog(config: SubagentsConfig, profiles: readonly LocalAgentProfile[], providers: readonly LocalAgentProviderStatus[]): LocalAgentCatalog;
export declare function formatLocalAgentProviderStatusSummary(providers: readonly LocalAgentProviderStatus[]): string;
