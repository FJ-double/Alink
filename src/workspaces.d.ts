import type { Stats } from "node:fs";
import type { WorkspaceMode, WorkspaceStore } from "./workspace-store.js";
import type { ServerConfig } from "./config.js";
import { type LoadedSkills, type SkillReadResolution } from "./skills.js";
import { type LocalAgentProfile } from "./local-agent-profiles.js";
export interface LoadedAgentsFile {
    path: string;
    content: string;
}
export interface AvailableAgentsFile {
    path: string;
}
export interface WorkspaceWorktree {
    path: string;
    baseRef: string;
    baseSha: string;
    dirtySource: boolean;
    detached: boolean;
    managed: boolean;
}
export interface Workspace {
    id: string;
    root: string;
    canonicalRoot: string;
    mode: WorkspaceMode;
    sourceRoot?: string;
    worktree?: WorkspaceWorktree;
    skills: LoadedSkills["skills"];
    skillDiagnostics: LoadedSkills["diagnostics"];
    agentProfiles: LocalAgentProfile[];
}
export interface WorkspaceContext {
    workspace: Workspace;
    agentsFiles: LoadedAgentsFile[];
    availableAgentsFiles: AvailableAgentsFile[];
    workspaceReused: boolean;
    includeBootstrapContext: boolean;
}
export interface WorkspaceReadPath {
    absolutePath: string;
    skillRead?: SkillReadResolution;
}
export interface OpenWorkspaceInput {
    path: string;
    createDirectory?: boolean;
    mode?: WorkspaceMode;
    baseRef?: string;
}
export interface OpenWorkspaceOptions {
    conversationScopeId?: string;
}
type PathStats = Stats;
type DirectoryOps = {
    stat: (path: string) => Promise<PathStats>;
    mkdir: (path: string, options: {
        recursive: true;
    }) => Promise<unknown>;
};
export declare class WorkspaceRegistry {
    private readonly config;
    private readonly store?;
    private readonly workspaces;
    private readonly pendingCheckoutOpens;
    private readonly pendingRestores;
    constructor(config: ServerConfig, store?: WorkspaceStore | undefined);
    openWorkspace(input: string | OpenWorkspaceInput, openOptions?: OpenWorkspaceOptions): Promise<WorkspaceContext>;
    private openNewWorkspace;
    private prepareConversationCheckout;
    private openConversationCheckout;
    private findReusableCheckoutWorkspace;
    private conversationProjectKey;
    private conversationCheckoutTargetKey;
    private reusedWorkspaceContext;
    getWorkspace(workspaceId: string): Promise<Workspace>;
    private ensurePrunedWorkspaceRestored;
    private restorePrunedWorkspace;
    resolvePath(workspace: Workspace, inputPath: string): Promise<string>;
    resolveReadPath(workspace: Workspace, inputPath: string): Promise<WorkspaceReadPath>;
    resolveWorkingDirectory(workspace: Workspace, workingDirectory: string | undefined): Promise<string>;
    private openCheckoutWorkspace;
    private openWorktreeWorkspace;
    private createWorkspaceContext;
    private rememberWorkspace;
    private loadSkillsForWorkspace;
    private assertWorkspaceRootAllowed;
    private resolveCanonicalWorkspaceRoot;
    private assertWorkspaceRootUnchanged;
    private loadInitialAgentsFiles;
    private findAvailableAgentsFiles;
}
export declare function ensureCheckoutWorkspaceRoot(path: string, ops?: DirectoryOps): Promise<PathStats>;
export declare function formatAgentsPath(path: string, workspaceRoot: string | undefined): string;
export {};
